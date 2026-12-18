import type { LanguageModelUsage, ModelMessage } from 'ai';
import type { ToolExecutionRecord } from './consumer.ts';
import type { SnippetSlot } from './context.ts';

/** 领域事件发射来源标签，用于追踪事件归属与审计。 */
export type EventSourceTag = 'user' | 'producer' | 'consumer' | 'context' | 'feature' | 'system';

/** 上下文压缩触发原因：达到高水位阈值自动触发，或用户显式手动触发。 */
export type CompactionReason = 'threshold' | 'manual';

/** 上下文压缩实际执行的策略：复用热前缀的 Cache-Safe Fork，或超窗降级独立摘要。 */
export type CompactionStrategy = 'fork' | 'standalone';

/** 所有领域事件共享的公共信封字段。 */
export interface BaseAgentEvent {
  /** 事件唯一类型标识（用于 Schema 区分与按类型订阅）。 */
  type: string;
  /** 发射该事件的架构层或外部来源标签。 */
  source: EventSourceTag;
  /** 事件产生时间戳（毫秒级 Unix 时间戳）。 */
  timestamp: number;
  /** 可选：关联的推理轮次编号（从 0 开始）。 */
  step?: number;
}

/** 运行中收到新消息时的投递策略：忙完排队（默认）、步间转向插话、或急停重开。 */
export type MessageDeliveryMode = 'followUp' | 'steer' | 'interrupt';

/** 用户或外部调用方注入初始/追问消息的领域事件。 */
export interface UserMessageEvent extends BaseAgentEvent {
  type: 'user.message';
  payload: {
    /** 需追加到上下文时间线的标准消息数组（不允许包含 system 角色）。 */
    messages: ModelMessage[];
    /** 可选：消息投递模式标记（供会话层区分步间 steer 与常规触发）。 */
    delivery?: MessageDeliveryMode;
  };
}

/** 生产层完成单步模型推理后的语义事件。 */
export interface ModelStepCompletedEvent extends BaseAgentEvent {
  type: 'model.step.completed';
  /** 当前完成的推理轮次编号（从 0 开始）。 */
  step: number;
  payload: {
    /** 本步产出的 assistant 消息（及 SDK 拦截非法工具时附带的错误消息）。 */
    responseMessages: ModelMessage[];
    finishReason: string;
    text: string;
    usage: LanguageModelUsage;
    /** 本步模型尝试发起的全部工具调用名（含未通过校验的尝试）。 */
    toolCallNames: string[];
  };
}

/** 消费层执行完单次工具调用后发射的语义事件。 */
export interface ToolCompletedEvent extends BaseAgentEvent {
  type: 'tool.completed';
  /** 触发该工具调用的推理轮次编号（从 0 开始）。 */
  step: number;
  payload: {
    /** 包含回写模型的 resultPart 与耗时/错误/内部原语计数的完整执行记录。 */
    record: ToolExecutionRecord;
  };
}

/** 新增或原地更新通用语义块 Snippet 的领域事件（按 id 幂等更新，供任意扩展特性复用）。 */
export interface SnippetUpsertedEvent extends BaseAgentEvent {
  type: 'snippet.upserted';
  payload: {
    /** 单元唯一标识（同 id 再次写入时原地覆盖，并作为 snippet.removed 的卸载键）。 */
    id: string;
    /** 渲染槽位：预装静态块可用 instruction，会话中途动态注入默认 timeline 以保 KV Cache。 */
    slot?: SnippetSlot;
    /** 外层 XML 边界标签名（如 rules、memory、summary）。 */
    tag: string;
    /** 可选：附加到开标签上的属性键值对。 */
    attrs?: Record<string, string>;
    content: string;
  };
}

/** 按唯一标识移除已有 Snippet 的领域事件。 */
export interface SnippetRemovedEvent extends BaseAgentEvent {
  type: 'snippet.removed';
  payload: {
    /** 待卸载的 Snippet 唯一标识。 */
    id: string;
  };
}

