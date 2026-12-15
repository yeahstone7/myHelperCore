import { CompositeStreamConsumer } from './consumer/composite.ts';
import { RunJsConsumer } from './consumer/run-js.ts';
import { createSkillTools } from './consumer/skill-tools.ts';
import { createCodeModeContext } from './context/code-mode.ts';
import { normalizePromptInput } from './context/snippet-context.ts';
import type { AgentRunResult, RunAgentOptions, StreamConsumer } from './contract/index.ts';
import { InMemoryEventBus } from './event/bus.ts';
import { localModel, OMLX_MODEL } from './model.ts';
import { AiSdkAgentProducer } from './producer/agent-loop.ts';

/**
 * 主函数：装配四层模块（事件源 event / 原材料 context / 消费 consumer / 生产 producer）启动 Code-Mode 会话，
 * 结束或异常时统一冲刷输出、释放沙箱 Worker 并解绑事件订阅。
 * 主流程：EventBus -> context.attach(bus) -> emit(alwaysActive skills & user.message) -> producer.produce -> cleanup。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer, skills = [] } = options;

  // 1. 事件源层与原材料层：建立强类型 EventBus，由 SnippetContext 主动订阅事件
  const eventBus = options.eventBus ?? new InMemoryEventBus();
  const context = createCodeModeContext(options);
  const detachContext = context.attach(eventBus);

  // 2. 消费层：合并业务领域工具与按需 Skill 工具，组装沙箱执行消费者与可选外部展示消费者
  const extraTools = [...(options.extraTools ?? []), ...createSkillTools(skills, eventBus)];
  const runJsConsumer = new RunJsConsumer({
    cwd,
    emitter: eventBus,
    extraTools,
    observer: streamConsumer,
  });
  const consumer: StreamConsumer = streamConsumer
    ? new CompositeStreamConsumer([streamConsumer, runJsConsumer])
    : runJsConsumer;

  // 3. 生产层：驱动事件化多轮 AgentLoop，收尾统一冲刷、释放沙箱并解绑上下文订阅
  const producer = new AiSdkAgentProducer({
    model: localModel,
    modelName: OMLX_MODEL,
    cwd,
    maxSteps,
    verbose,
  });

  try {
    await emitInitialEvents(options, eventBus);
    return await producer.produce(context, consumer, eventBus);
  } finally {
    await consumer.flush?.();
    await consumer.close?.();
    detachContext();
  }
}

/** 在主循环开始前通过事件源注入预装（alwaysActive）技能与初始用户消息。 */
async function emitInitialEvents(options: RunAgentOptions, eventBus: InMemoryEventBus | NonNullable<RunAgentOptions['eventBus']>): Promise<void> {
  for (const skill of options.skills ?? []) {
    if (!skill.alwaysActive) continue;
    await eventBus.emit({
      type: 'skill.activated',
      source: 'system',
      timestamp: Date.now(),
      payload: {
        name: skill.name,
        description: skill.description,
        content: skill.content,
        slot: 'instruction',
      },
    });
  }

  await eventBus.emit({
    type: 'user.message',
    source: 'user',
    timestamp: Date.now(),
    payload: {
      messages: normalizePromptInput(options),
    },
  });
}
