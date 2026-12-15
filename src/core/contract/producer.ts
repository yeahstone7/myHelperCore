import type { AgentRunResult } from './agent.ts';
import type { StreamConsumer } from './consumer.ts';
import type { AgentContext } from './context.ts';
import type { EventBus } from './event.ts';

/**
 * 生产层核心契约：协同原材料层（AgentContext）、消费层（StreamConsumer）与事件源（EventBus），
 * 驱动完整多轮生产循环（AgentLoop），通过事件总线同步推进状态并产出标准会话指标结果。
 */
export interface AgentProducer {
  /** 执行完整的多轮生产循环，直至模型自然收敛或达到最大轮次上限。 */
  produce(context: AgentContext, consumer: StreamConsumer, eventBus: EventBus): Promise<AgentRunResult>;
}