/** 上下文压缩完成后的领域事件：通知原材料层用摘要替换旧时间线并重建物理冻结前缀。 */
export interface ContextCompactedEvent extends BaseAgentEvent {
  type: 'context.compacted';
  payload: {
    /** 本次压缩写入的摘要块唯一标识（通常固定复用 `context:summary`）。 */
    summaryId: string;
    /** 压缩生成的结构化交接摘要正文（不含外层 XML 标签）。 */
    summary: string;
    reason: CompactionReason;
    strategy: CompactionStrategy;
    /** 本次被折叠移除的旧时间线 Snippet ID 列表（供原材料层精确替换与日志回放）。 */
    removedSnippetIds: string[];
    /** 触发前最近一步观测到的输入 Token 数（手动触发且尚无统计时为 0）。 */
    beforeInputTokens: number;
    /** 可选：本次压缩调用自身的 Token 统计（含缓存读取数，便于观察 Fork 命中率）。 */
    usage?: LanguageModelUsage;
    /** 可选：调用方指定的重点保留方向。 */
    focus?: string;
  };
}

/** 单次大循环触发的生产小循环（ReAct Loop）收敛结束后的语义事件。 */
export interface RunCompletedEvent extends BaseAgentEvent {
  type: 'run.completed';
  payload: {
    /** 本场会话内的第几次大循环执行（从 0 开始）。 */
    runIndex: number;
    finishReason: string;
    totalTokens: number;
    stepCount: number;
  };
}

/** 会话启动完成后的初始语义事件（记录模型、工作区与基础系统指令，使事件日志完整自包含）。 */
export interface SessionStartedEvent extends BaseAgentEvent {
  type: 'session.started';
  payload: {
    model: string;
    cwd: string;
    /** 本会话的基础系统核心指令文本（对应 instruction:base）。 */
    instructions: string;
  };
}

/** 整场 Agent 会话关闭时的收尾语义事件。 */
export interface SessionEndedEvent extends BaseAgentEvent {
  type: 'session.ended';
  payload: {
    finishReason: string;
    totalTokens: number;
    stepCount: number;
    /** 整场会话累计完成的大循环执行次数。 */
    runCount?: number;
  };
}

/** 全部强类型领域事件联合。 */
export type AgentEvent =
  | SessionStartedEvent
  | UserMessageEvent
  | ModelStepCompletedEvent
  | ToolCompletedEvent
  | SnippetUpsertedEvent
  | SnippetRemovedEvent
  | ContextCompactedEvent
  | RunCompletedEvent
  | SessionEndedEvent;

/** 事件监听器签名；返回 Promise 时发射端会 await 等待其处理完成，保证轮次屏障。 */
export type EventListener<E extends AgentEvent = AgentEvent> = (
  event: E
) => void | PromiseLike<void>;

/** 取消事件订阅的清理函数。 */
export type Unsubscribe = () => void;

/** 只读事件源契约：供 Context、指标收集器、审计日志等订阅方主动订阅领域事件。 */
export interface EventSource {
  /** 订阅事件源中的全部领域事件。 */
  subscribe(listener: EventListener): Unsubscribe;
  /** 按事件类型窄化订阅特定领域事件。 */
  on<T extends AgentEvent['type']>(
    type: T,
    listener: EventListener<Extract<AgentEvent, { type: T }>>
  ): Unsubscribe;
}

/** 事件发射端契约：供 Producer、Consumer、装配层发射经 Schema 校验的领域事件。 */
export interface EventEmitter {
  /** 校验事件 Schema 后按订阅顺序依次 await 分发给所有监听器。 */
  emit(event: AgentEvent): Promise<void>;
}

/** 完整事件总线契约：同时扮演事件源（EventSource）与发射端（EventEmitter）。 */
export interface EventBus extends EventSource, EventEmitter {
  /** 返回已发射领域事件的只读历史快照，便于调试、单测与审计回放。 */
  getHistory(): readonly AgentEvent[];
}
