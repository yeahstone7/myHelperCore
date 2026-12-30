import { fileURLToPath } from 'node:url';
import type { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import dotenv from 'dotenv';
import type {
  ModelCallOptions,
  ModelContract,
  ReasoningEffort,
} from '../core/contract/index.ts';
import {
  getDefaultModelsCachePath,
  getDefaultModelsConfigPath,
} from '../core/shared/paths.ts';
import { clampThinkingBudget, cleanCallOptions } from './base.ts';
import { ModelsDevCatalog } from './cloud/catalog.ts';
import { loadModelsUserConfigSync } from './config.ts';
import { OllamaProvider } from './local/ollama.ts';
import { OmlxProvider } from './local/omlx.ts';
import { OpenAICompatibleLocalProvider } from './local/openai-compat.ts';
import { ModelRegistry, parseModelRef } from './registry.ts';

// 优先读取环境变量与当前工作区 .env，未设置时兜底读取 myHelperCore 仓库根目录的 .env（方便跨项目拉起）
const REPO_ENV_PATH = fileURLToPath(new URL('../../.env', import.meta.url));
dotenv.config({ quiet: true });
dotenv.config({ path: REPO_ENV_PATH, quiet: true });

/** 默认云端供应商 ID（Kimi Code 中国端点）。 */
export const DEFAULT_PROVIDER_ID = 'kimi-code-plan-cn';
/** 默认云端模型 ID（Kimi K3.2 Flash）。 */
export const DEFAULT_MODEL_ID = 'k3.2-flash';
/** 默认全局模型引用（`<provider>/<model>`）。 */
export const DEFAULT_MODEL_REF = `${DEFAULT_PROVIDER_ID}/${DEFAULT_MODEL_ID}`;
/** 默认思考强度档位。 */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high';
/** 默认自动上下文压缩预留空间（Token 数）。 */
export const DEFAULT_COMPACT_RESERVE_TOKENS = parsePositiveInt(
  process.env.MYHELPER_COMPACT_RESERVE_TOKENS ?? process.env.OMLX_COMPACT_RESERVE_TOKENS,
  16_384
);

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  'none',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
]);

/** 可调用底层 `doStream` / `doGenerate` 的具体 LanguageModel 类型（保留与现有单测的完全兼容）。 */
type ConcreteChatModel = ReturnType<ReturnType<typeof createOpenAICompatible>['chatModel']>;

/**
 * 构建默认全局 `ModelRegistry`：
 * - 云端侧接入 `models.dev` 实时目录（带 `~/.myhelper/cache/models-dev.json` 缓存与离线兜底）；
 * - 本地侧自动注册 `omlx`（读取 `OMLX_*` 环境变量）、`ollama`（读取 `OLLAMA_BASE_URL`）及可选通用 `local-openai`；
 * - 合并 `~/.myhelper/models.json` 中的自定义本地节点、云端端点覆盖与别名配置。
 */
