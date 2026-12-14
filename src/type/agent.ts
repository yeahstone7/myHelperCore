import type { ModelMessage } from 'ai';
import type { StreamConsumer } from './stream.ts';
import type { DomainToolSpec } from './tools.ts';

/** Agent 运行输入：传单条文本 prompt，或直接传多轮 ModelMessage 数组（二选一）。 */
export type AgentPromptInput =
  | {
      prompt: string;
      messages?: never;
    }
  | {
      /** 完整对话消息数组（支持多轮历史与多模态内容），默认不允许包含 system 角色。 */
      messages: ModelMessage[];
      prompt?: never;
    };

/** Agent 单次运行的配置参数。 */
export type RunAgentOptions = AgentPromptInput & {
  cwd: string;
  /** 允许的最大 LLM 推理轮次，默认 40。 */
  maxSteps?: number;
  /** 是否在每轮结束后向 stderr 打印耗时与 Token 进度日志。 */
  verbose?: boolean;
  /** 运行期动态接入的外部/领域工具列表（如业务 API 或 MCP 工具）。 */
  extraTools?: DomainToolSpec[];
  /** 为 true 时不在系统提示词展开外部工具 Schema，改由模型通过 tools.list() 按需发现。 */
  deferDomainSchemas?: boolean;
  /** 可选：追加到系统提示词末尾的额外约束指令。 */
  extraInstructions?: string;
  /** 可选：流式事件消费者，用于在 onChunk 回调中实时处理全部流事件。 */
  streamConsumer?: StreamConsumer;
};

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

/** 一次完整 Agent 会话的汇总结果与全量指标。 */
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

/** 显式 AgentLoop 收敛后返回的最终结束原因与文本。 */
export interface AgentLoopOutcome {
  finalFinishReason: string;
  finalText: string;
}

/** runAgent 内部使用的单次会话可变统计状态。 */
export interface RunState {
  /** 会话启动时的 performance.now() 高精度时间戳（毫秒）。 */
  runStart: number;
  steps: StepMetric[];
  toolCalls: ToolCallMetric[];
  innerHelperCalls: Record<string, number>;
  currentStep: number;
  /** 当前轮次开始时的 performance.now() 时间戳（毫秒）。 */
  stepStartMs: number;
  /** 当前轮次内已累计的工具执行耗时（毫秒），每轮开始时清零。 */
  currentStepToolMs: number;
  toolErrors: number;
}
