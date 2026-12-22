import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  ModelCallOptions,
  ModelCapabilities,
  ModelCost,
  ProviderProtocol,
  ReasoningEffort,
} from '../../core/contract/index.ts';
import type {
  ModelsDevCacheEnvelope,
  ModelsDevCatalogData,
  ModelsDevCatalogOptions,
  ModelsDevModelEntry,
  ModelsDevProviderEntry,
} from '../type/catalog.ts';
import type { BaseModelInit, ModelMetadataOverride } from '../type/config.ts';
import { FALLBACK_MODELS_DEV_CATALOG } from './fallback.ts';

/** `models.dev` 公共实时模型目录地址。 */
export const DEFAULT_MODELS_DEV_ENDPOINT = 'https://models.dev/api.json';
const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CATALOG_TIMEOUT_MS = 10_000;
const DEFAULT_CLOUD_CONTEXT_WINDOW = 131_072;
/** 针对特定云端模型的内置默认调用策略（仅在模型实测明确受益时收口，不影响其他模型默认行为）。 */
const BUILTIN_MODEL_DEFAULT_CALL_OPTIONS: Readonly<Record<string, ModelCallOptions>> = {
  // 经 tb41-software-5 三题 A/B 实测，Kimi K3.2 Flash 关闭跨步思维链回传可在保持 KV Cache 命中的前提下显著降低上下文膨胀与耗时并提升通过率
  'moonshotai/kimi-k3.2-flash': { preserveReasoning: false },
  'kimi-code-plan-cn/k3.2-flash': { preserveReasoning: false },
  'kimi-code-plan-global/k3.2-flash': { preserveReasoning: false },
  'moonshotai/kimi-k3.2-flash-cn': { preserveReasoning: false },
  'moonshotai-cn/kimi-k3.2-flash': { preserveReasoning: false },
};

/** 解析特定模型的内置默认调用策略（按 canonical_model_id 与 `<provider>/<id>` 匹配）。 */
function resolveBuiltinModelCallDefaults(
  providerId: string,
  modelEntry: ModelsDevModelEntry
): ModelCallOptions | undefined {
  const byCanonical = modelEntry.canonical_model_id
    ? BUILTIN_MODEL_DEFAULT_CALL_OPTIONS[modelEntry.canonical_model_id]
    : undefined;
  const byFullId = BUILTIN_MODEL_DEFAULT_CALL_OPTIONS[`${providerId}/${modelEntry.id}`];
  if (!byCanonical && !byFullId) return undefined;
  return { ...byCanonical, ...byFullId };
}

const KNOWN_REASONING_EFFORTS = new Set<ReasoningEffort>([
  'none',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
]);

/**
 * 实时云端模型目录客户端（对接 `https://models.dev/api.json`）：
 * 采用「内存缓存 -> 本地磁盘缓存（带 TTL 与 ETag）-> 实时 HTTP 拉取 -> 内置精简兜底快照」四级容错链路，
 * 让云端商业模型的上下文窗口、输出上限、推理档位与价格自动保持最新且支持离线冷启动。
 */
export class ModelsDevCatalog {
  private readonly endpoint: string;
  private readonly cachePath?: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly fallbackData: ModelsDevCatalogData;

  private memoryCache: ModelsDevCacheEnvelope | null = null;
  private inflightFetch: Promise<ModelsDevCatalogData> | null = null;

  /** 初始化实时目录客户端与缓存策略。 */
  constructor(options: ModelsDevCatalogOptions = {}) {
    this.endpoint = options.endpoint ?? DEFAULT_MODELS_DEV_ENDPOINT;
    this.cachePath = options.cachePath;
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fallbackData = options.fallbackData ?? FALLBACK_MODELS_DEV_CATALOG;
  }

  /**
   * 异步加载全量云端目录：
   * 默认命中未过期的内存/磁盘缓存时零网络开销返回；传 `refresh: true` 时强制向远端校验刷新，失败时降级旧缓存或兜底快照。
   */
  async load(options: { refresh?: boolean } = {}): Promise<ModelsDevCatalogData> {
    const now = Date.now();
    const forceRefresh = options.refresh === true;

    if (!forceRefresh && this.memoryCache && now - this.memoryCache.fetchedAt < this.ttlMs) {
      return this.memoryCache.data;
    }

    if (!forceRefresh && !this.memoryCache && this.cachePath) {
      const disk = await this.readDiskCache();
      if (disk) {
        this.memoryCache = disk;
        if (now - disk.fetchedAt < this.ttlMs) {
          return disk.data;
        }
      }
    }

    if (!this.inflightFetch) {
      this.inflightFetch = this.fetchRemoteAndCache().finally(() => {
        this.inflightFetch = null;
      });
    }
    return this.inflightFetch;
  }

