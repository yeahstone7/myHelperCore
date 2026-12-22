import type { StreamConsumer } from './consumer.ts';
import type { AgentPromptInput } from './context.ts';
import type { EventBus } from './event.ts';
import type { AgentFeature } from './feature.ts';
import type { ModelContract, ReasoningEffort } from './model.ts';
import type { CompactionConfig, CompactionProducer } from './producer.ts';
import type { DomainToolSpec } from './tools.ts';

/** 长驻会话（大循环）的配置契约：不含单次提示词，会话启动后由外部事件驱动运行。 */
export interface AgentSessionOptions {
  cwd: string;
  /** 可选：显式指定模型实例或 `<provider>/<model>` 引用（省略时使用全局默认模型）。 */
  model?: ModelContract | string;
  /** 可选：覆盖本次会话的思考强度档位（如 high / max / low / none）。 */
  reasoningEffort?: ReasoningEffort;
  /** 可选：覆盖本次会话的单步思考链路 Token 预算上限。 */
  thinkingBudget?: number;
  /** 可选：覆盖本次会话的单步最大输出 Token 上限。 */
  maxOutputTokens?: number;
  /** 可选：是否在多轮推理请求中向服务端回传历史思维链（reasoning_content），默认 true。 */
  preserveReasoning?: boolean;
  /** 单次大循环内允许的最大 LLM 推理轮次，默认 40。 */
  maxSteps?: number;
  /** 是否在每轮结束后向 stderr 打印耗时与 Token 进度日志。 */
  verbose?: boolean;
  /** 运行期动态接入的外部/领域工具列表（如业务 API 或 MCP 工具）。 */
  extraTools?: DomainToolSpec[];
  /** 可选：挂载到本会话的可插拔扩展特性列表（通过事件总线与领域工具与 Core 协作）。 */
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

/** 单次运行 Agent（创建会话 -> 发送一条输入 -> 关闭会话）的顶层配置契约。 */
export type RunAgentOptions = AgentPromptInput & AgentSessionOptions;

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

/** 一次完整 Agent 会话的标准汇总结果与全量指标契约。 */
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
