import type { OpenAICompatibleLocalProviderOptions } from '../type/config.ts';
import {
  LocalProvider,
  type DiscoveredLocalModel,
  type LocalRequestBodyTransformer,
} from './local-provider.ts';

/**
 * 通用本地 OpenAI 兼容推理服务供应商（继承 `LocalProvider`）：
 * 适用于 vLLM、LM Studio、llama.cpp (`llama-server`)、SGLang、mlx-lm server 等任意标准 `/v1` 本地或局域网推理服务。
 */
export class OpenAICompatibleLocalProvider extends LocalProvider {
  private readonly forwardReasoningEffort: boolean;

  /** 初始化通用本地 OpenAI 兼容供应商配置。 */
  constructor(options: OpenAICompatibleLocalProviderOptions) {
    super(options);
    this.forwardReasoningEffort = options.forwardReasoningEffort ?? true;
  }

  /** 通过标准 `GET {baseURL}/models` 实时发现当前加载的模型列表。 */
  protected async discoverLiveModels(): Promise<DiscoveredLocalModel[]> {
    return this.fetchOpenAICompatibleModels();
  }

  /** 按需在请求体中透传 `reasoning_effort`（未开启透传或未指定强度时保持原请求体不变）。 */
  protected override buildRequestBodyTransformer(): LocalRequestBodyTransformer | undefined {
    if (!this.forwardReasoningEffort) return undefined;
    return (args, callOptions) => {
      if (callOptions.reasoningEffort === undefined || args.reasoning_effort !== undefined) {
        return args;
      }
      return { ...args, reasoning_effort: callOptions.reasoningEffort };
    };
  }
}
