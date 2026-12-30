import { DEFAULT_COMPACT_RESERVE_TOKENS, resolveSessionModel } from '../models/index.ts';
import { CompositeStreamConsumer } from './consumer/composite.ts';
import { RunJsConsumer } from './consumer/run-js.ts';
import { createCodeModeContext } from './context/code-mode.ts';
import type {
  AgentRunResult,
  AgentRuntime,
  AgentRuntimeOptions,
  ModelProviderOptions,
  RunAgentOptions,
  StreamConsumer,
} from './contract/index.ts';
import { InMemoryEventBus } from './event/bus.ts';
import { AiSdkAgentProducer } from './producer/agent-loop.ts';
import { AiSdkCompactionProducer } from './producer/compaction.ts';
import { DefaultAgentRuntime } from './runtime.ts';
import {
  attachFeatures,
  collectFeatureInitialEvents,
  collectFeatureTools,
  hydrateContextFromEvents,
} from './shared/feature-host.ts';

export { DefaultAgentRuntime } from './runtime.ts';

/**
 * 创建底层可复用 Code-Mode 执行容器（AgentRuntime）：
 * 装配四层内核、独立上下文压缩生产器与可插拔特性（features），不绑定任何上层编排状态机；
 * 若任意特性通过 `getInitialEvents()` 提供纯核心历史事件，将在挂载活跃总线前静默水合上下文并续接单调序号。
 * 主流程：createBus/Context -> hydrateInitialEvents? -> resolveModel -> createConsumer/Producer/Compactor -> attachFeatures -> DefaultAgentRuntime。
 */
