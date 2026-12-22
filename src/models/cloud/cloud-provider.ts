import type { LanguageModel } from 'ai';
import type { ModelCallOptions, ModelProviderOptions } from '../../core/contract/index.ts';
import { BaseModel, BaseProvider, cleanCallOptions, normalizeBaseURL } from '../base.ts';
import type { ModelsDevModelEntry, ModelsDevProviderEntry } from '../type/catalog.ts';
import type {
  BaseModelInit,
  CloudAdapterContext,
  CloudProviderOptions,
  ModelMetadataOverride,
} from '../type/config.ts';
import type { ListProviderModelsOptions, ProviderHealth } from '../type/provider.ts';
import { buildCloudProviderOptions, createCloudLanguageModel } from './adapters.ts';
import { convertCatalogEntryToModelInit, ModelsDevCatalog, resolveProtocolFromNpm } from './catalog.ts';

/**
 * 云端商业大模型实现类（继承 `BaseModel`）：
 * 元数据由 `models.dev` 实时目录自动填充，推理执行通过协议适配器动态桥接到对应官方 AI SDK。
 */
export class CloudModel extends BaseModel {
  private readonly adapterContext: CloudAdapterContext;

  /** 用标准元信息与云端适配器上下文初始化 `CloudModel`。 */
  constructor(init: BaseModelInit, adapterContext: CloudAdapterContext) {
    super(init);
    this.adapterContext = adapterContext;
  }

  /** 按当前合并后的推理参数创建底层 AI SDK `LanguageModel`。 */
  protected createLanguageModel(callOptions: ModelCallOptions): LanguageModel {
    return createCloudLanguageModel(this.id, this.adapterContext, callOptions);
  }

  /** 为原生云端协议生成 `providerOptions`。 */
  protected override buildProviderOptions(
    callOptions: ModelCallOptions
  ): ModelProviderOptions | undefined {
    return buildCloudProviderOptions(this.adapterContext, callOptions);
  }

  /** 返回应用了新默认调用选项的不可变 `CloudModel` 副本。 */
  protected cloneWithOptions(nextDefaultCallOptions: ModelCallOptions): CloudModel {
    return new CloudModel(
      {
        ...this.toDescriptor(),
        defaultCallOptions: nextDefaultCallOptions,
      },
      this.adapterContext
    );
  }
}

/**
 * 云端商业大模型供应商实现类（继承 `BaseProvider`）：
 * 直接对接 `ModelsDevCatalog` 实时目录，自动继承厂商端点、环境变量鉴权列表与全量模型元信息，
 * 同时允许通过用户配置覆盖 `baseURL`、`envKeys`、请求头及单模型参数。
 */
export class CloudProvider extends BaseProvider {
  private readonly catalog: ModelsDevCatalog;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitApiKey?: string;
  private readonly headers?: Record<string, string>;
  private readonly modelOverrides: Record<string, ModelMetadataOverride>;
  private readonly npmPackage?: string;

  /** 基于 `models.dev` 目录条目与可选用户覆盖配置初始化云端供应商。 */
  constructor(options: CloudProviderOptions) {
    const entry = options.catalog.getProviderEntrySync(options.providerId);
    const envKeys =
      options.envKeys && options.envKeys.length > 0
        ? options.envKeys
        : entry?.env ?? [];
    const baseURL = options.baseURL ?? entry?.api;
    const protocol = resolveProtocolFromNpm(entry?.npm);

    super({
      id: options.providerId,
      name: entry?.name ?? options.providerId,
      deployment: 'cloud',
      protocol,
      baseURL,
      envKeys,
      defaultCallOptions: options.defaultCallOptions,
    });

    this.catalog = options.catalog;
    this.env = options.env ?? process.env;
    this.explicitApiKey = options.apiKey;
    this.headers = options.headers ? { ...options.headers } : undefined;
    this.modelOverrides = options.modelOverrides ?? {};
    this.npmPackage = entry?.npm;
  }

  /** 判断是否已配置显式 API Key 或任意匹配的环境变量密钥。 */
  isConfigured(): boolean {
    return Boolean(this.resolveApiKey(this.env, this.explicitApiKey));
  }

