/** `models.dev` 单个模型的思考选项声明结构。 */
export interface ModelsDevReasoningOption {
  /** 选项类型（常见为 `effort` 或 `toggle`）。 */
  type: string;
  /** 当 `type === 'effort'` 时服务端声明支持的具体档位列表。 */
  values?: string[];
}

/** `models.dev` 单个模型的原始目录条目结构。 */
export interface ModelsDevModelEntry {
  id: string;
  name?: string;
  description?: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  reasoning_options?: ModelsDevReasoningOption[];
  tool_call?: boolean;
  interleaved?: boolean | { field?: string };
  structured_output?: boolean;
  temperature?: boolean;
  status?: string;
  modalities?: {
    input?: string[];
    output?: string[];
  };
  limit?: {
    context?: number;
    input?: number;
    output?: number;
  };
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
  canonical_model_id?: string;
}

/** `models.dev` 单个云端供应商的原始目录条目结构。 */
export interface ModelsDevProviderEntry {
  id: string;
  name?: string;
  /** 该供应商按优先级尝试读取的 API Key 环境变量名数组。 */
  env?: string[];
  /** 建议使用的 Vercel AI SDK 适配器包名（如 `@ai-sdk/openai-compatible`）。 */
  npm?: string;
  /** 供应商默认 OpenAI 兼容或自定义 API Base URL。 */
  api?: string;
  doc?: string;
  models?: Record<string, ModelsDevModelEntry>;
}

/** `models.dev/api.json` 顶层数据结构（键为 providerId）。 */
export type ModelsDevCatalogData = Record<string, ModelsDevProviderEntry>;

/** 落盘在 `~/.myhelper/cache/models-dev.json` 中的缓存信封结构。 */
export interface ModelsDevCacheEnvelope {
  /** 上次成功拉取或校验的毫秒时间戳。 */
  fetchedAt: number;
  /** 远端响应的 ETag，用于条件刷新（If-None-Match）。 */
  etag?: string;
  data: ModelsDevCatalogData;
}

/** `ModelsDevCatalog` 实时目录客户端的构造配置。 */
export interface ModelsDevCatalogOptions {
  /** 实时目录接口地址，默认 `https://models.dev/api.json`。 */
  endpoint?: string;
  /** 可选：本地磁盘缓存文件路径；省略时仅在内存中缓存。 */
  cachePath?: string;
  /** 缓存有效时长（毫秒），默认 24 小时。 */
  ttlMs?: number;
  /** 单次远端 HTTP 拉取超时时间（毫秒），默认 10000。 */
  timeoutMs?: number;
  /** 可选：自定义 fetch 实现（便于单测拦截与离线模拟）。 */
  fetchImpl?: typeof fetch;
  /** 可选：自定义离线内置兜底快照，默认使用仓库内置精简快照。 */
  fallbackData?: ModelsDevCatalogData;
}
