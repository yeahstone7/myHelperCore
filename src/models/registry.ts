import type { ModelCallOptions, ModelContract } from '../core/contract/index.ts';
import { BaseModel, BaseProvider, cleanCallOptions } from './base.ts';
import { ModelsDevCatalog } from './cloud/catalog.ts';
import { CloudProvider } from './cloud/cloud-provider.ts';
import { LocalProvider } from './local/local-provider.ts';
import { OllamaProvider } from './local/ollama.ts';
import { OmlxProvider } from './local/omlx.ts';
import { OpenAICompatibleLocalProvider } from './local/openai-compat.ts';
import type { ModelsDevCatalogData } from './type/catalog.ts';
import type {
  ModelRegistryOptions,
  ModelsUserConfig,
  UserLocalProviderConfig,
} from './type/config.ts';
import type {
  ListModelsFilter,
  ListProvidersFilter,
  ModelProviderContract,
  ModelRegistryContract,
} from './type/provider.ts';

/** 默认云端供应商 ID（Kimi Code 中国端点）。 */
export const BUILTIN_DEFAULT_PROVIDER_ID = 'kimi-code-plan-cn';

/** 内置常用供应商短别名映射，方便 CLI / TUI / 环境变量快速引用。 */
export const DEFAULT_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  kimi: 'kimi-code-plan-cn',
  'kimi-code': 'kimi-code-plan-cn',
  'kimi-code-cn': 'kimi-code-plan-cn',
  'kimi-code-global': 'kimi-code-plan-global',
  moonshot: 'moonshotai-cn',
  claude: 'anthropic',
  gemini: 'google',
};

/**
 * 统一模型与供应商注册表：
 * - 同时纳管「云端商业供应商（基于实时 `models.dev` 目录自动水合 300+ 厂商）」与「自研本地部署供应商（oMLX / Ollama / 通用 OpenAI 兼容节点）」；
 * - 支持短别名、`<provider>/<model>` 规范解析（兼容 OpenRouter 嵌套斜杠模型名）以及全局/供应商级调用参数合并。
 */
export class ModelRegistry implements ModelRegistryContract {
  private readonly defaultProviderId: string;
  private readonly catalog: ModelsDevCatalog;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userConfig: ModelsUserConfig;
  private readonly defaultCallOptions: ModelCallOptions;

  private readonly providers = new Map<string, ModelProviderContract>();
  private readonly aliases = new Map<string, string>();

  /** 初始化模型注册表，装载默认别名、用户自定义本地节点及当前目录快照中的云端供应商。 */
  constructor(options: ModelRegistryOptions = {}) {
    this.defaultProviderId = options.defaultProviderId ?? BUILTIN_DEFAULT_PROVIDER_ID;
    this.catalog = options.catalog ?? new ModelsDevCatalog();
    this.env = options.env ?? process.env;
    this.userConfig = options.userConfig ?? {};
    this.defaultCallOptions = cleanCallOptions(options.defaultCallOptions);

    for (const [alias, target] of Object.entries(DEFAULT_PROVIDER_ALIASES)) {
      this.aliases.set(alias, target);
    }
    if (this.userConfig.aliases) {
      for (const [alias, target] of Object.entries(this.userConfig.aliases)) {
        this.aliases.set(alias, target);
      }
    }

    // 注册用户在 ~/.myhelper/models.json 中声明的自定义本地推理节点
    for (const localCfg of this.userConfig.localProviders ?? []) {
      this.registerProvider(instantiateUserLocalProvider(localCfg, this.env));
    }

    // 按当前同步快照预水合内置云端供应商（联网刷新后会动态补齐新增的 300+ 厂商）
    this.hydrateCloudProviders(this.catalog.getSnapshotSync());
  }

  /** 注册一个供应商实例及其可选短别名（同 ID 重复注册时以新实例覆盖）。 */
  registerProvider(provider: ModelProviderContract, aliases: readonly string[] = []): void {
    this.providers.set(provider.id, provider);
    for (const alias of aliases) {
      const normalized = alias.trim();
      if (normalized && normalized !== provider.id) {
        this.aliases.set(normalized, provider.id);
      }
    }
  }

