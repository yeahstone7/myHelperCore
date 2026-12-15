import type {
  AgentContext,
  AgentProducer,
  AgentRunResult,
  EventBus,
  StreamConsumer,
} from '../../contract/index.ts';

/** AgentSessionRuntime 的依赖注入配置（全部面向 contract 编程，零具体实现耦合）。 */
export interface AgentSessionRuntimeOptions {
  bus: EventBus;
  context: AgentContext;
  consumer: StreamConsumer;
  producer: AgentProducer;
  /** 会话关闭时执行的外部解绑回调（如释放 Features 与 Context 事件订阅）。 */
  onClose?: () => Promise<void> | void;
  /** 可选：非 send() 路径由外部直接向 bus 发事件触发的轮次异常回调。 */
  onRunError?: (error: unknown) => void;
}

/** 排队等待执行的一次大循环任务等待句柄。 */
export interface QueuedSessionRun {
  resolve?: (result: AgentRunResult) => void;
  reject?: (error: unknown) => void;
}
