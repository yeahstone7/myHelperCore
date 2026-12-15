import type { LanguageModel, LanguageModelUsage } from 'ai';
import type { CompactionStrategy } from '../../contract/index.ts';

/** AiSdkCompactionProducer 具体实现的构造配置。 */
export interface AiSdkCompactionProducerOptions {
  model: LanguageModel;
  /** 写入上下文的摘要块唯一标识，默认 `context:summary`。 */
  summaryId?: string;
  /** 超窗降级走独立摘要时的最大历史文本字符预算，默认 60000。 */
  maxFallbackChars?: number;
}

/** 单次内部摘要生成调用的落定产物（供 Fork 与 Standalone 两条路径统一返回）。 */
export interface SummaryGenerationResult {
  summary: string;
  strategy: CompactionStrategy;
  usage?: LanguageModelUsage;
}
