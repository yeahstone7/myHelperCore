import type {
  AgentContext,
  AgentProducer,
  CompactionConfig,
  CompactionProducer,
  EventBus,
  ModelDescriptor,
  RuntimeInitialStats,
  StreamConsumer,
} from '../contract/index.ts';

/** `DefaultAgentRuntime` 具体实现的依赖注入配置。 */
export interface DefaultAgentRuntimeOptions {
  bus: EventBus;
  context: AgentContext;
  consumer: StreamConsumer;
  producer: AgentProducer;
  /** 当前绑定的实际模型名称。 */
  modelName: string;
  /** 当前工作区路径。 */
  cwd: string;
  /** 构造时采集的基础系统提示词文本（对应 `instruction:base`）。 */
  baseInstructions?: string;
  /** 可选：标准模型元数据快照。 */
  model?: ModelDescriptor;
  /** 可选：独立上下文压缩生产器（用于手动 compact 与高水位自动压缩）。 */
  compactor?: CompactionProducer;
  /** 可选：高水位自动压缩阈值与开关配置。 */
  compaction?: CompactionConfig;
  /** 可选：是否在多轮推理请求中回传历史 assistant 思考内容（供 Explore Token 占用估算对齐发送口径），默认 true。 */
  preserveReasoning?: boolean;
  /** 可选：初始事件水合得到的历史统计与最近输入水位。 */
  initialStats?: Partial<RuntimeInitialStats>;
  /** 可选：关闭运行时需要执行的外部解绑回调（如卸载 Features 与 Context）。 */
  onClose?: () => Promise<void> | void;
}
