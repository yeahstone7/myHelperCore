import { CompositeStreamConsumer } from './consumer/composite.ts';
import { RunJsConsumer } from './consumer/run-js.ts';
import { createCodeModeContext } from './context/code-mode.ts';
import type {
  AgentRunResult,
  AgentSession,
  AgentSessionOptions,
  RunAgentOptions,
  StreamConsumer,
} from './contract/index.ts';
import { InMemoryEventBus } from './event/bus.ts';
import { AiSdkAgentProducer } from './producer/agent-loop.ts';
import { AiSdkCompactionProducer } from './producer/compaction.ts';
import { AgentSessionRuntime } from './session/agent-session.ts';
import { attachFeatures, collectFeatureTools } from './shared/feature-host.ts';
import {
  DEFAULT_COMPACT_RESERVE_TOKENS,
  resolveSessionModel,
} from './shared/model.ts';

/**
 * 创建长驻 Code-Mode 会话（外部事件驱动的大循环）：
 * 装配四层模块、独立上下文压缩生产器与可插拔特性（features），持续监听 `user.message` 事件并串行触发小循环推理，
 * 调用方可在多轮交互结束后通过 `session.close()` 统一冲刷输出、释放沙箱并解绑全部订阅。
 */
export async function createAgentSession(options: AgentSessionOptions): Promise<AgentSession> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer, features } = options;

  // 1. 解析本会话标准模型与执行配置，建立强类型 EventBus、收集领域工具并绑定上下文订阅
  const resolvedModel = await resolveSessionModel(options.model, {
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.thinkingBudget !== undefined ? { thinkingBudget: options.thinkingBudget } : {}),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.preserveReasoning !== undefined
      ? { preserveReasoning: options.preserveReasoning }
      : {}),
  });
  const modelExec = resolvedModel.toExecutionConfig();
  const modelDescriptor = resolvedModel.toDescriptor();

  const eventBus = options.eventBus ?? new InMemoryEventBus();
  const extraTools = collectFeatureTools(options.extraTools, features, eventBus);
  const context = createCodeModeContext({ ...options, extraTools });
  const detachContext = context.attach(eventBus);

  // 2. 消费层与生产层：组装沙箱执行消费者（含 10 KiB 超长落盘）、主推理生产器与独立压缩生产器
  const runJsConsumer = new RunJsConsumer({
    cwd,
    emitter: eventBus,
    extraTools,
    observer: streamConsumer,
    outputOffloadBytes: options.outputOffloadBytes,
  });
  const consumer: StreamConsumer = streamConsumer
    ? new CompositeStreamConsumer([streamConsumer, runJsConsumer])
    : runJsConsumer;
  const producer = new AiSdkAgentProducer({
    model: modelExec.languageModel,
    modelName: modelExec.modelName,
    cwd,
    maxSteps,
    preserveReasoning: modelExec.preserveReasoning,
    ...(modelExec.maxOutputTokens !== undefined ? { maxOutputTokens: modelExec.maxOutputTokens } : {}),
    ...(modelExec.providerOptions !== undefined ? { providerOptions: modelExec.providerOptions } : {}),
    verbose,
  });
  const compactor =
    options.compactor ??
    new AiSdkCompactionProducer({
      model: modelExec.languageModel,
      preserveReasoning: modelExec.preserveReasoning,
      ...(modelExec.providerOptions !== undefined
        ? { providerOptions: modelExec.providerOptions }
        : {}),
    });
  const contextWindow = options.compaction?.contextWindow ?? modelExec.contextWindow;
  const defaultReserve = Math.min(
    DEFAULT_COMPACT_RESERVE_TOKENS,
    Math.max(1_024, Math.floor(contextWindow / 4))
  );
  const compaction = {
    enabled: options.compaction?.enabled ?? true,
    contextWindow,
    reserveTokens: options.compaction?.reserveTokens ?? defaultReserve,
  };

  // 3. 挂载扩展特性、发射 session.started 初始元信息并启动大循环会话；异常时回滚已建资源
  let detachFeatures: (() => void) | undefined;
  try {
    detachFeatures = await attachFeatures(features, eventBus);
    const baseSnippet = context.getSnippets().find((s) => s.id === 'instruction:base');
    const baseInstructions = baseSnippet?.kind === 'instruction' ? baseSnippet.content : '';
    await eventBus.emit({
      type: 'session.started',
      source: 'system',
      timestamp: Date.now(),
      payload: {
        model: modelExec.modelName,
        cwd,
        instructions: baseInstructions,
      },
    });

    const cleanupFeatures = detachFeatures;
    return new AgentSessionRuntime({
      bus: eventBus,
      context,
      consumer,
      producer,
      model: modelDescriptor,
      compactor,
      compaction,
      onClose: () => {
        cleanupFeatures();
        detachContext();
      },
    });
  } catch (error) {
    detachFeatures?.();
    await consumer.close?.();
    detachContext();
    throw error;
  }
}

/**
 * 便捷入口：执行单次 Code-Mode 会话（创建长驻会话 -> 发送单条初始输入 -> 完成后自动关闭释放）。
 * 主流程：createAgentSession -> session.send(options) -> finally session.close()。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const session = await createAgentSession(options);
  try {
    const result = await session.send(options);
    await session.whenIdle();
    return result;
  } finally {
    await session.close();
  }
}