export async function createAgentRuntime(options: AgentRuntimeOptions): Promise<AgentRuntime> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer, features } = options;

  // 1. 建立 EventBus 与原材料层；若特性提供初始事件流，先经独立临时总线静默水合再挂载活跃总线
  const eventBus = options.eventBus ?? new InMemoryEventBus();
  const extraTools = collectFeatureTools(options.extraTools, features, eventBus);
  const context = createCodeModeContext({ ...options, extraTools });
  const initialBaseSnippet = context.getSnippets().find((s) => s.id === 'instruction:base');
  const freshBaseInstructions =
    initialBaseSnippet?.kind === 'instruction' ? initialBaseSnippet.content : '';

  const initialEvents = await collectFeatureInitialEvents(features);
  const hydrated =
    initialEvents.length > 0
      ? await hydrateContextFromEvents(
          context,
          initialEvents,
          new InMemoryEventBus({ recordHistory: false })
        )
      : undefined;

  // Code-Mode 仅暴露唯一工具 run_js，脚本内部可用 Promise.all 并发，因此协议层固定关闭并发工具调用
  const resolvedModel = await resolveSessionModel(options.model, {
    parallelToolCalls: false,
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.thinkingBudget !== undefined ? { thinkingBudget: options.thinkingBudget } : {}),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.preserveReasoning !== undefined
      ? { preserveReasoning: options.preserveReasoning }
      : {}),
  });
  const modelExec = resolvedModel.toExecutionConfig();
  const modelDescriptor = resolvedModel.toDescriptor();
  // Pair 局部压缩固定使用 reasoningEffort='high' 的同模型配置（默认已是 high 时复用同一底层实例）
  const pairModelExec =
    resolvedModel.defaultCallOptions.reasoningEffort === 'high'
      ? modelExec
      : resolvedModel.toExecutionConfig({ reasoningEffort: 'high' });
  const compactProviderOptions = stripToolProviderOptions(modelExec.providerOptions);
  const pairProviderOptions = stripToolProviderOptions(pairModelExec.providerOptions);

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
    ...(hydrated
      ? { initialStep: hydrated.nextStep, initialRunIndex: hydrated.nextRunIndex }
      : {}),
    ...(modelExec.maxOutputTokens !== undefined ? { maxOutputTokens: modelExec.maxOutputTokens } : {}),
    ...(modelExec.providerOptions !== undefined ? { providerOptions: modelExec.providerOptions } : {}),
    verbose,
  });
  const compactor =
    options.compactor ??
    new AiSdkCompactionProducer({
      model: modelExec.languageModel,
      preserveReasoning: modelExec.preserveReasoning,
      ...(compactProviderOptions !== undefined ? { providerOptions: compactProviderOptions } : {}),
      pairModel: pairModelExec.languageModel,
      ...(pairProviderOptions !== undefined ? { pairProviderOptions } : {}),
      ...(options.compaction?.maxTipsTokens !== undefined
        ? { maxTipsTokens: options.compaction.maxTipsTokens }
        : {}),
      ...(options.compaction?.maxExploreTokens !== undefined
        ? { maxExploreTokens: options.compaction.maxExploreTokens }
        : {}),
      ...(options.compaction?.maxSummaryTokens !== undefined
        ? { maxSummaryTokens: options.compaction.maxSummaryTokens }
        : {}),
    });
  const contextWindow = options.compaction?.contextWindow ?? modelExec.contextWindow;
  const defaultReserve = Math.min(
    DEFAULT_COMPACT_RESERVE_TOKENS,
    Math.max(1_024, Math.floor(contextWindow / 4))
  );
  const compaction = {
    enabled: options.compaction?.enabled ?? true,
    ...(options.compaction?.pairCompaction !== undefined
      ? { pairCompaction: options.compaction.pairCompaction }
      : {}),
    ...(options.compaction?.exploreCompaction !== undefined
      ? { exploreCompaction: options.compaction.exploreCompaction }
      : {}),
    ...(options.compaction?.exploreTransitionTokens !== undefined
      ? { exploreTransitionTokens: options.compaction.exploreTransitionTokens }
      : {}),
    ...(options.compaction?.exploreMaxTokens !== undefined
      ? { exploreMaxTokens: options.compaction.exploreMaxTokens }
      : {}),
    ...(options.compaction?.maxTipsTokens !== undefined
      ? { maxTipsTokens: options.compaction.maxTipsTokens }
      : {}),
    ...(options.compaction?.maxExploreTokens !== undefined
      ? { maxExploreTokens: options.compaction.maxExploreTokens }
      : {}),
    ...(options.compaction?.maxSummaryTokens !== undefined
      ? { maxSummaryTokens: options.compaction.maxSummaryTokens }
      : {}),
    contextWindow,
    reserveTokens: options.compaction?.reserveTokens ?? defaultReserve,
  };

  // 3. 挂载扩展特性并构造纯执行容器；异常时逆序回滚已建资源
  let detachFeatures: (() => void) | undefined;
  try {
    detachFeatures = await attachFeatures(features, eventBus);
    const cleanupFeatures = detachFeatures;
    return new DefaultAgentRuntime({
      bus: eventBus,
      context,
      consumer,
      producer,
      model: modelDescriptor,
      modelName: modelExec.modelName,
      cwd,
      baseInstructions: freshBaseInstructions,
      compactor,
      compaction,
      preserveReasoning: modelExec.preserveReasoning,
      ...(hydrated ? { initialStats: hydrated.initialStats } : {}),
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
 * 便捷入口：单次执行 Code-Mode 推理任务（直接驱动 AgentRuntime，不启动多轮 Session 状态机）。
 * 主流程：createAgentRuntime -> runtime.run({ input: options }) -> finally runtime.close()。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const runtime = await createAgentRuntime(options);
  try {
    return await runtime.run({ input: options });
  } finally {
    await runtime.close();
  }
}

/** 剥离仅适用于工具调用请求的厂商扩展选项（如 `parallelToolCalls`），避免无工具压缩请求被严格端点拒绝。 */
function stripToolProviderOptions(
  providerOptions: ModelProviderOptions | undefined
): ModelProviderOptions | undefined {
  if (!providerOptions) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [provider, rawOpts] of Object.entries(providerOptions)) {
    if (!rawOpts || typeof rawOpts !== 'object') {
      cleaned[provider] = rawOpts;
      continue;
    }
    const copy = { ...(rawOpts as Record<string, unknown>) };
    if (provider === 'openai') delete copy.parallelToolCalls;
    if (provider === 'anthropic') delete copy.disableParallelToolUse;
    if (Object.keys(copy).length > 0) {
      cleaned[provider] = copy;
    }
  }
  return Object.keys(cleaned).length > 0 ? (cleaned as ModelProviderOptions) : undefined;
}