  /** 强制从远端拉取最新 `models.dev` 目录并更新本地缓存。 */
  async refresh(): Promise<ModelsDevCatalogData> {
    return this.load({ refresh: true });
  }

  /** 按供应商 ID 异步获取目录条目。 */
  async getProviderEntry(
    providerId: string,
    options?: { refresh?: boolean }
  ): Promise<ModelsDevProviderEntry | undefined> {
    const data = await this.load(options);
    return data[providerId];
  }

  /** 同步读取当前可用快照（内存缓存 -> 磁盘缓存 -> 内置兜底），用于无阻塞默认启动与同步回退。 */
  getSnapshotSync(): ModelsDevCatalogData {
    if (this.memoryCache) return this.memoryCache.data;

    if (this.cachePath && existsSync(this.cachePath)) {
      try {
        const parsed = parseCacheEnvelope(readFileSync(this.cachePath, 'utf8'));
        if (parsed) {
          this.memoryCache = parsed;
          return parsed.data;
        }
      } catch {
        // 磁盘缓存损坏时静默回退内置快照，等待下一次异步刷新自动自愈
      }
    }

    return this.fallbackData;
  }

  /** 同步按供应商 ID 读取当前可用目录条目。 */
  getProviderEntrySync(providerId: string): ModelsDevProviderEntry | undefined {
    return this.getSnapshotSync()[providerId];
  }

  /** 执行带超时与 ETag 校验的远端拉取，成功则落盘，失败时优雅降级旧缓存或内置兜底。 */
  private async fetchRemoteAndCache(): Promise<ModelsDevCatalogData> {
    const cached = this.memoryCache ?? (this.cachePath ? await this.readDiskCache() : null);
    if (cached) this.memoryCache = cached;

    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cached?.etag) headers['If-None-Match'] = cached.etag;

      const response = await this.fetchImpl(this.endpoint, {
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (response.status === 304 && cached) {
        const refreshed: ModelsDevCacheEnvelope = {
          fetchedAt: Date.now(),
          etag: cached.etag,
          data: cached.data,
        };
        this.memoryCache = refreshed;
        await this.writeDiskCache(refreshed);
        return refreshed.data;
      }

      if (!response.ok) {
        throw new Error(`models.dev catalog HTTP ${response.status}`);
      }

      const raw: unknown = await response.json();
      if (!isCatalogDataRecord(raw)) {
        throw new Error('models.dev catalog returned unexpected payload shape');
      }

      const envelope: ModelsDevCacheEnvelope = {
        fetchedAt: Date.now(),
        ...(response.headers.get('etag') ? { etag: response.headers.get('etag')! } : {}),
        data: raw,
      };
      this.memoryCache = envelope;
      await this.writeDiskCache(envelope);
      return envelope.data;
    } catch {
      return cached?.data ?? this.fallbackData;
    }
  }

  /** 异步读取并校验磁盘缓存信封。 */
  private async readDiskCache(): Promise<ModelsDevCacheEnvelope | null> {
    if (!this.cachePath) return null;
    try {
      const text = await readFile(this.cachePath, 'utf8');
      return parseCacheEnvelope(text);
    } catch {
      return null;
    }
  }

  /** 原子写入磁盘缓存（临时文件 + rename），避免并发进程写坏 JSON。 */
  private async writeDiskCache(envelope: ModelsDevCacheEnvelope): Promise<void> {
    if (!this.cachePath) return;
    try {
      await mkdir(path.dirname(this.cachePath), { recursive: true });
      const tmpPath = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, JSON.stringify(envelope), 'utf8');
      await rename(tmpPath, this.cachePath);
    } catch {
      // 缓存写盘失败不影响主推理链路
    }
  }
}

/** 将 `models.dev` 适配器包名映射为内部标准协议分类。 */
export function resolveProtocolFromNpm(npm?: string): ProviderProtocol {
  switch (npm) {
    case '@ai-sdk/openai':
      return 'openai';
    case '@ai-sdk/anthropic':
      return 'anthropic';
    case '@ai-sdk/google':
      return 'google';
    default:
      return 'openai-compatible';
  }
}

