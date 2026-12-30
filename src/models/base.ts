import type { LanguageModel } from 'ai';
import type {
  ModelCallOptions,
  ModelCapabilities,
  ModelContract,
  ModelCost,
  ModelDeployment,
  ModelDescriptor,
  ModelExecutionConfig,
  ModelLimits,
  ModelProviderOptions,
  ProviderProtocol,
} from '../core/contract/index.ts';
import type { BaseModelInit, BaseProviderInit } from './type/config.ts';
import type {
  ListProviderModelsOptions,
  ModelProviderContract,
  ProviderHealth,
} from './type/provider.ts';

/**
 * 标准模型抽象基类：
 * 统一承载模型元数据、能力上限与默认调用选项，并把底层 `LanguageModel` 实例化与厂商扩展选项翻译留给云端/本地子类实现。
 */
export abstract class BaseModel implements ModelContract {
  readonly id: string;
  readonly providerId: string;
  readonly fullId: string;
  readonly name: string;
  readonly deployment: ModelDeployment;
  readonly protocol: ProviderProtocol;
  readonly description?: string;
  readonly family?: string;
  readonly status?: string;
  readonly limits: ModelLimits;
  readonly capabilities: ModelCapabilities;
  readonly cost?: ModelCost;
  readonly defaultCallOptions: ModelCallOptions;

  /** 无覆盖参数时复用的底层 LanguageModel 单例缓存，减少重复构建并支持测试精准拦截。 */
  private cachedDefaultLanguageModel: LanguageModel | null = null;

  /** 用标准化描述符初始化模型基类字段。 */
  protected constructor(init: BaseModelInit) {
    this.id = init.id;
    this.providerId = init.providerId;
    this.fullId = `${init.providerId}/${init.id}`;
    this.name = init.name;
    this.deployment = init.deployment;
    this.protocol = init.protocol;
    this.description = init.description;
    this.family = init.family;
    this.status = init.status;
    this.limits = { ...init.limits };
    this.capabilities = {
      ...init.capabilities,
      inputModalities: [...init.capabilities.inputModalities],
      outputModalities: [...init.capabilities.outputModalities],
      ...(init.capabilities.reasoningEfforts
        ? { reasoningEfforts: [...init.capabilities.reasoningEfforts] }
        : {}),
    };
    this.cost = init.cost ? { ...init.cost } : undefined;
    this.defaultCallOptions = cleanCallOptions(init.defaultCallOptions);
  }

  /** 导出纯数据描述符快照（供事件、状态栏与诊断信息安全序列化）。 */
  toDescriptor(): ModelDescriptor {
    return {
      id: this.id,
      providerId: this.providerId,
      fullId: this.fullId,
      name: this.name,
      deployment: this.deployment,
      protocol: this.protocol,
      ...(this.description ? { description: this.description } : {}),
      ...(this.family ? { family: this.family } : {}),
      ...(this.status ? { status: this.status } : {}),
      limits: { ...this.limits },
      capabilities: {
        ...this.capabilities,
        inputModalities: [...this.capabilities.inputModalities],
        outputModalities: [...this.capabilities.outputModalities],
        ...(this.capabilities.reasoningEfforts
          ? { reasoningEfforts: [...this.capabilities.reasoningEfforts] }
          : {}),
      },
      ...(this.cost ? { cost: { ...this.cost } } : {}),
      defaultCallOptions: { ...this.defaultCallOptions },
    };
  }

  /** 返回应用了指定调用参数覆盖的新模型视图，不修改当前实例状态。 */
  withOptions(overrides: ModelCallOptions): BaseModel {
    const merged = this.mergeCallOptions(overrides);
    return this.cloneWithOptions(merged);
  }

  /** 获取绑定到合并后调用参数的 Vercel AI SDK `LanguageModel` 实例。 */
  getLanguageModel(overrides?: ModelCallOptions): LanguageModel {
    if (!hasDefinedOverride(overrides)) {
      if (!this.cachedDefaultLanguageModel) {
        this.cachedDefaultLanguageModel = this.createLanguageModel(this.defaultCallOptions);
      }
      return this.cachedDefaultLanguageModel;
    }
    return this.createLanguageModel(this.mergeCallOptions(overrides));
  }

