import type { ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentPromptInput,
  AgentRunResult,
  AgentRuntime,
  AgentRuntimeOptions,
  CompactionResult,
  EventBus,
  ModelDescriptor,
} from '../../core/contract/index.ts';
import type { MessageDeliveryMode } from './events.ts';

/** 长驻会话的显式互斥运行状态：驱动运行中消息分流、压缩互斥与急停安全边界。 */
export type AgentSessionState = 'idle' | 'running' | 'compacting' | 'aborting' | 'closed';

/** `session.send()` 的可选投递配置。 */
export interface SendMessageOptions {
  /** 运行中收到新消息的投递模式：默认 `followUp`（忙完排队），可选 `steer`（步间插话）或 `interrupt`（急停重开）。 */
  mode?: MessageDeliveryMode;
}

/** 创建长驻交互式会话的配置契约（直接复用底层 `AgentRuntimeOptions`，零重复声明）。 */
export interface AgentSessionOptions extends AgentRuntimeOptions {}

/**
 * 长驻交互式 Agent 会话契约（组合持有 `AgentRuntime` 的多轮大循环编排器）：
 * 通过显式 5 态状态机与 FIFO 串行队列协调多轮对话、步间插话、急停打断与手动压缩，直至 `close()` 统一释放。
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
  /** 关闭整场会话：先急停在途任务、等待退出、发射 session.ended，再关闭底层 AgentRuntime。 */
  close(): Promise<void>;
}

/** `AgentSessionRuntime` 的构造配置：通过组合持有单个 `AgentRuntime` 完成底层执行与资源托管。 */
export interface AgentSessionRuntimeOptions {
  /** 底层可复用执行容器（持有四层内核、压缩器与全部已挂载 Features）。 */
  runtime: AgentRuntime;
  /** 可选：非 send() 路径由外部直接向 bus 发事件触发的轮次异常回调。 */
  onRunError?: (error: unknown) => void;
}

/** 等待当前在途大循环结算的调用方 Promise 句柄（含首条发送与步间 steer 挂载方）。 */
export interface RunWaiter {
  resolve?: (result: AgentRunResult) => void;
  reject?: (error: unknown) => void;
}

/** 排队等待执行的一次大循环推理任务等待句柄。 */
export interface QueuedRunTask extends RunWaiter {
  kind: 'run';
  /** 由 session.send() 延迟到任务正式启动时才发射进 EventBus 的消息数组；外部直发事件时为空。 */
  inputMessages?: ModelMessage[];
}

/** 排队等待执行的一次手动上下文压缩任务等待句柄。 */
export interface QueuedCompactTask {
  kind: 'compact';
  focus?: string;
  resolve: (result: CompactionResult) => void;
  reject: (error: unknown) => void;
}

/** 会话 FIFO 串行队列中的任务单元（推理小循环与手动压缩严格互斥串行）。 */
export type QueuedSessionTask = QueuedRunTask | QueuedCompactTask;
