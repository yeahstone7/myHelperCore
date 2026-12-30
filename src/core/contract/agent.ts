import type { RunJsReason, StreamConsumer } from './consumer.ts';
import type { AgentContext, AgentPromptInput } from './context.ts';
import type { EventBus, Unsubscribe } from './event.ts';
import type { AgentFeature } from './feature.ts';
import type { ModelContract, ModelDescriptor, ReasoningEffort } from './model.ts';
import type { CompactionConfig, CompactionProducer, CompactionResult } from './producer.ts';
import type { DomainToolSpec } from './tools.ts';

/** 底层可复用执行容器（AgentRuntime）的构造配置契约：面向单次执行与任意上层编排复用。 */
export interface AgentRuntimeOptions {
  cwd: string;
  /** 可选：显式指定模型实例或 `<provider>/<model>` 引用（省略时使用全局默认模型）。 */
  model?: ModelContract | string;
  /** 可选：覆盖本次运行时的思考强度档位（如 high / max / low / none）。 */
  reasoningEffort?: ReasoningEffort;
  /** 可选：覆盖本次运行时的单步思考链路 Token 预算上限。 */
  thinkingBudget?: number;
  /** 可选：覆盖本次运行时的单步最大输出 Token 上限。 */
  maxOutputTokens?: number;
  /** 可选：是否在多轮推理请求中向服务端回传历史思维链（reasoning_content），默认依模型预设。 */
  preserveReasoning?: boolean;
  /** 单次小循环内允许的最大 LLM 推理轮次，默认 40。 */
  maxSteps?: number;
  /** 是否在每轮结束后向 stderr 打印耗时与 Token 进度日志。 */
  verbose?: boolean;
  /** 运行期动态接入的外部/领域工具列表（如业务 API 或 MCP 工具）。 */
  extraTools?: DomainToolSpec[];
  /** 可选：挂载到本运行时的可插拔扩展特性列表（通过事件总线与领域工具与 Core 协作）。 */
  features?: AgentFeature[];
  /** 为 true 时不在系统提示词展开外部工具 Schema，改由模型按需发现。 */
  deferDomainSchemas?: boolean;
  /** 可选：追加到系统提示词末尾的额外约束指令。 */
  extraInstructions?: string;
  /** 可选：外部流式事件消费者（如终端打印、SSE 推送或测试采集器）。 */
  streamConsumer?: StreamConsumer;
  /** 可选：外部注入的事件总线，便于调用方提前订阅领域事件或采集事件历史。 */
  eventBus?: EventBus;
  /** 可选：`run_js` 输出触发无损落盘与索引卡片的 UTF-8 字节阈值，默认 10 KiB（10240）。 */
  outputOffloadBytes?: number;
  /** 可选：自动上下文压缩配置（窗口大小、预留预算与开关）。 */
  compaction?: CompactionConfig;
  /** 可选：外部注入的自定义上下文压缩生产器（如远端服务端压缩实现）。 */
  compactor?: CompactionProducer;
}

/** 单次运行 Agent（创建执行容器 -> 执行一次推理 -> 关闭释放）的顶层配置契约。 */
export type RunAgentOptions = AgentPromptInput & AgentRuntimeOptions;

/** 初始事件静默水合后供上层编排器续接的历史累计统计与输入水位。 */
export interface RuntimeInitialStats {
  readonly runCount: number;
  readonly totalSteps: number;
  readonly totalTokens: number;
  readonly lastInputTokens: number;
  readonly lastFinishReason: string;
}

/** `AgentRuntime.run()` 的可选执行控制参数。 */
export interface AgentRuntimeRunOptions {
  /** 可选：在触发生产小循环前发射到事件总线的输入消息；省略时直接基于当前上下文运行。 */
  input?: AgentPromptInput;
  /** 可选：外部急停取消信号。 */
  signal?: AbortSignal;
}

/** `AgentRuntime.compact()` 的可选手动上下文压缩控制参数。 */
export interface AgentRuntimeCompactOptions {
  /** 可选：重点保留方向提示。 */
  focus?: string;
  /** 可选：外部急停取消信号。 */
  signal?: AbortSignal;
}

/** 供上层编排器感知高水位自动压缩生命周期切换的回调钩子集合。 */
export interface AutoCompactionHooks {
  /** 自动压缩触发前询问是否允许执行（返回 false 时跳过本次自动压缩）。 */
  shouldRun?: () => boolean;
  /** 自动压缩开始前触发（如 Session 切换状态为 compacting）。 */
  onStart?: () => Promise<void> | void;
  /** 自动压缩结束后触发（无论成功或异常均在 finally 执行，便于恢复状态与冲刷暂存消息）。 */
  onEnd?: (result?: CompactionResult) => Promise<void> | void;
}

