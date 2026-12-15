import type { AgentRunResult } from './agent.ts';
import type { AgentContext, AgentPromptInput } from './context.ts';
import type { EventBus } from './event.ts';
import type { CompactionResult } from './producer.ts';

/**
 * 长驻 Agent 会话契约（外部事件驱动的“大循环”）：
 * 持有整场会话共享的 EventBus、SnippetContext、消费端与已挂载 Features；
 * 外部向 bus 发射 `user.message`（或调用便捷方法 send）即可触发一次小循环推理，
 * 单次小循环结束后保持上下文、沙箱与特性存活，直至显式调用 close() 统一释放。
 */
export interface AgentSession {
  /** 本会话共享的事件总线，外部事件源可直接发射或订阅领域事件。 */
  readonly bus: EventBus;
  /** 本会话维护的上下文实例，可用于读取当前聚合的 Snippet[]。 */
  readonly context: AgentContext;
  /** 便捷入口：发射 `user.message` 事件并等待本次触发的小循环执行完毕返回汇总结果。 */
  send(input: AgentPromptInput): Promise<AgentRunResult>;
  /** 可选：手动触发一次上下文压缩（排入与大循环一致的 FIFO 串行队列，避免与在途推理并发）。 */
  compact?(focus?: string): Promise<CompactionResult>;
  /** 等待当前已入队的全部大循环轮次串行执行完毕。 */
  whenIdle(): Promise<void>;
  /** 关闭整场会话：等待在途轮次结束、发射 session.ended、冲刷输出、释放沙箱并解绑全部订阅。 */
  close(): Promise<void>;
}
