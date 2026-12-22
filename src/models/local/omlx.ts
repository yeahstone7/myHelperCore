import { clampThinkingBudget } from '../base.ts';
import type { OmlxProviderOptions } from '../type/config.ts';
import {
  LocalProvider,
  type DiscoveredLocalModel,
  type LocalRequestBodyTransformer,
} from './local-provider.ts';

/** 默认本机 oMLX 服务地址。 */
export const DEFAULT_OMLX_BASE_URL = 'http://127.0.0.1:8000/v1';

/**
 * 本地/局域网 oMLX 推理节点供应商（继承 `LocalProvider`）：
 * 支持通过 `/v1/models` 动态发现当前加载的 MLX 量化模型，并在请求体中自动注入 `reasoning_effort` 与受 `clampThinkingBudget` 保护的 `thinking_budget`。
 */
export class OmlxProvider extends LocalProvider {
  /** 初始化 oMLX 供应商配置（兼容单机 `127.0.0.1:8000` 或局域网 Mac Studio 节点）。 */
  constructor(options: OmlxProviderOptions = {}) {
    const mergedDefaultCallOptions = {
      ...(options.defaultReasoningEffort ? { reasoningEffort: options.defaultReasoningEffort } : {}),
      ...(options.defaultThinkingBudget !== undefined
        ? { thinkingBudget: options.defaultThinkingBudget }
        : {}),
      ...options.defaultCallOptions,
    };

    super({
      ...options,
      id: options.id ?? 'omlx',
      name: options.name ?? 'oMLX (Local)',
      baseURL: options.baseURL ?? DEFAULT_OMLX_BASE_URL,
      apiKeyEnv: options.apiKeyEnv ?? 'OMLX_API_KEY',
      defaultCallOptions: mergedDefaultCallOptions,
    });
  }

  /** 通过 oMLX 的 OpenAI 兼容 `/models` 接口实时发现当前可用模型。 */
  protected async discoverLiveModels(): Promise<DiscoveredLocalModel[]> {
    return this.fetchOpenAICompatibleModels();
  }

  /** 构造 oMLX 专属请求体变换器：透传推理强度并对思考预算应用 answer-room 钳制保护。 */
  protected override buildRequestBodyTransformer(): LocalRequestBodyTransformer {
    return (args, callOptions) => {
      const next: Record<string, unknown> = { ...args };
      if (callOptions.reasoningEffort !== undefined && next.reasoning_effort === undefined) {
        next.reasoning_effort = callOptions.reasoningEffort;
      }

      const rawBudget =
        typeof next.thinking_budget === 'number' ? next.thinking_budget : callOptions.thinkingBudget;
      if (rawBudget !== undefined) {
        const rawMaxTokens =
          typeof next.max_tokens === 'number'
            ? next.max_tokens
            : typeof next.max_completion_tokens === 'number'
              ? next.max_completion_tokens
              : undefined;
        next.thinking_budget = clampThinkingBudget(rawBudget, rawMaxTokens);
      }

      return next;
    };
  }
}
