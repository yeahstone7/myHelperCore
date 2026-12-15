import type { LanguageModelUsage, ModelMessage } from 'ai';
import type { ToolExecutionRecord } from './consumer.ts';
import type { SnippetSlot } from './context.ts';

/** 领域事件发射来源标签，用于追踪事件归属与审计。 */
export type EventSourceTag = 'user' | 'producer' | 'consumer' | 'context' | 'system';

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

/** 用户或外部调用方注入初始/追问消息的领域事件。 */
export interface UserMessageEvent extends BaseAgentEvent {
  type: 'user.message';
  payload: {
    /** 需追加到上下文时间线的标准消息数组（不允许包含 system 角色）。 */
    messages: ModelMessage[];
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

/** 激活或更新某项 Skill 技能的语义事件。 */
export interface SkillActivatedEvent extends BaseAgentEvent {
  type: 'skill.activated';
  payload: {
    name: string;
    description?: string;
    content: string;
    /** 渲染槽位：静态预装可用 instruction，中途动态激活默认 timeline 以保 KV Cache。 */
    slot?: SnippetSlot;
  };
}

/** 卸载某项已激活 Skill 技能的语义事件。 */
export interface SkillDeactivatedEvent extends BaseAgentEvent {
  type: 'skill.deactivated';
  payload: {
    name: string;
  };
}

/** 整次 Agent 会话结束后的收尾语义事件。 */
export interface SessionEndedEvent extends BaseAgentEvent {
  type: 'session.ended';
  payload: {
    finishReason: string;
    totalTokens: number;
    stepCount: number;
  };
}

/** 全部强类型领域事件联合。 */
export type AgentEvent =
  | UserMessageEvent
  | ModelStepCompletedEvent
  | ToolCompletedEvent
  | SkillActivatedEvent
  | SkillDeactivatedEvent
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
