import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import type { ModelCallOptions } from '../../core/contract/index.ts';
import {
  applyParallelToolCallsToBody,
  BaseModel,
  BaseProvider,
  cleanCallOptions,
  normalizeBaseURL,
  stripAssistantReasoningFromBody,
} from '../base.ts';
import type { BaseModelInit, LocalProviderOptions, ModelMetadataOverride } from '../type/config.ts';
import type { ListProviderModelsOptions, ProviderHealth } from '../type/provider.ts';

const DEFAULT_LOCAL_CONTEXT_WINDOW = 131_072;
const DEFAULT_LOCAL_DISCOVERY_TIMEOUT_MS = 3_000;
const LOCAL_DISCOVERY_CACHE_TTL_MS = 15_000;

/** 本地模型请求体变换钩子（供 oMLX / Ollama / 通用本地后端按需注入推理强度或预算字段）。 */
export type LocalRequestBodyTransformer = (
  args: Record<string, unknown>,
  callOptions: ModelCallOptions
) => Record<string, unknown>;

/** 本地模型发现返回的单条元信息摘要。 */
export interface DiscoveredLocalModel {
  id: string;
  name?: string;
  description?: string;
  family?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  toolCall?: boolean;
}

/** 构造 `LocalModel` 时所需的本地运行时连接上下文。 */
export interface LocalModelRuntimeContext {
  providerId: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  transformRequestBody?: LocalRequestBodyTransformer;
}

/**
 * 本地部署大模型实现类（继承 `BaseModel`）：
 * 统一通过 OpenAI 兼容本地端点执行推理，并支持各本地引擎（如 oMLX）挂载自定义请求体转换钩子。
 */
export class LocalModel extends BaseModel {
  private readonly runtime: LocalModelRuntimeContext;

  /** 用标准元信息与本地连接上下文初始化 `LocalModel`。 */
  constructor(init: BaseModelInit, runtime: LocalModelRuntimeContext) {
    super(init);
    this.runtime = runtime;
  }

  /** 构建绑定到本地服务地址与自定义请求体钩子的 AI SDK `LanguageModel`。 */
  protected createLanguageModel(callOptions: ModelCallOptions): LanguageModel {
    const transform = this.runtime.transformRequestBody;
    const stripReasoning = callOptions.preserveReasoning === false;
    const disableParallelTools = callOptions.parallelToolCalls === false;
    const client = createOpenAICompatible({
      name: this.runtime.providerId,
      baseURL: this.runtime.baseURL,
      apiKey: this.runtime.apiKey || 'local-no-key',
      ...(this.runtime.headers ? { headers: this.runtime.headers } : {}),
      includeUsage: true,
      ...(transform || stripReasoning || disableParallelTools
        ? {
            transformRequestBody: (args) => {
              const sanitized = stripReasoning
                ? stripAssistantReasoningFromBody(args as Record<string, unknown>)
                : (args as Record<string, unknown>);
              const transformed = transform ? transform(sanitized, callOptions) : sanitized;
              return applyParallelToolCallsToBody(transformed, callOptions.parallelToolCalls);
            },
          }
        : {}),
    });
    return client.chatModel(this.id);
  }

  /** 返回应用了新默认调用参数的不可变 `LocalModel` 副本。 */
  protected cloneWithOptions(nextDefaultCallOptions: ModelCallOptions): LocalModel {
    return new LocalModel(
      {
        ...this.toDescriptor(),
        defaultCallOptions: nextDefaultCallOptions,
      },
      this.runtime
    );
  }
}

/**
 * 本地部署大模型供应商抽象基类（继承 `BaseProvider`）：
 * 封装本地推理节点共有的动态模型发现缓存、在线健康探测、静态模型兜底与用户元信息覆盖，
 * 具体引擎（oMLX / Ollama / 通用 OpenAI 兼容服务）只需实现发现接口与请求体转换钩子。
 */
export abstract class LocalProvider extends BaseProvider {
  protected readonly env: NodeJS.ProcessEnv;
  protected readonly explicitApiKey?: string;
  protected readonly headers?: Record<string, string>;
  protected readonly timeoutMs: number;
  protected readonly fetchImpl: typeof fetch;
  protected readonly defaultContextWindow: number;
  protected readonly defaultMaxOutputTokens?: number;
  protected readonly staticModels: readonly string[];
  protected readonly modelOverrides: Record<string, ModelMetadataOverride>;