  /** 按规范 ID 或短别名查找已注册供应商；若尚未注册则尝试从目录快照按需实例化云端供应商。 */
  getProvider(providerIdOrAlias: string): ModelProviderContract | undefined {
    const canonical = this.resolveProviderId(providerIdOrAlias);
    const existing = this.providers.get(canonical);
    if (existing) return existing;

    const entry = this.catalog.getProviderEntrySync(canonical);
    if (!entry) return undefined;
    const created = this.createCloudProvider(canonical);
    this.providers.set(canonical, created);
    return created;
  }

  /** 列出所有满足部署形态与配置状态过滤条件的供应商。 */
  listProviders(filter: ListProvidersFilter = {}): ModelProviderContract[] {
    const results: ModelProviderContract[] = [];
    for (const provider of this.providers.values()) {
      if (filter.deployment && provider.deployment !== filter.deployment) continue;
      if (filter.configuredOnly && !provider.isConfigured()) continue;
      results.push(provider);
    }
    return results.sort((a, b) => {
      if (a.deployment !== b.deployment) return a.deployment === 'cloud' ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
  }

  /** 强制刷新云端 `models.dev` 实时目录并将新出现的商业供应商水合到注册表中。 */
  async refreshCloudCatalog(): Promise<void> {
    const data = await this.catalog.refresh();
    this.hydrateCloudProviders(data);
  }

  /**
   * 异步解析标准模型引用（支持 `<provider>/<model>`、别名 `<alias>/<model>` 或省略前缀的纯 `<model>`）：
   * 会自动按需加载最新云端目录缓存或本地模型元数据，并合并全局默认思考强度与单次覆盖参数。
   */
  async resolveModel(ref: string, overrides?: ModelCallOptions): Promise<ModelContract> {
    const { providerId, modelId } = parseModelRef(ref, this.defaultProviderId);
    const canonicalProviderId = this.resolveProviderId(providerId);

    // 若目标供应商尚未注册，先异步刷新/加载一次云端目录确认是否为实时目录中的商业厂商
    let provider = this.providers.get(canonicalProviderId);
    if (!provider) {
      const data = await this.catalog.load();
      this.hydrateCloudProviders(data);
      provider = this.providers.get(canonicalProviderId);
    }

    if (!provider) {
      throw new Error(
        `Unknown model provider "${providerId}" (from ref "${ref}"). Check configured cloud/local providers.`
      );
    }

    const effectiveOverrides = cleanCallOptions({
      ...this.defaultCallOptions,
      ...cleanCallOptions(overrides),
    });
    return provider.getModel(modelId, effectiveOverrides);
  }

  /**
   * 同步解析模型引用（仅使用已注册供应商与本地目录快照，不触发网络 IO）：
   * 适合默认模型初始化及零延迟启动场景。
   */
  resolveModelSync(ref: string, overrides?: ModelCallOptions): BaseModel {
    const { providerId, modelId } = parseModelRef(ref, this.defaultProviderId);
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error(
        `Unknown model provider "${providerId}" (from ref "${ref}"). Check configured cloud/local providers.`
      );
    }

    const effectiveOverrides = cleanCallOptions({
      ...this.defaultCallOptions,
      ...cleanCallOptions(overrides),
    });

    if (provider instanceof CloudProvider) {
      return provider.getModelSync(modelId, effectiveOverrides);
    }
    if (provider instanceof LocalProvider) {
      return provider.getModelSync(modelId, effectiveOverrides);
    }
    throw new Error(
      `Provider "${provider.id}" does not support synchronous resolution; use resolveModel() instead.`
    );
  }

  /** 聚合列出满足条件的全部云端与本地模型（单个离线本地节点异常不会拖垮整体列表）。 */
  async listModels(filter: ListModelsFilter = {}): Promise<ModelContract[]> {
    if (!filter.deployment || filter.deployment === 'cloud') {
      const data = await this.catalog.load({ refresh: filter.refresh });
      this.hydrateCloudProviders(data);
    }

    let targets: ModelProviderContract[];
    if (filter.providerId) {
      const single = this.getProvider(filter.providerId);
      targets = single ? [single] : [];
    } else {
      targets = this.listProviders({
        deployment: filter.deployment,
        configuredOnly: filter.configuredOnly,
      });
    }

    const settled = await Promise.all(
      targets.map(async (provider) => {
        try {
          return await provider.listModels({ refresh: filter.refresh });
        } catch {
          return [];
        }
      })
    );
    return settled.flat();
  }

  /** 返回当前生效的规范供应商 ID（自动展开短别名）。 */
  resolveProviderId(providerIdOrAlias: string): string {
    const trimmed = providerIdOrAlias.trim();
    return this.aliases.get(trimmed) ?? trimmed;
  }

  /** 从 `models.dev` 目录快照中补齐所有尚未被显式注册的云端商业供应商。 */
  private hydrateCloudProviders(catalogData: ModelsDevCatalogData): void {
    const providerIds = new Set<string>([
      ...Object.keys(catalogData),
      ...Object.keys(this.userConfig.cloudProviders ?? {}),
    ]);
    for (const providerId of providerIds) {
      if (this.providers.has(providerId)) continue;
      this.providers.set(providerId, this.createCloudProvider(providerId));
    }
  }

  /** 结合用户配置覆盖构造单个 `CloudProvider` 实例。 */
  private createCloudProvider(providerId: string): CloudProvider {
    const override = this.userConfig.cloudProviders?.[providerId];
    return new CloudProvider({
      providerId,
      catalog: this.catalog,
      env: this.env,
      apiKey: override?.apiKey,
      envKeys: override?.envKeys,
      baseURL: override?.baseURL,
      headers: override?.headers,
      defaultCallOptions: override?.defaultCallOptions,
      modelOverrides: override?.models,
    });
  }
}

/** 解析 `<provider>/<model>` 引用；遇到多层斜杠（如 OpenRouter）时仅按首个 `/` 切分。 */
export function parseModelRef(
  rawRef: string,
  defaultProviderId = BUILTIN_DEFAULT_PROVIDER_ID
): { providerId: string; modelId: string } {
  const trimmed = rawRef.trim();
  if (!trimmed) {
    throw new Error('Model reference cannot be empty');
  }
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx === -1) {
    return { providerId: defaultProviderId, modelId: trimmed };
  }
  const providerId = trimmed.slice(0, slashIdx).trim();
  const modelId = trimmed.slice(slashIdx + 1).trim();
  if (!providerId || !modelId) {
    throw new Error(`Invalid model reference "${rawRef}": expected "<provider>/<model>"`);
  }
  return { providerId, modelId };
}

/** 按 `~/.myhelper/models.json` 中的本地节点声明实例化对应本地供应商。 */
function instantiateUserLocalProvider(
  cfg: UserLocalProviderConfig,
  env: NodeJS.ProcessEnv
): BaseProvider {
  const shared = {
    id: cfg.id,
    name: cfg.name ?? cfg.id,
    baseURL: cfg.baseURL,
    apiKey: cfg.apiKey,
    apiKeyEnv: cfg.apiKeyEnv,
    env,
    headers: cfg.headers,
    defaultContextWindow: cfg.defaultContextWindow,
    defaultMaxOutputTokens: cfg.defaultMaxOutputTokens,
    defaultCallOptions: cfg.defaultCallOptions,
    staticModels: cfg.staticModels,
    modelOverrides: cfg.models,
  };

  if (cfg.kind === 'omlx') {
    return new OmlxProvider(shared);
  }
  if (cfg.kind === 'ollama') {
    return new OllamaProvider(shared);
  }
  return new OpenAICompatibleLocalProvider(shared);
}