  /** 探测云端供应商配置状态；对 OpenAI 兼容端点且已配密钥时尝试轻量请求 `/models` 校验连通性。 */
  override async checkHealth(): Promise<ProviderHealth> {
    const apiKey = this.resolveApiKey(this.env, this.explicitApiKey);
    if (!apiKey) {
      const hint = this.envKeys.length > 0 ? `Missing env: ${this.envKeys.join(' / ')}` : 'Missing API key';
      return { ok: false, message: hint };
    }

    if (this.protocol !== 'openai-compatible' || !this.baseURL) {
      return { ok: true, message: 'API key configured' };
    }

    const startedAt = performance.now();
    try {
      const res = await fetch(`${normalizeBaseURL(this.baseURL)}/models`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...this.headers,
        },
        signal: AbortSignal.timeout(5_000),
      });
      const latencyMs = Math.round(performance.now() - startedAt);
      if (!res.ok) {
        return { ok: false, latencyMs, message: `HTTP ${res.status}` };
      }
      const payload = (await res.json()) as { data?: unknown[] };
      const modelCount = Array.isArray(payload?.data) ? payload.data.length : undefined;
      return { ok: true, latencyMs, ...(modelCount !== undefined ? { modelCount } : {}) };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - startedAt);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, latencyMs, message };
    }
  }

  /** 从实时 `models.dev` 目录读取并构建该供应商下的全部标准模型列表。 */
  async listModels(options?: ListProviderModelsOptions): Promise<CloudModel[]> {
    const entry = await this.catalog.getProviderEntry(this.id, { refresh: options?.refresh });
    if (!entry?.models) return [];
    return Object.values(entry.models).map((modelEntry) => this.instantiateModel(entry, modelEntry));
  }

  /** 按模型 ID 异步解析标准 `CloudModel`；目录中尚无刚发布的新模型时也允许按兜底元信息直连。 */
  async getModel(modelId: string, overrides?: ModelCallOptions): Promise<CloudModel> {
    const entry =
      (await this.catalog.getProviderEntry(this.id)) ?? this.buildFallbackProviderEntry();
    const modelEntry = entry.models?.[modelId] ?? this.buildSynthesizedModelEntry(modelId);
    return this.instantiateModel(entry, modelEntry, overrides);
  }

  /** 同步解析模型实例（仅读取当前内存/磁盘/内置目录快照，不发起网络 IO）。 */
  getModelSync(modelId: string, overrides?: ModelCallOptions): CloudModel {
    const entry = this.catalog.getProviderEntrySync(this.id) ?? this.buildFallbackProviderEntry();
    const modelEntry = entry.models?.[modelId] ?? this.buildSynthesizedModelEntry(modelId);
    return this.instantiateModel(entry, modelEntry, overrides);
  }

  /** 将 `models.dev` 原始条目装配为 `CloudModel` 实例并应用供应商级/模型级/单次调用覆盖。 */
  private instantiateModel(
    providerEntry: ModelsDevProviderEntry,
    modelEntry: ModelsDevModelEntry,
    overrides?: ModelCallOptions
  ): CloudModel {
    const modelOverride = this.modelOverrides[modelEntry.id];
    const init = convertCatalogEntryToModelInit(providerEntry, modelEntry, {
      defaultCallOptions: this.defaultCallOptions,
      override: modelOverride,
    });
    const mergedCallOptions = cleanCallOptions({
      ...init.defaultCallOptions,
      ...cleanCallOptions(overrides),
    });

    const resolvedBaseURL = this.baseURL ?? (providerEntry.api ? normalizeBaseURL(providerEntry.api) : undefined);
    const resolvedNpm = this.npmPackage ?? providerEntry.npm;
    const adapterContext: CloudAdapterContext = {
      providerId: this.id,
      npm: resolvedNpm,
      protocol: init.protocol,
      baseURL: resolvedBaseURL,
      apiKey: this.resolveApiKey(this.env, this.explicitApiKey),
      headers: this.headers,
      supportedReasoningEfforts: init.capabilities.reasoningEfforts,
      supportsReasoning: init.capabilities.reasoning,
    };

    return new CloudModel(
      {
        ...init,
        defaultCallOptions: mergedCallOptions,
      },
      adapterContext
    );
  }

  /** 构造目录缺失当前供应商时的最小回退描述符。 */
  private buildFallbackProviderEntry(): ModelsDevProviderEntry {
    return {
      id: this.id,
      name: this.name,
      env: [...this.envKeys],
      npm: this.npmPackage ?? '@ai-sdk/openai-compatible',
      api: this.baseURL,
      models: {},
    };
  }

  /** 为目录尚未收录的日零新模型构造保守默认条目，避免阻塞用户第一时间尝鲜。 */
  private buildSynthesizedModelEntry(modelId: string): ModelsDevModelEntry {
    return {
      id: modelId,
      name: modelId,
      reasoning: true,
      tool_call: true,
      structured_output: true,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 131_072 },
    };
  }
}