export function createDefaultModelRegistry(env: NodeJS.ProcessEnv = process.env): ModelRegistry {
  const userConfig = loadModelsUserConfigSync(getDefaultModelsConfigPath());
  const catalog = new ModelsDevCatalog({
    cachePath: getDefaultModelsCachePath(),
    ...(userConfig.catalogUrl ? { endpoint: userConfig.catalogUrl } : {}),
    ...(userConfig.catalogTtlMs ? { ttlMs: userConfig.catalogTtlMs } : {}),
  });

  const registry = new ModelRegistry({
    defaultProviderId: DEFAULT_PROVIDER_ID,
    catalog,
    env,
    userConfig,
  });

  // 1. 注册内置 oMLX 本地供应商（若未在 models.json 中手动覆写 id=omlx，则从 OMLX_* 环境变量装配）
  if (!registry.getProvider('omlx')) {
    const omlxModel = env.OMLX_MODEL?.trim();
    const omlxContextWindow = parsePositiveInt(env.OMLX_CONTEXT_WINDOW, 131_072);
    const omlxMaxOutput = parseOptionalPositiveInt(env.OMLX_MAX_OUTPUT_TOKENS);
    const omlxEffort = parseReasoningEffort(env.OMLX_REASONING_EFFORT) ?? 'xhigh';
    const omlxBudget = parseOptionalPositiveInt(env.OMLX_THINKING_BUDGET);

    registry.registerProvider(
      new OmlxProvider({
        baseURL: env.OMLX_BASE_URL?.trim() || undefined,
        env,
        defaultContextWindow: omlxContextWindow,
        defaultMaxOutputTokens: omlxMaxOutput,
        defaultReasoningEffort: omlxEffort,
        defaultThinkingBudget: omlxBudget,
        ...(omlxModel ? { staticModels: [omlxModel] } : {}),
      })
    );
  }

  // 2. 注册内置 Ollama 本地供应商（默认连接本机 11434 端口，自动通过 /api/tags + /api/show 发现模型）
  if (!registry.getProvider('ollama')) {
    registry.registerProvider(
      new OllamaProvider({
        baseURL: env.OLLAMA_BASE_URL?.trim() || undefined,
        env,
      })
    );
  }

  // 3. 当用户配置 LOCAL_LLM_BASE_URL 时注册通用本地 OpenAI 兼容节点（vLLM / LM Studio / llama.cpp）
  if (env.LOCAL_LLM_BASE_URL?.trim() && !registry.getProvider('local-openai')) {
    registry.registerProvider(
      new OpenAICompatibleLocalProvider({
        id: 'local-openai',
        name: 'Local OpenAI-Compatible',
        baseURL: env.LOCAL_LLM_BASE_URL.trim(),
        apiKeyEnv: 'LOCAL_LLM_API_KEY',
        env,
        defaultContextWindow: parsePositiveInt(env.LOCAL_LLM_CONTEXT_WINDOW, 131_072),
      })
    );
  }

  return registry;
}

/** 解析并校验合法的思考强度档位字符串，非法或空值返回 undefined。 */
export function parseReasoningEffort(raw: string | undefined): ReasoningEffort | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  return VALID_REASONING_EFFORTS.has(normalized as ReasoningEffort)
    ? (normalized as ReasoningEffort)
    : undefined;
}

/** 构造全局默认模型引用与默认调用参数（优先级：环境变量 > `~/.myhelper/models.json` > 内置 Kimi K3.2 Flash high）。 */
function resolveDefaultSelection(env: NodeJS.ProcessEnv = process.env): {
  ref: string;
  callOptions: ModelCallOptions;
} {
  const userConfig = loadModelsUserConfigSync(getDefaultModelsConfigPath());
  const ref = env.MYHELPER_MODEL?.trim() || userConfig.defaultModel || DEFAULT_MODEL_REF;
  const reasoningEffort =
    parseReasoningEffort(env.MYHELPER_REASONING_EFFORT) ??
    userConfig.defaultReasoningEffort ??
    DEFAULT_REASONING_EFFORT;
  const thinkingBudget = parseOptionalPositiveInt(env.MYHELPER_THINKING_BUDGET);
  const maxOutputTokens = parseOptionalPositiveInt(env.MYHELPER_MAX_OUTPUT_TOKENS);
  const preserveReasoning = parseOptionalBoolean(env.MYHELPER_PRESERVE_REASONING);

  return {
    ref,
    callOptions: cleanCallOptions({
      reasoningEffort,
      parallelToolCalls: false,
      ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(preserveReasoning !== undefined ? { preserveReasoning } : {}),
    }),
  };
}

/** 全局共享的默认模型注册表实例。 */
export const defaultModelRegistry = createDefaultModelRegistry();

const defaultSelection = resolveDefaultSelection();

/**
 * 全局默认标准模型实例（默认为 Kimi Code `kimi-code-plan-cn/k3.2-flash`，思考强度 `high`）：
 * 可通过 `MYHELPER_MODEL` / `MYHELPER_REASONING_EFFORT` 或 `~/.myhelper/models.json` 覆盖。
 */
