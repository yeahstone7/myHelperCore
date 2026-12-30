import type { LanguageModelUsage, ModelMessage } from 'ai';
import type { ToolExecutionRecord } from './consumer.ts';
import type { SnippetSlot } from './context.ts';

/** 领域事件发射来源标签，用于追踪事件归属与审计。 */
export type EventSourceTag = 'user' | 'producer' | 'consumer' | 'context' | 'feature' | 'system';

/** 上下文压缩触发原因：达到高水位阈值自动触发、用户显式手动触发，或检测到负向/正向突变 Pair 触发局部压缩。 */
export type CompactionReason = 'threshold' | 'manual' | 'pair';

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

/** 新增或原地更新通用语义块或裸系统指令的领域事件（按 id 幂等更新，供任意扩展特性复用）。 */
export interface SnippetUpsertedEvent extends BaseAgentEvent {
  type: 'snippet.upserted';
  payload: {
    /** 单元唯一标识（同 id 再次写入时原地覆盖，并作为 snippet.removed 的卸载键）。 */
    id: string;
    /** 渲染槽位：预装静态块或裸指令用 instruction，动态注入默认 timeline 以保 KV Cache。 */
    slot?: SnippetSlot;
    /** 外层 XML 边界标签名（如 rules、memory、summary）；仅 slot='instruction' 时可省略以写入裸指令。 */
    tag?: string;
    /** 可选：附加到开标签上的属性键值对（仅带 tag 的 BlockSnippet 生效）。 */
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
    /** 旧会话可能包含 explore 压缩记录，仅供回放。 */
    reason: CompactionReason | 'explore';
    strategy: CompactionStrategy;
    /** 本次被折叠移除的旧时间线 Snippet ID 列表（供原材料层精确替换与日志回放）。 */
    removedSnippetIds: string[];
    /** 触发前最近一步观测到的输入 Token 数（手动触发且尚无统计时为 0）。 */
    beforeInputTokens: number;
    /** 可选：本次压缩调用自身的 Token 统计（含缓存读取数，便于观察 Fork 命中率）。 */
    usage?: LanguageModelUsage;
    /** 可选：调用方指定的重点保留方向。 */
    focus?: string;
    /** 可选：全量压缩时独立留存的纯避坑经验块唯一标识（通常为 `context:tips`）。 */
    tipsId?: string;
    /** 可选：全量压缩时从历次 Pair 压缩中抽取并保留的纯避坑经验正文（受 10K token 上限保护）。 */
    tips?: string;
  };
}

/** 单次生产小循环（ReAct Loop）收敛、急停或异常退出后的语义事件。 */
export interface RunCompletedEvent extends BaseAgentEvent {
  type: 'run.completed';
  payload: {
    /** 当前运行时内的第几次小循环执行（从 0 开始）。 */
    runIndex: number;
    finishReason: string;
    totalTokens: number;
    stepCount: number;
  };
}

/** 核心 7 个内置领域事件映射表（不依赖任何外层编排器）。 */
export interface CoreEventMap {
  'user.message': UserMessageEvent;
  'model.step.completed': ModelStepCompletedEvent;
  'tool.completed': ToolCompletedEvent;
  'snippet.upserted': SnippetUpsertedEvent;
  'snippet.removed': SnippetRemovedEvent;
  'context.compacted': ContextCompactedEvent;
  'run.completed': RunCompletedEvent;
}

/**
 * 开放式扩展领域事件映射表（供外层 session / workflow / feature 通过 TypeScript 模块增强挂载强类型事件）；
 * Core 内核本身对此保持空接口且零感知。
 */
export interface ExtensionEventMap {}

/** 全量已知强类型领域事件映射（核心事件 + 当前工程已声明的扩展事件）。 */
export type AgentEventMap = CoreEventMap & ExtensionEventMap;

/** 全部核心内置领域事件联合（仅含 Core 四层依赖的 7 个原子事件）。 */
export type CoreAgentEvent = CoreEventMap[keyof CoreEventMap];

/** 外层编排器或特性使用的自定义领域事件通用信封（需经事件总线注册校验器后发射）。 */
export interface CustomAgentEvent<
  TType extends string = string,
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> extends BaseAgentEvent {
  type: TType;
  payload: TPayload;
}

/** 事件总线上传输的领域事件联合（核心事件 + 通过 ExtensionEventMap 声明的外层扩展事件）。 */
export type AgentEvent = AgentEventMap[keyof AgentEventMap];

/** 自定义扩展事件运行时校验函数签名：校验通过返回事件本身，非法时抛出 Error。 */
export type EventValidator = (event: unknown) => CustomAgentEvent;

/** 事件监听器签名；返回 Promise 时发射端会 await 等待其处理完成，保证轮次屏障。 */
export type EventListener<E extends BaseAgentEvent = AgentEvent> = (
  event: E
) => void | PromiseLike<void>;

/** 取消事件订阅的清理函数。 */
export type Unsubscribe = () => void;

/** 只读事件源契约：供 Context、指标收集器、审计日志与外层编排器主动订阅领域事件。 */
export interface EventSource {
  /** 订阅事件源中的全部领域事件。 */
  subscribe(listener: EventListener<AgentEvent>): Unsubscribe;
  /** 按已知强类型事件名窄化订阅领域事件。 */
  on<T extends keyof AgentEventMap>(
    type: T,
    listener: EventListener<AgentEventMap[T]>
  ): Unsubscribe;
  /** 按自定义事件名订阅外层扩展事件。 */
  on<E extends CustomAgentEvent = CustomAgentEvent>(
    type: string,
    listener: EventListener<E>
  ): Unsubscribe;
}

/** 事件发射端契约：供 Producer、Consumer、装配层与外层编排器发射经校验的领域事件。 */
export interface EventEmitter {
  /** 校验事件 Schema 后按订阅顺序依次 await 分发给所有监听器。 */
  emit(event: AgentEvent | CustomAgentEvent): Promise<void>;
}

/** 完整事件总线契约：同时扮演事件源（EventSource）、发射端（EventEmitter）与扩展事件校验注册表。 */
export interface EventBus extends EventSource, EventEmitter {
  /** 返回已发射领域事件的只读历史快照，便于调试、单测与审计回放。 */
  getHistory(): readonly AgentEvent[];
  /** 可选：为外层自定义扩展事件类型注册运行时校验器（如 `session.*`、`workflow.*`）。 */
  registerEventValidator?(type: string, validator: EventValidator): void;
}