  /** 构造透传给 `streamText` / `generateText` 的原生协议 `providerOptions`。 */
  getProviderOptions(overrides?: ModelCallOptions): ModelProviderOptions | undefined {
    return this.buildProviderOptions(this.mergeCallOptions(overrides));
  }

  /** 解析应透传给推理请求的单步输出上限，若超出模型声明上限则自动钳制。 */
  getMaxOutputTokens(overrides?: ModelCallOptions): number | undefined {
    const merged = this.mergeCallOptions(overrides);
    const requested = merged.maxOutputTokens;
    if (requested === undefined || !Number.isInteger(requested) || requested <= 0) {
      return undefined;
    }
    const ceiling = this.limits.maxOutputTokens;
    if (ceiling !== undefined && Number.isInteger(ceiling) && ceiling > 0) {
      return Math.min(requested, ceiling);
    }
    return requested;
  }

  /** 一次性生成供生产层与会话层消费的完整执行配置。 */
  toExecutionConfig(overrides?: ModelCallOptions): ModelExecutionConfig {
    const merged = this.mergeCallOptions(overrides);
    const maxOutputTokens = this.getMaxOutputTokens(overrides);
    const providerOptions = this.getProviderOptions(overrides);
    return {
      languageModel: this.getLanguageModel(overrides),
      modelName: this.fullId,
      contextWindow: this.limits.contextWindow,
      preserveReasoning: merged.preserveReasoning !== false,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(providerOptions !== undefined ? { providerOptions } : {}),
    };
  }

  /** 合并默认调用选项与单次覆盖选项。 */
  protected mergeCallOptions(overrides?: ModelCallOptions): ModelCallOptions {
    return cleanCallOptions({
      ...this.defaultCallOptions,
      ...cleanCallOptions(overrides),
    });
  }

  /** 由子类实现：按生效调用参数创建具体 AI SDK `LanguageModel`。 */
  protected abstract createLanguageModel(callOptions: ModelCallOptions): LanguageModel;

  /** 由子类实现：返回应用了新默认调用参数的同类型模型实例。 */
  protected abstract cloneWithOptions(nextDefaultCallOptions: ModelCallOptions): BaseModel;

  /** 可由子类重写：为原生协议 SDK 构造 `providerOptions`。 */
  protected buildProviderOptions(_callOptions: ModelCallOptions): ModelProviderOptions | undefined {
    return undefined;
  }
}

/**
 * 模型供应商抽象基类：
 * 定义云端商业供应商与本地部署推理节点的统一契约与公共辅助逻辑（凭据读取、URL 归一化等）。
 */
export abstract class BaseProvider implements ModelProviderContract {
  readonly id: string;
  readonly name: string;
  readonly deployment: ModelDeployment;
  readonly protocol: ProviderProtocol;
  readonly baseURL?: string;
  readonly envKeys: readonly string[];
  protected readonly defaultCallOptions: ModelCallOptions;

  /** 初始化供应商基类公共元信息。 */
  protected constructor(init: BaseProviderInit) {
    this.id = init.id;
    this.name = init.name;
    this.deployment = init.deployment;
    this.protocol = init.protocol;
    this.baseURL = init.baseURL ? normalizeBaseURL(init.baseURL) : undefined;
    this.envKeys = [...(init.envKeys ?? [])];
    this.defaultCallOptions = cleanCallOptions(init.defaultCallOptions);
  }

  /** 判断当前环境是否具备调用此供应商的基本条件（云端查 API Key，本地查服务地址）。 */
  abstract isConfigured(): boolean;

  /** 列出当前供应商提供的全部标准模型实例。 */
  abstract listModels(options?: ListProviderModelsOptions): Promise<BaseModel[]>;

