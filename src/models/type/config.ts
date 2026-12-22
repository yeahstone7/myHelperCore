import type {
  ModelCallOptions,
  ModelCapabilities,
  ModelCost,
  ModelDeployment,
  ModelLimits,
  ProviderProtocol,
  ReasoningEffort,
} from '../../core/contract/index.ts';
import type { ModelsDevCatalog } from '../cloud/catalog.ts';

/** `BaseModel` 抽象基类的初始化元数据载体。 */
export interface BaseModelInit {
  id: string;
  providerId: string;
  name: string;
  deployment: ModelDeployment;
  protocol: ProviderProtocol;
  description?: string;
  family?: string;
  status?: string;
  limits: ModelLimits;
  capabilities: ModelCapabilities;
  cost?: ModelCost;
  defaultCallOptions?: ModelCallOptions;
}

/** `BaseProvider` 抽象基类的初始化配置。 */
export interface BaseProviderInit {
  id: string;
  name: string;
  deployment: ModelDeployment;
  protocol: ProviderProtocol;
  baseURL?: string;
  envKeys?: readonly string[];
  defaultCallOptions?: ModelCallOptions;
}

/** 针对单个模型的用户级元信息或调用参数覆盖。 */
export interface ModelMetadataOverride {
  name?: string;
  /** 手动覆盖模型上下文窗口大小（Token 数）。 */
  contextWindow?: number;
  /** 手动覆盖模型协议单步输出能力上限（Token 数）。 */
  maxOutputTokens?: number;
  reasoning?: boolean;
  reasoningEfforts?: readonly ReasoningEffort[];
  toolCall?: boolean;
  defaultCallOptions?: ModelCallOptions;
}

/** 云端商业供应商 `CloudProvider` 的构造配置。 */
export interface CloudProviderOptions {
  /** `models.dev` 中的规范供应商 ID（如 `kimi-code-plan-cn`、`openai`、`anthropic`）。 */
  providerId: string;
  catalog: ModelsDevCatalog;
  /** 可选：自定义环境变量映射，默认使用 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 可选：显式传入的 API Key（优先级高于环境变量）。 */
  apiKey?: string;
  /** 可选：覆盖或扩展凭据环境变量名列表。 */
  envKeys?: readonly string[];
  /** 可选：覆盖目录中的默认 API Base URL。 */
  baseURL?: string;
  /** 可选：附加到每次请求的自定义 HTTP 头。 */
  headers?: Record<string, string>;
  /** 可选：供应商级默认推理调用参数（如默认思考强度 `high`）。 */
  defaultCallOptions?: ModelCallOptions;
  /** 可选：按模型 ID 覆盖目录中的窗口、能力或默认调用参数。 */
  modelOverrides?: Record<string, ModelMetadataOverride>;
}

/** 云端适配器构建 AI SDK `LanguageModel` 时所需的运行时上下文。 */
export interface CloudAdapterContext {
  providerId: string;
  /** `models.dev` 声明的适配器包名（如 `@ai-sdk/openai-compatible` / `@ai-sdk/anthropic`）。 */
  npm?: string;
  protocol: ProviderProtocol;
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** 可选：协议级推理强度枚举，用于兼容不同厂商的思考档位映射。 */
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  /** 是否支持显式思考链路。 */
  supportsReasoning: boolean;
}

/** 本地部署供应商 `LocalProvider` 的公共构造配置。 */
export interface LocalProviderOptions {
  id: string;
  name: string;
  /** 本地或局域网推理服务地址（如 `http://127.0.0.1:8000/v1` 或 `http://192.168.1.10:8000/v1`）。 */
  baseURL: string;
  /** 可选：显式 API Key（本地服务免密时可省略）。 */
  apiKey?: string;
  /** 可选：读取本地服务密钥的环境变量名（如 `OMLX_API_KEY`）。 */
  apiKeyEnv?: string;
  /** 可选：自定义环境变量映射，默认使用 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 可选：附加 HTTP 请求头。 */
  headers?: Record<string, string>;
  /** 本地探测与模型发现超时时间（毫秒），默认 3000。 */
  timeoutMs?: number;
  /** 可选：自定义 fetch 实现（便于单测模拟本地服务）。 */
  fetchImpl?: typeof fetch;
  /** 本地接口未返回上下文长度时的默认窗口（Token 数），默认 131072。 */
  defaultContextWindow?: number;
  /** 本地接口未返回输出上限时的默认最大输出能力（Token 数）。 */
  defaultMaxOutputTokens?: number;
  /** 供应商级默认推理调用参数。 */
  defaultCallOptions?: ModelCallOptions;
  /** 可选：静态声明的保底模型 ID 列表（本地服务离线或未暴露 `/models` 时仍可列出）。 */
  staticModels?: readonly string[];
  /** 可选：按模型 ID 补充或覆盖本地模型元数据。 */
  modelOverrides?: Record<string, ModelMetadataOverride>;
}

