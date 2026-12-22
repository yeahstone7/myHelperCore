import type { ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentProducer,
  AgentRunResult,
  CompactionConfig,
  CompactionProducer,
  CompactionResult,
  EventBus,
  ModelDescriptor,
  StreamConsumer,
} from '../../contract/index.ts';

/** AgentSessionRuntime 的依赖注入配置（全部面向 contract 编程，零具体实现耦合）。 */
export interface AgentSessionRuntimeOptions {
  bus: EventBus;
  context: AgentContext;
  consumer: StreamConsumer;
  producer: AgentProducer;
  /** 可选：当前会话绑定的标准模型元信息快照（供外层 TUI/CLI 展示）。 */
  model?: ModelDescriptor;
  /** 可选：独立上下文压缩生产器，用于手动 compact() 及高水位自动压缩。 */
  compactor?: CompactionProducer;
  /** 可选：自动上下文压缩阈值与开关配置。 */
  compaction?: CompactionConfig;
  /** 会话关闭时执行的外部解绑回调（如释放 Features 与 Context 事件订阅）。 */
  onClose?: () => Promise<void> | void;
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
