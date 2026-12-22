import type { CoreAgentEvent, EventBus, EventEmitter, Unsubscribe } from './event.ts';
import type { DomainToolSpec } from './tools.ts';

/**
 * 可插拔特性扩展契约：允许上层功能模块完全独立于 Core，
 * 仅借助事件总线、可选初始核心事件水合与领域工具三个通用插座完成扩展。
 */
export interface AgentFeature {
  /** 特性唯一名称（用于调试、日志与审计标识）。 */
  name: string;
  /** 可选：在挂载活跃总线之前提供纯核心历史事件流，用于静默水合上下文与续接单调序号。 */
  getInitialEvents?(): Promise<readonly CoreAgentEvent[]> | readonly CoreAgentEvent[];
  /** 运行时启动时接入事件总线（可发送初始 snippet.upserted 或订阅领域事件），可选返回清理函数。 */
  attach?(bus: EventBus): Promise<Unsubscribe | void> | Unsubscribe | void;
  /** 可选：向宿主提供由模型调用的领域工具，工具执行时可通过 emitter 向总线发射领域事件。 */
  getTools?(emitter: EventEmitter): DomainToolSpec[];
}