/** `OmlxProvider`（本地/局域网 oMLX 节点）的专属构造配置。 */
export interface OmlxProviderOptions extends Omit<LocalProviderOptions, 'id' | 'name' | 'baseURL'> {
  id?: string;
  name?: string;
  baseURL?: string;
  /** oMLX 默认推理强度（如 `xhigh` / `high`）。 */
  defaultReasoningEffort?: ReasoningEffort;
  /** 可选：oMLX 默认单步思考链路 Token 预算上限（自动应用 answer-room 钳制保护）。 */
  defaultThinkingBudget?: number;
}

/** `OllamaProvider`（本地 Ollama 服务）的专属构造配置。 */
export interface OllamaProviderOptions extends Omit<LocalProviderOptions, 'id' | 'name' | 'baseURL'> {
  id?: string;
  name?: string;
  /** Ollama 服务根地址（支持传入 `http://127.0.0.1:11434` 或 `http://127.0.0.1:11434/v1`）。 */
  baseURL?: string;
}

/** 通用本地 OpenAI 兼容推理服务（vLLM / LM Studio / llama.cpp）的构造配置。 */
export interface OpenAICompatibleLocalProviderOptions extends LocalProviderOptions {
  /** 是否在请求体中自动透传 `reasoning_effort` 字段，默认 true。 */
  forwardReasoningEffort?: boolean;
}

/** 用户配置文件 `~/.myhelper/models.json` 中的云端供应商覆盖项。 */
export interface UserCloudProviderOverride {
  baseURL?: string;
  envKeys?: string[];
  apiKey?: string;
  headers?: Record<string, string>;
  defaultCallOptions?: ModelCallOptions;
  models?: Record<string, ModelMetadataOverride>;
}

/** 用户配置文件 `~/.myhelper/models.json` 中的自定义本地节点定义。 */
export interface UserLocalProviderConfig {
  id: string;
  name?: string;
  kind: 'omlx' | 'ollama' | 'openai-compatible';
  baseURL: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  defaultContextWindow?: number;
  defaultMaxOutputTokens?: number;
  defaultCallOptions?: ModelCallOptions;
  staticModels?: string[];
  models?: Record<string, ModelMetadataOverride>;
}

/** `~/.myhelper/models.json` 用户模型配置顶层结构。 */
export interface ModelsUserConfig {
  /** 默认模型引用（格式 `<provider>/<model>`，如 `kimi-code-plan-cn/k3.2-flash`）。 */
  defaultModel?: string;
  /** 全局默认思考强度覆盖（如 `high`）。 */
  defaultReasoningEffort?: ReasoningEffort;
  /** 可选：覆盖 `models.dev` 实时目录地址。 */
  catalogUrl?: string;
  /** 可选：覆盖目录磁盘缓存 TTL（毫秒）。 */
  catalogTtlMs?: number;
  /** 按云端供应商 ID 定制端点、环境变量或模型参数。 */
  cloudProviders?: Record<string, UserCloudProviderOverride>;
  /** 额外声明的本地推理节点（如局域网 Mac Studio oMLX、LM Studio、vLLM）。 */
  localProviders?: UserLocalProviderConfig[];
  /** 自定义供应商短别名映射（如 `{ "kimi": "kimi-code-plan-cn" }`）。 */
  aliases?: Record<string, string>;
}

/** `ModelRegistry` 全局注册表的构造选项。 */
export interface ModelRegistryOptions {
  /** 当模型引用省略 `<provider>/` 前缀时使用的默认供应商 ID。 */
  defaultProviderId?: string;
  /** 云端实时模型目录客户端实例。 */
  catalog?: ModelsDevCatalog;
  /** 可选：自定义环境变量映射，默认 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 可选：预加载的 `~/.myhelper/models.json` 用户配置。 */
  userConfig?: ModelsUserConfig;
  /** 可选：全局默认推理调用参数（应用到无显式覆盖的解析结果）。 */
  defaultCallOptions?: ModelCallOptions;
}