/** 将 `models.dev` 原始模型条目与用户覆盖项归一化为 `BaseModelInit` 标准元信息。 */
export function convertCatalogEntryToModelInit(
  providerEntry: ModelsDevProviderEntry,
  modelEntry: ModelsDevModelEntry,
  options: {
    defaultCallOptions?: ModelCallOptions;
    override?: ModelMetadataOverride;
  } = {}
): BaseModelInit {
  const override = options.override;
  const protocol = resolveProtocolFromNpm(providerEntry.npm);
  const reasoningEfforts = extractReasoningEfforts(modelEntry, override);
  const interleavedField =
    typeof modelEntry.interleaved === 'object' && modelEntry.interleaved?.field
      ? modelEntry.interleaved.field
      : undefined;

  const capabilities: ModelCapabilities = {
    reasoning: override?.reasoning ?? Boolean(modelEntry.reasoning),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    toolCall: override?.toolCall ?? modelEntry.tool_call !== false,
    structuredOutput: Boolean(modelEntry.structured_output),
    promptCache:
      modelEntry.cost?.cache_read !== undefined ||
      protocol === 'anthropic' ||
      protocol === 'openai' ||
      interleavedField !== undefined,
    inputModalities: modelEntry.modalities?.input ?? ['text'],
    outputModalities: modelEntry.modalities?.output ?? ['text'],
    ...(interleavedField ? { interleavedReasoningField: interleavedField } : {}),
  };

  const contextWindow =
    override?.contextWindow ??
    positiveIntOrUndefined(modelEntry.limit?.context) ??
    DEFAULT_CLOUD_CONTEXT_WINDOW;
  const maxOutputTokens =
    override?.maxOutputTokens ?? positiveIntOrUndefined(modelEntry.limit?.output);

  const cost = normalizeCost(modelEntry.cost);
  const builtinDefaults = resolveBuiltinModelCallDefaults(providerEntry.id, modelEntry);
  const mergedDefaultCallOptions: ModelCallOptions = {
    ...builtinDefaults,
    ...options.defaultCallOptions,
    ...override?.defaultCallOptions,
  };

  return {
    id: modelEntry.id,
    providerId: providerEntry.id,
    name: override?.name ?? modelEntry.name ?? modelEntry.id,
    deployment: 'cloud',
    protocol,
    ...(modelEntry.description ? { description: modelEntry.description } : {}),
    ...(modelEntry.family ? { family: modelEntry.family } : {}),
    ...(modelEntry.status ? { status: modelEntry.status } : {}),
    limits: {
      contextWindow,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    },
    capabilities,
    ...(cost ? { cost } : {}),
    defaultCallOptions: mergedDefaultCallOptions,
  };
}

/** 提取并过滤模型声明支持的推理强度枚举列表。 */
function extractReasoningEfforts(
  modelEntry: ModelsDevModelEntry,
  override?: ModelMetadataOverride
): ReasoningEffort[] | undefined {
  if (override?.reasoningEfforts && override.reasoningEfforts.length > 0) {
    return [...override.reasoningEfforts];
  }
  const effortOption = modelEntry.reasoning_options?.find(
    (opt) => opt.type === 'effort' && Array.isArray(opt.values) && opt.values.length > 0
  );
  if (!effortOption?.values) return undefined;
  const valid = effortOption.values.filter((v): v is ReasoningEffort =>
    KNOWN_REASONING_EFFORTS.has(v as ReasoningEffort)
  );
  return valid.length > 0 ? valid : undefined;
}

/** 归一化 `models.dev` 计费字段到 `ModelCost`。 */
function normalizeCost(raw?: ModelsDevModelEntry['cost']): ModelCost | undefined {
  if (!raw) return undefined;
  const cost: ModelCost = {};
  if (typeof raw.input === 'number') cost.input = raw.input;
  if (typeof raw.output === 'number') cost.output = raw.output;
  if (typeof raw.cache_read === 'number') cost.cacheRead = raw.cache_read;
  if (typeof raw.cache_write === 'number') cost.cacheWrite = raw.cache_write;
  return Object.keys(cost).length > 0 ? cost : undefined;
}

/** 解析磁盘缓存 JSON 文本并校验基本字段完整性。 */
function parseCacheEnvelope(text: string): ModelsDevCacheEnvelope | null {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.fetchedAt !== 'number' || !isCatalogDataRecord(record.data)) {
    return null;
  }
  return {
    fetchedAt: record.fetchedAt,
    ...(typeof record.etag === 'string' ? { etag: record.etag } : {}),
    data: record.data,
  };
}

/** 校验对象是否为非空的 `models.dev` 顶层供应商字典。 */
function isCatalogDataRecord(value: unknown): value is ModelsDevCatalogData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).length > 0;
}

/** 提取合法正整数，否则返回 undefined。 */
function positiveIntOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
