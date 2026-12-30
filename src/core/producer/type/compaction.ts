import type { LanguageModel, LanguageModelUsage } from 'ai';
import type { CompactionStrategy, ModelProviderOptions } from '../../contract/index.ts';

/** AiSdkCompactionProducer 具体实现的构造配置。 */
export interface AiSdkCompactionProducerOptions {
  model: LanguageModel;
  /** 可选：透传给 `generateText` 的原生厂商扩展选项（保证 Fork 压缩与主请求一致）。 */
  providerOptions?: ModelProviderOptions;
  /** 可选：专用于突变 Pair 局部压缩的模型实例（如固定为 `reasoningEffort: 'high'`）；省略时复用 `model`。 */
  pairModel?: LanguageModel;
  /** 可选：专用于突变 Pair 局部压缩的厂商扩展选项；省略时复用 `providerOptions`。 */
  pairProviderOptions?: ModelProviderOptions;
  /** 可选：Fork 压缩时是否与主推理一致保留历史 assistant 思考内容，默认 true。 */
  preserveReasoning?: boolean;
  /** 写入上下文的摘要块唯一标识，默认 `context:summary`。 */
  summaryId?: string;
  /** 写入上下文的独立 Tip 经验块唯一标识，默认 `context:tips`。 */
  tipsId?: string;
  /** 全量压缩时独立保留的纯 Tip 经验块 Token 上限，默认 10000。 */
  maxTipsTokens?: number;
  /** Explore 局部压缩产出的探索事实块 Token 上限，默认 10000。 */
  maxExploreTokens?: number;
  /** 全量压缩主摘要块（`context:summary`）的 Token 上限，默认 20000。 */
  maxSummaryTokens?: number;
  /** 超窗降级走独立摘要时的最大历史文本字符预算，默认 120000。 */
  maxFallbackChars?: number;
}

/** 单次内部摘要生成调用的落定产物（供 Fork 与 Standalone 两条路径统一返回）。 */
export interface SummaryGenerationResult {
  summary: string;
  strategy: CompactionStrategy;
  usage?: LanguageModelUsage;
}
