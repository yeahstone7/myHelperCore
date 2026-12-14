import type { AgentRunResult } from './agent.ts';
import type { StreamConsumer } from './consumer.ts';
import type { AgentContext } from './context.ts';

/**
 * 生产层核心契约：吃进原材料（AgentContext）与消费端（StreamConsumer），
 * 驱动完整多轮生产循环（AgentLoop）并产出统一结构的最终会话结果。
 * 生产层实现只面向本契约目录中的抽象接口编程，不耦合任何具体上下文、沙箱或展示端实现。
 */
export interface AgentProducer {
  /** 执行完整的多轮生产循环，直至模型自然收敛或达到最大轮次上限。 */
  produce(context: AgentContext, consumer: StreamConsumer): Promise<AgentRunResult>;
}
