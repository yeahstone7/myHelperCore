import { CompositeStreamConsumer } from './consumer/composite.ts';
import { RunJsConsumer } from './consumer/run-js.ts';
import { createCodeModeContext } from './context/code-mode.ts';
import { normalizePromptInput } from './context/snippet-context.ts';
import type {
  AgentRunResult,
  RunAgentOptions,
  StreamConsumer,
  Unsubscribe,
} from './contract/index.ts';
import { InMemoryEventBus } from './event/bus.ts';
import { AiSdkAgentProducer } from './producer/agent-loop.ts';
import { attachFeatures, collectFeatureTools } from './shared/feature-host.ts';
import { localModel, OMLX_MODEL } from './shared/model.ts';

/**
 * 主函数：装配四层模块（事件源 event / 原材料 context / 消费 consumer / 生产 producer）与可插拔特性（features），
 * 启动 Code-Mode 会话并在结束或异常时统一冲刷输出、释放沙箱 Worker 并解绑全部订阅。
 * 主流程：EventBus -> collectFeatureTools -> context.attach -> attachFeatures -> emit(user.message) -> producer.produce -> cleanup。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer, features } = options;

  // 1. 事件源层与原材料层：建立强类型 EventBus，收集扩展特性提供的领域工具并绑定上下文订阅
  const eventBus = options.eventBus ?? new InMemoryEventBus();
  const extraTools = collectFeatureTools(options.extraTools, features, eventBus);
  const context = createCodeModeContext({ ...options, extraTools });
  const detachContext = context.attach(eventBus);

  // 2. 消费层：组装沙箱执行消费者与可选外部展示消费者
  const runJsConsumer = new RunJsConsumer({
    cwd,
    emitter: eventBus,
    extraTools,
    observer: streamConsumer,
  });
  const consumer: StreamConsumer = streamConsumer
    ? new CompositeStreamConsumer([streamConsumer, runJsConsumer])
    : runJsConsumer;

  // 3. 生产层：挂载扩展特性后驱动多轮 AgentLoop，收尾统一冲刷、释放沙箱并解绑全部订阅
  const producer = new AiSdkAgentProducer({
    model: localModel,
    modelName: OMLX_MODEL,
    cwd,
    maxSteps,
    verbose,
  });
  let detachFeatures: Unsubscribe | undefined;

  try {
    detachFeatures = await attachFeatures(features, eventBus);
    await eventBus.emit({
      type: 'user.message',
      source: 'user',
      timestamp: Date.now(),
      payload: { messages: normalizePromptInput(options) },
    });
    return await producer.produce(context, consumer, eventBus);
  } finally {
    await consumer.flush?.();
    await consumer.close?.();
    detachFeatures?.();
    detachContext();
  }
}