/**
 * 底层可复用执行容器（AgentRuntime）核心契约：
 * 持有四层内核、压缩器与全部已挂载 Features，负责单次推理、自动/手动压缩与统一资源释放；
 * 不包含多轮交互排队或状态机逻辑，可被 Session、DAG Workflow 或独立脚本组合持有。
 */
export interface AgentRuntime {
  /** 本运行时共享的事件总线。 */
  readonly bus: EventBus;
  /** 本运行时维护的双视图上下文实例。 */
  readonly context: AgentContext;
  /** 可选：当前绑定的标准模型元数据快照。 */
  readonly model?: ModelDescriptor;
  /** 当前绑定的实际执行模型名称（供外层日志或编排元信息记录）。 */
  readonly modelName: string;
  /** 当前工作区目录路径。 */
  readonly cwd: string;
  /** 当前实例的基础系统提示词文本（对应 `instruction:base`）。 */
  readonly baseInstructions: string;
  /** 若构造时通过特性进行了历史水合，此处保留续接所需的历史累计统计初值。 */
  readonly initialStats?: RuntimeInitialStats;
  /** 是否配置了上下文压缩生产器。 */
  readonly hasCompactor: boolean;
  /** 是否已关闭释放。 */
  readonly closed: boolean;
  /** 执行一次完整的 ReAct 小循环推理（可选先注入输入），完成后自动冲刷流式输出。 */
  run(options?: AgentRuntimeRunOptions): Promise<AgentRunResult>;
  /** 手动触发一次上下文压缩并更新输入 Token 水位。 */
  compact(options?: AgentRuntimeCompactOptions): Promise<CompactionResult>;
  /** 注册自动压缩生命周期钩子，供上层编排器同步状态，返回解绑函数。 */
  onAutoCompaction?(hooks: AutoCompactionHooks): Unsubscribe;
  /** 幂等关闭执行容器：解绑自动压缩、冲刷并关闭沙箱消费层、逆序卸载特性与上下文订阅。 */
  close(): Promise<void>;
}

/** 单次顶层工具调用的执行指标记录。 */
export interface ToolCallMetric {
  /** 所属推理轮次（从 0 开始）。 */
  step: number;
  toolName: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** 脚本类工具内部通过桥接实际调用各宿主原语的次数分布。 */
  innerCalls?: Record<string, number>;
  /** 可选：本次 `run_js` 调用前模型对上一小轮状态的枚举评价。 */
  reason?: RunJsReason;
}

/** 单轮 LLM 请求的耗时、Token 与工具调用指标。 */
export interface StepMetric {
  /** 当前推理轮次编号（从 0 开始）。 */
  stepNumber: number;
  /** 本轮端到端总耗时（LLM 耗时 + 工具耗时）。 */
  wallMs: number;
  toolExecMs: number;
  llmMs: number;
  finishReason: string;
  inputTokens: number;
  /** 命中的 KV Cache 缓存读取 Token 数（包含在 inputTokens 内）。 */
  cacheReadTokens: number;
  outputTokens: number;
  /** 思考/推理链路消耗的 Token 数（包含在 outputTokens 内）。 */
  reasoningTokens: number;
  /** 最终可见正文消耗的 Token 数（包含在 outputTokens 内）。 */
  textTokens: number;
  /** 本轮模型请求发起的工具调用次数（含被 SDK 拦截未执行的尝试）。 */
  toolCalls: number;
  toolNames: string[];
}

/** 一次完整 Agent 推理执行的标准汇总结果与全量指标契约。 */
export interface AgentRunResult {
  model: string;
  cwd: string;
  wallTimeMs: number;
  llmTimeMs: number;
  toolTimeMs: number;
  stepCount: number;
  /** 实际进入工具执行器的调用次数（不含被 SDK 拦截的非法工具名尝试）。 */
  totalToolCalls: number;
  /** 宿主侧各底层原语与领域工具的累计调用次数。 */
  innerHelperCalls: Record<string, number>;
  toolErrors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  textTokens: number;
  totalTokens: number;
  finalFinishReason: string;
  finalText: string;
  steps: StepMetric[];
  toolCalls: ToolCallMetric[];
}