  private discoveredCache: { fetchedAt: number; items: DiscoveredLocalModel[] } | null = null;

  /** 初始化本地供应商公共配置与超时/默认窗口策略。 */
  protected constructor(options: LocalProviderOptions) {
    super({
      id: options.id,
      name: options.name,
      deployment: 'local',
      protocol: 'openai-compatible',
      baseURL: options.baseURL,
      envKeys: options.apiKeyEnv ? [options.apiKeyEnv] : [],
      defaultCallOptions: options.defaultCallOptions,
    });

    this.env = options.env ?? process.env;
    this.explicitApiKey = options.apiKey;
    this.headers = options.headers ? { ...options.headers } : undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_DISCOVERY_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultContextWindow = options.defaultContextWindow ?? DEFAULT_LOCAL_CONTEXT_WINDOW;
    this.defaultMaxOutputTokens = options.defaultMaxOutputTokens;
    this.staticModels = [...(options.staticModels ?? [])];
    this.modelOverrides = options.modelOverrides ?? {};
  }

  /** 本地节点只要配置了非空服务地址即视为已配置（是否在线由 `checkHealth` 探测）。 */
  isConfigured(): boolean {
    return Boolean(this.baseURL);
  }

  /** 主动探测本地服务在线状态、延迟及当前加载的模型数（离线时不抛异常）。 */
  override async checkHealth(): Promise<ProviderHealth> {
    const startedAt = performance.now();
    try {
      const discovered = await this.discoverLiveModels();
      const latencyMs = Math.round(performance.now() - startedAt);
      this.discoveredCache = { fetchedAt: Date.now(), items: discovered };
      return {
        ok: true,
        latencyMs,
        modelCount: discovered.length,
        message: `${discovered.length} model(s) ready at ${this.baseURL}`,
      };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - startedAt);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, latencyMs, message };
    }
  }

  /** 列出本地节点全部可用模型（优先实时探测结果，合并静态声明与用户覆盖；离线时回退静态清单）。 */
  async listModels(options?: ListProviderModelsOptions): Promise<LocalModel[]> {
    const discovered = await this.getDiscoveredModels(options?.refresh === true);
    const merged = new Map<string, DiscoveredLocalModel>();

    for (const item of discovered) {
      merged.set(item.id, item);
    }
    for (const staticId of this.staticModels) {
      if (!merged.has(staticId)) {
        merged.set(staticId, { id: staticId });
      }
    }
    for (const overrideId of Object.keys(this.modelOverrides)) {
      if (!merged.has(overrideId)) {
        merged.set(overrideId, { id: overrideId });
      }
    }

    return Array.from(merged.values()).map((item) => this.instantiateModel(item));
  }

  /** 解析指定本地模型 ID（优先复用发现到的真实元数据，未在列表内时也允许按默认窗口直连）。 */
  async getModel(modelId: string, overrides?: ModelCallOptions): Promise<LocalModel> {
    const discovered = await this.getDiscoveredModels(false);
    const matched = discovered.find((item) => item.id === modelId) ?? { id: modelId };
    return this.instantiateModel(matched, overrides);
  }

  /** 同步构建本地模型实例（供同步默认启动或离线回退路径使用，不发起网络探测）。 */
  getModelSync(modelId: string, overrides?: ModelCallOptions): LocalModel {
    const cached = this.discoveredCache?.items.find((item) => item.id === modelId);
    return this.instantiateModel(cached ?? { id: modelId }, overrides);
  }

  /** 由子类实现：调用对应本地引擎的实时接口获取当前已加载/已安装模型列表。 */
  protected abstract discoverLiveModels(): Promise<DiscoveredLocalModel[]>;

  /** 可由子类重写：返回推理请求体转换钩子（如 oMLX 注入 `reasoning_effort` 与 `thinking_budget`）。 */
  protected buildRequestBodyTransformer(): LocalRequestBodyTransformer | undefined {
    return undefined;
  }

  /** 可由子类重写：返回推理请求实际使用的 OpenAI 兼容 Base URL（如 Ollama 自动补 `/v1`）。 */
  protected getRuntimeBaseURL(): string {
    return this.baseURL!;
  }

  /** 通用 OpenAI 兼容 `/models` 实时探测实现（适配 oMLX、vLLM、LM Studio、llama.cpp）。 */
  protected async fetchOpenAICompatibleModels(endpointBaseURL = this.getRuntimeBaseURL()): Promise<DiscoveredLocalModel[]> {
    const apiKey = this.resolveApiKey(this.env, this.explicitApiKey);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.headers,
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };

    const res = await this.fetchImpl(`${normalizeBaseURL(endpointBaseURL)}/models`, {
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Local provider "${this.id}" /models HTTP ${res.status}`);
    }

    const payload = (await res.json()) as { data?: Array<Record<string, unknown>> };
    const entries = Array.isArray(payload?.data) ? payload.data : [];
    const results: DiscoveredLocalModel[] = [];

    for (const raw of entries) {
      if (typeof raw?.id !== 'string' || !raw.id.trim()) continue;
      const contextWindow = pickPositiveInt(
        raw.context_length,
        raw.max_model_len,
        raw.max_context_length,
        raw.n_ctx
      );
      const maxOutputTokens = pickPositiveInt(raw.max_output_tokens, raw.max_tokens);
      results.push({
        id: raw.id,
        name: typeof raw.display_name === 'string' ? raw.display_name : raw.id,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(typeof raw.supports_reasoning === 'boolean' ? { reasoning: raw.supports_reasoning } : {}),
      });
    }

    return results;
  }

  /** 读取带短 TTL 缓存的本地动态发现列表，服务离线时静默返回空数组。 */
  private async getDiscoveredModels(refresh: boolean): Promise<DiscoveredLocalModel[]> {
    const now = Date.now();
    if (!refresh && this.discoveredCache && now - this.discoveredCache.fetchedAt < LOCAL_DISCOVERY_CACHE_TTL_MS) {
      return this.discoveredCache.items;
    }

    try {
      const items = await this.discoverLiveModels();
      this.discoveredCache = { fetchedAt: now, items };
      return items;
    } catch {
      return this.discoveredCache?.items ?? [];
    }
  }

  /** 将发现摘要、用户覆盖项与本地运行时上下文合并为 `LocalModel` 实例。 */
  private instantiateModel(
    discovered: DiscoveredLocalModel,
    overrides?: ModelCallOptions
  ): LocalModel {
    const modelOverride = this.modelOverrides[discovered.id];
    const contextWindow =
      modelOverride?.contextWindow ?? discovered.contextWindow ?? this.defaultContextWindow;
    const maxOutputTokens =
      modelOverride?.maxOutputTokens ?? discovered.maxOutputTokens ?? this.defaultMaxOutputTokens;
    const mergedCallOptions = cleanCallOptions({
      ...this.defaultCallOptions,
      ...modelOverride?.defaultCallOptions,
      ...cleanCallOptions(overrides),
    });

    const init: BaseModelInit = {
      id: discovered.id,
      providerId: this.id,
      name: modelOverride?.name ?? discovered.name ?? discovered.id,
      deployment: 'local',
      protocol: 'openai-compatible',
      ...(discovered.description ? { description: discovered.description } : {}),
      ...(discovered.family ? { family: discovered.family } : {}),
      limits: {
        contextWindow,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      },
      capabilities: {
        reasoning: modelOverride?.reasoning ?? discovered.reasoning ?? true,
        ...(modelOverride?.reasoningEfforts ? { reasoningEfforts: modelOverride.reasoningEfforts } : {}),
        toolCall: modelOverride?.toolCall ?? discovered.toolCall ?? true,
        structuredOutput: true,
        promptCache: true,
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      defaultCallOptions: mergedCallOptions,
    };

    return new LocalModel(init, {
      providerId: this.id,
      baseURL: this.getRuntimeBaseURL(),
      apiKey: this.resolveApiKey(this.env, this.explicitApiKey),
      headers: this.headers,
      transformRequestBody: this.buildRequestBodyTransformer(),
    });
  }
}

/** 从多个候选字段中提取首个合法正整数，均非法时返回 undefined。 */
export function pickPositiveInt(...candidates: unknown[]): number | undefined {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}