export const defaultModel = defaultModelRegistry.resolveModelSync(
  defaultSelection.ref,
  defaultSelection.callOptions
);

/** 全局默认底层 AI SDK `LanguageModel` 单例（供默认会话与现有单测拦截复用）。 */
export const defaultLanguageModel = defaultModel.getLanguageModel() as ConcreteChatModel;

/**
 * 兼容旧入口的默认底层模型别名（现指向 `defaultLanguageModel`，即默认 Kimi K3.2 Flash）。
 * 新代码推荐直接通过 `defaultModel`、`defaultModelRegistry` 或 `AgentSessionOptions.model` 注入模型。
 */
export const localModel = defaultLanguageModel;

/**
 * 统一解析会话所需的标准模型实例：
 * - 未传 `modelInput` 且无覆盖项时直接复用 `defaultModel` 单例；
 * - 传入 `ModelContract` 时按需叠加调用参数覆盖；
 * - 传入 `<provider>/<model>` 字符串时通过全局注册表实时解析（自动利用云端目录与本地探测）。
 */
export async function resolveSessionModel(
  modelInput?: ModelContract | string,
  overrides?: ModelCallOptions
): Promise<ModelContract> {
  const cleanOverrides = cleanCallOptions(overrides);
  const hasOverrides = Object.keys(cleanOverrides).length > 0;

  if (!modelInput) {
    return hasOverrides && !overridesMatchDefaults(defaultModel.defaultCallOptions, cleanOverrides)
      ? defaultModel.withOptions(cleanOverrides)
      : defaultModel;
  }

  if (typeof modelInput !== 'string') {
    return hasOverrides && !overridesMatchDefaults(modelInput.defaultCallOptions, cleanOverrides)
      ? modelInput.withOptions(cleanOverrides)
      : modelInput;
  }

  // 若引用指向与 defaultModel 相同的规范模型 ID，直接复用 defaultModel 保持缓存与测试拦截一致
  const parsed = parseModelRef(modelInput, DEFAULT_PROVIDER_ID);
  const canonicalFullId = `${defaultModelRegistry.resolveProviderId(parsed.providerId)}/${parsed.modelId}`;
  if (canonicalFullId === defaultModel.fullId) {
    return hasOverrides && !overridesMatchDefaults(defaultModel.defaultCallOptions, cleanOverrides)
      ? defaultModel.withOptions(cleanOverrides)
      : defaultModel;
  }

  const mergedOverrides = cleanCallOptions({
    ...defaultSelection.callOptions,
    ...cleanOverrides,
  });
  return defaultModelRegistry.resolveModel(modelInput, mergedOverrides);
}

/** 判断调用方传入的覆盖项是否与模型当前默认调用选项完全一致（避免无意义克隆破坏底层模型实例复用）。 */
function overridesMatchDefaults(
  defaults: ModelCallOptions,
  overrides: ModelCallOptions
): boolean {
  for (const [key, value] of Object.entries(overrides)) {
    if (defaults[key as keyof ModelCallOptions] !== value) {
      return false;
    }
  }
  return true;
}

/** 解析环境变量中的正整数配置，缺失或非法时回退默认值。 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** 解析可选的正整数环境变量，未配置或非法时返回 undefined。 */
function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** 解析可选布尔环境变量（支持 true/false/1/0/yes/no/on/off），未配置或非法时返回 undefined。 */
function parseOptionalBoolean(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  return undefined;
}

/** 校验历史记录的模型引用是否对应已注册供应商，旧格式或未知供应商返回 undefined 以便安全回退默认模型。 */
export function resolveRegisteredModelRef(rawModelRef: string | undefined): string | undefined {
  const trimmed = rawModelRef?.trim();
  if (!trimmed || !trimmed.includes('/')) return undefined;
  const providerId = trimmed.slice(0, trimmed.indexOf('/')).trim();
  if (!providerId || !defaultModelRegistry.getProvider(providerId)) {
    return undefined;
  }
  return trimmed;
}

export { clampThinkingBudget };
