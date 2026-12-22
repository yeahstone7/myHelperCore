import { normalizeBaseURL } from '../base.ts';
import type { OllamaProviderOptions } from '../type/config.ts';
import {
  LocalProvider,
  pickPositiveInt,
  type DiscoveredLocalModel,
} from './local-provider.ts';

/** 默认本机 Ollama 服务根地址。 */
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

/**
 * 本地 Ollama 推理服务供应商（继承 `LocalProvider`）：
 * 通过原生 `/api/tags` + `/api/show` 动态读取已安装模型清单与真实 `context_length`，
 * 运行时推理统一走 Ollama 提供的 `/v1` OpenAI 兼容协议端点。
 */
export class OllamaProvider extends LocalProvider {
  /** Ollama 原生管理接口根地址（不含 `/v1`）。 */
  private readonly nativeRootURL: string;

  /** 初始化 Ollama 供应商（自动兼容传入 `http://host:11434` 或 `http://host:11434/v1`）。 */
  constructor(options: OllamaProviderOptions = {}) {
    const raw = normalizeBaseURL(options.baseURL ?? DEFAULT_OLLAMA_BASE_URL);
    const nativeRoot = raw.endsWith('/v1') ? raw.slice(0, -3) : raw;
    const runtimeV1 = `${nativeRoot}/v1`;

    super({
      ...options,
      id: options.id ?? 'ollama',
      name: options.name ?? 'Ollama (Local)',
      baseURL: runtimeV1,
      defaultContextWindow: options.defaultContextWindow ?? 65_536,
    });

    this.nativeRootURL = nativeRoot;
  }

  /** 通过 Ollama 原生 `/api/tags` 拉取模型清单，并并发查询 `/api/show` 补全真实上下文窗口与能力。 */
  protected async discoverLiveModels(): Promise<DiscoveredLocalModel[]> {
    const res = await this.fetchImpl(`${this.nativeRootURL}/api/tags`, {
      headers: { Accept: 'application/json', ...this.headers },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Ollama /api/tags HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      models?: Array<{
        name?: string;
        model?: string;
        details?: { family?: string; parameter_size?: string };
      }>;
    };
    const entries = Array.isArray(payload?.models) ? payload.models : [];

    return Promise.all(
      entries
        .map((entry) => ({
          id: entry.name ?? entry.model ?? '',
          family: entry.details?.family,
          parameterSize: entry.details?.parameter_size,
        }))
        .filter((entry) => entry.id.trim().length > 0)
        .map(async (entry) => {
          const detail = await this.inspectOllamaModel(entry.id);
          return {
            id: entry.id,
            name: entry.parameterSize ? `${entry.id} (${entry.parameterSize})` : entry.id,
            ...(entry.family ? { family: entry.family } : {}),
            ...(detail.contextWindow !== undefined ? { contextWindow: detail.contextWindow } : {}),
            ...(detail.reasoning !== undefined ? { reasoning: detail.reasoning } : {}),
            ...(detail.toolCall !== undefined ? { toolCall: detail.toolCall } : {}),
          };
        })
    );
  }

  /** 查询单个模型的 `/api/show` 详情以提取真实 `*.context_length` 与能力声明（单条失败不阻断整体列表）。 */
  private async inspectOllamaModel(
    modelName: string
  ): Promise<{ contextWindow?: number; reasoning?: boolean; toolCall?: boolean }> {
    try {
      const res = await this.fetchImpl(`${this.nativeRootURL}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers },
        body: JSON.stringify({ model: modelName }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return {};

      const info = (await res.json()) as {
        model_info?: Record<string, unknown>;
        capabilities?: string[];
      };
      const contextWindow = extractOllamaContextLength(info.model_info);
      const capabilities = Array.isArray(info.capabilities) ? info.capabilities : [];
      return {
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(capabilities.length > 0
          ? {
              reasoning: capabilities.includes('thinking'),
              toolCall: capabilities.includes('tools'),
            }
          : {}),
      };
    } catch {
      return {};
    }
  }
}

/** 从 Ollama `model_info` 字典中提取 `<arch>.context_length` 真实上下文长度。 */
function extractOllamaContextLength(modelInfo?: Record<string, unknown>): number | undefined {
  if (!modelInfo || typeof modelInfo !== 'object') return undefined;
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith('.context_length') || key === 'context_length') {
      const parsed = pickPositiveInt(value);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}
