import type { LanguageModel, streamText } from 'ai';

/** 模型部署形态：云端商业服务或本地自托管推理节点。 */
export type ModelDeployment = 'cloud' | 'local';

/** 底层推理协议类型：用于标识抽象模型所对应的协议类别。 */
export type ProviderProtocol = 'openai-compatible' | 'openai' | 'anthropic' | 'google';

/** 统一的思考/推理强度档位（兼容 Kimi、OpenAI、Anthropic、Google 与本地 oMLX）。 */
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max' | 'xhigh';

/** Vercel AI SDK 单次推理透传的厂商扩展选项类型。 */
export type ModelProviderOptions = NonNullable<Parameters<typeof streamText>[0]['providerOptions']>;

/** 模型能力声明：指导上下文缓存、工具编排与思考参数翻译。 */
export interface ModelCapabilities {
  /** 是否支持显式思考/推理链路输出。 */
  reasoning: boolean;
  /** 可选：模型原生声明支持的思考强度档位列表（如 Kimi K3.2 Flash 的 low/high/max）。 */
  reasoningEfforts?: readonly ReasoningEffort[];
  /** 是否支持工具/函数调用。 */
  toolCall: boolean;
  /** 是否支持结构化 JSON 输出。 */
  structuredOutput: boolean;
  /** 是否支持提示词前缀 KV Cache 缓存复用。 */
  promptCache: boolean;
  /** 支持的输入模态列表（如 text / image / video）。 */
  inputModalities: readonly string[];
  /** 支持的输出模态列表（如 text）。 */
  outputModalities: readonly string[];
  /** 可选：多轮工具调用之间回传推理内容所使用的协议字段名（如 reasoning_content）。 */
  interleavedReasoningField?: string;
}

/** 模型上下文与单步输出容量上限（单位：Token）。 */
export interface ModelLimits {
  /** 上下文窗口总容量（Token 数），直接驱动自动上下文压缩高水位计算。 */
  contextWindow: number;
  /** 可选：模型协议层支持的最大单步输出 Token 上限。 */
  maxOutputTokens?: number;
}

/** 模型参考计费单价（单位：美元 / 百万 Token，本地模型或包月套餐为 0 或省略）。 */
export interface ModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** 运行期可覆盖的模型推理调用参数。 */
export interface ModelCallOptions {
  /** 思考/推理强度档位（如 high）。 */
  reasoningEffort?: ReasoningEffort;
  /** 可选：单步思考链路 Token 预算上限（由本地或原生思考协议按需消费）。 */
  thinkingBudget?: number;
  /** 可选：显式限制单步最大输出 Token 数（含推理与正文）；未设置时由服务端决定。 */
  maxOutputTokens?: number;
  /** 可选：是否在多轮请求中向服务端回传历史 assistant 的思维链（reasoning_content），默认 true。 */
  preserveReasoning?: boolean;
  /** 可选：是否允许模型在单轮推理中并发发起多个工具调用；传 false 时在协议层下发关闭标记（如 parallel_tool_calls: false）。 */
  parallelToolCalls?: boolean;
}

/** 可序列化的标准模型元信息快照（用于事件记录、CLI/TUI 展示与配置诊断）。 */
export interface ModelDescriptor {
  /** 供应商内部的模型 ID（如 k3.2-flash、Qwen4-35B-A3B-oQ4e-mtp）。 */
  id: string;
  /** 所属供应商规范 ID（如 kimi-code-plan-cn、omlx、ollama）。 */
  providerId: string;
  /** 全局唯一引用标识（格式：<providerId>/<id>）。 */
  fullId: string;
  /** 人类可读的模型展示名称。 */
  name: string;
  deployment: ModelDeployment;
  protocol: ProviderProtocol;
  description?: string;
  family?: string;
  /** 可选生命周期状态标记（如 deprecated / alpha / beta）。 */
  status?: string;
  limits: ModelLimits;
  capabilities: ModelCapabilities;
  cost?: ModelCost;
  /** 该模型生效的默认推理调用参数。 */
  defaultCallOptions: ModelCallOptions;
}

/** 面向生产层（AgentProducer / CompactionProducer）产出的标准化执行配置。 */
export interface ModelExecutionConfig {
  /** 可直接传入 Vercel AI SDK streamText / generateText 的模型实例。 */
  languageModel: LanguageModel;
  /** 写入会话指标与日志的标准模型名称（通常为 fullId）。 */
  modelName: string;
  /** 用于计算自动压缩水位的上下文窗口大小（Token 数）。 */
  contextWindow: number;
  /** 可选：透传给 streamText 的单步最大输出 Token 上限。 */
  maxOutputTokens?: number;
  /** 可选：透传给 streamText / generateText 的原生协议 providerOptions。 */
  providerOptions?: ModelProviderOptions;
  /** 是否在多轮推理请求中向服务端回传历史 assistant 思考内容，默认 true。 */
  preserveReasoning: boolean;
}

/** Core 引擎面向模型依赖的唯一最小抽象契约（外围供应商注册、目录拉取与发现均放在 `src/models/`）。 */
export interface ModelContract {
  readonly id: string;
  readonly providerId: string;
  readonly fullId: string;
  readonly name: string;
  readonly deployment: ModelDeployment;
  readonly protocol: ProviderProtocol;
  readonly description?: string;
  readonly family?: string;
  readonly status?: string;
  readonly limits: ModelLimits;
  readonly capabilities: ModelCapabilities;
  readonly cost?: ModelCost;
  readonly defaultCallOptions: ModelCallOptions;
  /** 导出纯数据描述符快照。 */
  toDescriptor(): ModelDescriptor;
  /** 返回应用了指定调用参数覆盖的新模型视图（不修改当前实例）。 */
  withOptions(overrides: ModelCallOptions): ModelContract;
  /** 获取绑定到当前调用参数的 Vercel AI SDK LanguageModel 实例。 */
  getLanguageModel(overrides?: ModelCallOptions): LanguageModel;
  /** 构造透传给 AI SDK 的原生厂商扩展选项（无扩展项时返回 undefined）。 */
  getProviderOptions(overrides?: ModelCallOptions): ModelProviderOptions | undefined;
  /** 解析实际应传给推理请求的单步输出上限（自动受模型能力上限钳制）。 */
  getMaxOutputTokens(overrides?: ModelCallOptions): number | undefined;
  /** 一次性组装供生产层与会话层直接消费的完整执行配置。 */
  toExecutionConfig(overrides?: ModelCallOptions): ModelExecutionConfig;
}
