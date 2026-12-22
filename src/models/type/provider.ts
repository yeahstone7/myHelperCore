import type {
  ModelCallOptions,
  ModelContract,
  ModelDeployment,
  ProviderProtocol,
} from '../../core/contract/index.ts';

/** 供应商连通性与可用性探测结果。 */
export interface ProviderHealth {
  ok: boolean;
  /** 探测耗时（毫秒）。 */
  latencyMs?: number;
  /** 探测发现的可用模型数量。 */
  modelCount?: number;
  /** 诊断说明或失败原因。 */
  message?: string;
}

/** 供应商列出模型时的可选控制参数。 */
export interface ListProviderModelsOptions {
  /** 为 true 时跳过本地内存/磁盘缓存并主动刷新远端目录或本地端点探测。 */
  refresh?: boolean;
}

/** 模型供应商抽象契约：统一屏蔽云端目录拉取与本地服务动态发现的差异。 */
export interface ModelProviderContract {
  readonly id: string;
  readonly name: string;
  readonly deployment: ModelDeployment;
  readonly protocol: ProviderProtocol;
  readonly baseURL?: string;
  /** 该供应商按优先级尝试读取凭据的环境变量名列表（本地免密节点可为空数组）。 */
  readonly envKeys: readonly string[];
  /** 判断当前环境是否已具备调用该供应商的基本配置（云端查密钥，本地查端点）。 */
  isConfigured(): boolean;
  /** 可选：探测本地服务或远端端点在线状态与延迟。 */
  checkHealth?(): Promise<ProviderHealth>;
  /** 列出该供应商当前提供的标准模型实例列表。 */
  listModels(options?: ListProviderModelsOptions): Promise<ModelContract[]>;
  /** 按模型 ID 解析具体模型实例（支持应用调用参数覆盖）。 */
  getModel(modelId: string, overrides?: ModelCallOptions): Promise<ModelContract>;
}

/** 注册表按条件筛选供应商时的过滤选项。 */
export interface ListProvidersFilter {
  deployment?: ModelDeployment;
  /** 仅返回当前环境已配置可用凭据或端点的供应商。 */
  configuredOnly?: boolean;
}

/** 注册表按条件列出模型时的过滤选项。 */
export interface ListModelsFilter extends ListProvidersFilter {
  /** 仅查询指定供应商（支持别名）。 */
  providerId?: string;
  /** 为 true 时主动刷新云端目录缓存与本地动态发现结果。 */
  refresh?: boolean;
}

/** 全局模型注册表契约：统一管理云端与本地供应商、别名映射与 `<provider>/<model>` 解析。 */
export interface ModelRegistryContract {
  /** 注册一个供应商实例及其可选短别名（如 kimi-code -> kimi-code-plan-cn）。 */
  registerProvider(provider: ModelProviderContract, aliases?: readonly string[]): void;
  /** 按规范 ID 或别名查找已注册供应商。 */
  getProvider(providerIdOrAlias: string): ModelProviderContract | undefined;
  /** 列出所有已注册（或满足过滤条件）的供应商。 */
  listProviders(filter?: ListProvidersFilter): ModelProviderContract[];
  /** 解析模型引用（支持 `<provider>/<model>` 或结合默认供应商的纯模型名）。 */
  resolveModel(ref: string, overrides?: ModelCallOptions): Promise<ModelContract>;
  /** 聚合列出满足条件的全部标准模型。 */
  listModels(filter?: ListModelsFilter): Promise<ModelContract[]>;
  /** 可选：强制从远端刷新云端实时模型目录并写入本地缓存。 */
  refreshCloudCatalog?(): Promise<void>;
}
