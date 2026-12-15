import type { EventBus, EventEmitter, Unsubscribe } from './event.ts';
import type { DomainToolSpec } from './tools.ts';

/**
 * 可插拔特性扩展契约：允许上层功能模块完全独立于 Core，
 * 仅借助事件总线与领域工具两个通用插座完成上下文片段注入、事件订阅与工具暴露。
 */
export interface AgentFeature {
  /** 特性唯一名称（用于调试、日志与审计标识）。 */
  name: string;
  /** 会话启动时接入事件总线（可发送初始 snippet.upserted 或订阅领域事件），可选返回清理函数。 */
  attach?(bus: EventBus): Promise<Unsubscribe | void> | Unsubscribe | void;
  /** 可选：向宿主提供由模型调用的领域工具，工具执行时可通过 emitter 向总线发射领域事件。 */
  getTools?(emitter: EventEmitter): DomainToolSpec[];
}
