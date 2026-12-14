import type { LanguageModel, ModelMessage, StepResult, ToolSet } from 'ai';
import type { StreamConsumer } from '../../consumer/type/consumer.ts';
import type { AgentContext } from '../../context/type/context.ts';
import type { AgentRunResult, StepMetric, ToolCallMetric } from '../../type/agent.ts';

/** AiSdkAgentProducer 的构造配置。 */
export interface AgentProducerOptions {
  model: LanguageModel;
  /** 记录到 AgentRunResult.model 中的可读模型名称。 */
  modelName: string;
  cwd: string;
  /** 允许的最大 LLM 推理轮次，默认 40。 */
  maxSteps?: number;
  /** 是否在每轮结束后向 stderr 打印耗时与 Token 进度日志。 */
  verbose?: boolean;
  /** 可选：verbose 日志行首前缀（如 'step' 或 'base step'），默认 'step'。 */
  logPrefix?: string;
  /** 可选：预置的底层原语调用计数键表，默认包含 QuickJS 全部内置原语。 */
  initialInnerHelperCalls?: Record<string, number>;
}

/**
 * 生产层契约：吃进原材料（AgentContext）与消费端（StreamConsumer），
 * 驱动完整多轮生产循环（AgentLoop）并产出最终会话结果。
 */
export interface AgentProducer {
  /** 执行完整的多轮生产循环，直至模型收敛或达到最大轮次上限。 */
  produce(context: AgentContext, consumer: StreamConsumer): Promise<AgentRunResult>;
}

/** 单步模型流式推理的落定产物，供生产循环回写原材料与统计单轮指标。 */
export interface SingleStepOutput {
  finishReason: string;
  text: string;
  step: StepResult<ToolSet>;
  /** 本步生成的 assistant 消息（及 SDK 拦截非法工具调用时附带的 tool 错误消息）。 */
  responseMessages: ModelMessage[];
}

/** 生产层单次会话的可变统计容器。 */
export interface ProducerRunState {
  /** 会话启动时的 performance.now() 高精度时间戳（毫秒）。 */
  runStart: number;
  steps: StepMetric[];
  toolCalls: ToolCallMetric[];
  innerHelperCalls: Record<string, number>;
  toolErrors: number;
}
