import type { LanguageModel, ModelMessage, StepResult, ToolSet } from 'ai';
import type { ModelProviderOptions, StepMetric, ToolCallMetric } from '../../contract/index.ts';

/** AiSdkAgentProducer 具体实现的构造配置。 */
export interface AgentProducerOptions {
  model: LanguageModel;
  /** 记录到 AgentRunResult.model 中的可读模型名称。 */
  modelName: string;
  cwd: string;
  /** 允许的最大 LLM 推理轮次，默认 40。 */
  maxSteps?: number;
  /** 可选：单步最大输出 Token 上限（含推理链路与正文）。 */
  maxOutputTokens?: number;
  /** 可选：透传给 Vercel AI SDK `streamText` 的原生厂商扩展选项（如 Anthropic/OpenAI/Google 思考配置）。 */
  providerOptions?: ModelProviderOptions;
  /** 可选：是否在每轮推理请求中回传历史 assistant 的思考内容（reasoning），默认 true。 */
  preserveReasoning?: boolean;
  /** 是否在每轮结束后向 stderr 打印耗时与 Token 进度日志。 */
  verbose?: boolean;
  /** 可选：verbose 日志行首前缀（如 'step' 或 'base step'），默认 'step'。 */
  logPrefix?: string;
  /** 可选：预置的底层原语调用计数键表，默认包含 QuickJS 全部内置原语。 */
  initialInnerHelperCalls?: Record<string, number>;
  /** 可选：恢复会话时续接的起始全局轮次编号（默认 0，防止覆写历史 turn:<step>）。 */
  initialStep?: number;
  /** 可选：恢复会话时续接的起始大循环运行编号（默认 0）。 */
  initialRunIndex?: number;
}

/** AiSdkAgentProducer 单步模型流式推理的内部落定产物。 */
export interface SingleStepOutput {
  finishReason: string;
  text: string;
  step: StepResult<ToolSet>;
  /** 本步生成的 assistant 消息（及 SDK 拦截非法工具调用时附带的 tool 错误消息）。 */
  responseMessages: ModelMessage[];
}

/** AiSdkAgentProducer 单次会话内部的统计状态容器。 */
export interface ProducerRunState {
  /** 会话启动时的 performance.now() 高精度时间戳（毫秒）。 */
  runStart: number;
  steps: StepMetric[];
  toolCalls: ToolCallMetric[];
  innerHelperCalls: Record<string, number>;
  toolErrors: number;
}
