import type { AgentRunResult } from './agent.ts';
import type { AgentContext, AgentPromptInput } from './context.ts';
import type { EventBus, MessageDeliveryMode } from './event.ts';
import type { ModelDescriptor } from './model.ts';
import type { CompactionResult } from './producer.ts';

/** 长驻会话的显式互斥运行状态：驱动运行中消息分流、压缩互斥与急停安全边界。 */
export type AgentSessionState = 'idle' | 'running' | 'compacting' | 'aborting' | 'closed';

/** `session.send()` 的可选投递配置。 */
export interface SendMessageOptions {
  /** 运行中收到新消息的投递模式：默认 `followUp`（忙完排队），可选 `steer`（步间插话）或 `interrupt`（急停重开）。 */
  mode?: MessageDeliveryMode;
}

/**
 * 长驻 Agent 会话契约（外部事件驱动的“大循环”）：
 * 持有整场会话共享的 EventBus、SnippetContext、消费端与已挂载 Features；
 * 通过显式状态机协调多轮大循环、步间插话、急停打断与上下文压缩，直至显式调用 close() 统一释放。
 */
export interface AgentSession {
  /** 本会话共享的事件总线，外部事件源可直接发射或订阅领域事件。 */
  readonly bus: EventBus;
  /** 本会话维护的上下文实例，可用于读取当前聚合的 Snippet[]。 */
  readonly context: AgentContext;
  /** 当前会话状态机所处状态（idle / running / compacting / aborting / closed）。 */
  readonly state: AgentSessionState;
  /** 可选：当前会话绑定的标准模型元数据快照（用于状态栏展示与诊断）。 */
  readonly model?: ModelDescriptor;
  /** 发送输入并按指定投递模式（默认 followUp）驱动或转向大循环，返回对应轮次的汇总结果。 */
  send(input: AgentPromptInput, options?: SendMessageOptions): Promise<AgentRunResult>;
  /** 可选：急停当前在途推理/工具/压缩并清空尚未启动的排队任务，会话本身保持存活可继续对话。 */
  abort?(reason?: string): void;
  /** 可选：手动触发一次上下文压缩（排入与大循环一致的 FIFO 串行队列，避免与在途推理并发）。 */
  compact?(focus?: string): Promise<CompactionResult>;
  /** 等待当前已入队的全部大循环与压缩任务串行执行完毕。 */
  whenIdle(): Promise<void>;
  /** 关闭整场会话：先急停在途任务、等待退出、发射 session.ended、冲刷输出、释放沙箱并解绑全部订阅。 */
  close(): Promise<void>;
}