  /** 解析指定模型 ID 并返回可执行的标准模型实例。 */
  abstract getModel(modelId: string, overrides?: ModelCallOptions): Promise<BaseModel>;

  /** 可由子类实现：主动探测远端或本地端点连通性与延迟。 */
  checkHealth?(): Promise<ProviderHealth>;

  /** 按显式密钥优先、环境变量列表次之的顺序解析可用 API Key。 */
  protected resolveApiKey(env: NodeJS.ProcessEnv, explicitApiKey?: string): string | undefined {
    const direct = explicitApiKey?.trim();
    if (direct) return direct;
    for (const keyName of this.envKeys) {
      const value = env[keyName]?.trim();
      if (value) return value;
    }
    return undefined;
  }
}

/** 去除 Base URL 尾部多余斜杠，保证路径拼接一致。 */
export function normalizeBaseURL(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

const MIN_ANSWER_ROOM_TOKENS = 4096;

/** 对齐 pi 的预算保护：当配置了 max_tokens 时确保思考预算为其留出足够的正文与工具调用空间。 */
export function clampThinkingBudget(budget: number, maxTokens?: number): number {
  if (maxTokens === undefined || !Number.isFinite(maxTokens) || maxTokens <= 1) {
    return budget;
  }
  if (budget < maxTokens) return budget;
  const answerRoom = Math.min(MIN_ANSWER_ROOM_TOKENS, Math.floor(maxTokens / 2));
  return Math.max(1, maxTokens - answerRoom);
}

/** 剔除 `undefined` 字段，生成干净的 `ModelCallOptions` 对象。 */
export function cleanCallOptions(options?: ModelCallOptions): ModelCallOptions {
  if (!options) return {};
  const result: ModelCallOptions = {};
  if (options.reasoningEffort !== undefined) result.reasoningEffort = options.reasoningEffort;
  if (options.thinkingBudget !== undefined) result.thinkingBudget = options.thinkingBudget;
  if (options.maxOutputTokens !== undefined) result.maxOutputTokens = options.maxOutputTokens;
  if (options.preserveReasoning !== undefined) result.preserveReasoning = options.preserveReasoning;
  if (options.parallelToolCalls !== undefined) result.parallelToolCalls = options.parallelToolCalls;
  return result;
}

/** 在包含工具声明的 OpenAI 兼容请求体中按需注入 `parallel_tool_calls: false`（无 `tools` 时绝不注入，避免严格服务端报错）。 */
export function applyParallelToolCallsToBody(
  args: Record<string, unknown>,
  parallelToolCalls: boolean | undefined
): Record<string, unknown> {
  if (
    parallelToolCalls !== false ||
    !Array.isArray(args.tools) ||
    args.tools.length === 0 ||
    args.parallel_tool_calls !== undefined
  ) {
    return args;
  }
  return { ...args, parallel_tool_calls: false };
}

/** 从 OpenAI 兼容请求体中剥离历史 assistant 消息的 `reasoning_content` / `reasoning` 字段（不修改入参原对象）。 */
export function stripAssistantReasoningFromBody(
  args: Record<string, unknown>
): Record<string, unknown> {
  if (!Array.isArray(args.messages)) return args;
  const messages = args.messages.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    const record = msg as Record<string, unknown>;
    if (record.role !== 'assistant') return msg;
    if (!('reasoning_content' in record) && !('reasoning' in record)) return msg;
    const copy = { ...record };
    delete copy.reasoning_content;
    delete copy.reasoning;
    return copy;
  });
  return { ...args, messages };
}

/** 判断调用方是否实际传入了至少一个非空覆盖字段。 */
function hasDefinedOverride(overrides?: ModelCallOptions): boolean {
  if (!overrides) return false;
  return (
    overrides.reasoningEffort !== undefined ||
    overrides.thinkingBudget !== undefined ||
    overrides.maxOutputTokens !== undefined ||
    overrides.preserveReasoning !== undefined ||
    overrides.parallelToolCalls !== undefined
  );
}
