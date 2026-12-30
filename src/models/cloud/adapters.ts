import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import type {
  ModelCallOptions,
  ModelProviderOptions,
  ReasoningEffort,
} from '../../core/contract/index.ts';
import {
  applyParallelToolCallsToBody,
  clampThinkingBudget,
  stripAssistantReasoningFromBody,
} from '../base.ts';
import type { CloudAdapterContext } from '../type/config.ts';

/** 按思考强度估算 Anthropic / Google 等预算制接口的默认思考 Token 预算。 */
const EFFORT_TO_BUDGET_TOKENS: Record<Exclude<ReasoningEffort, 'none'>, number> = {
  low: 4_096,
  medium: 10_240,
  high: 20_480,
  max: 32_768,
  xhigh: 32_768,
};

/**
 * 将请求的目标思考强度归一化到模型原生支持的档位集合，避免跨厂商切换模型时因枚举不兼容报错。
 * 例如 Kimi K3.2 Flash 仅支持 `low / high / max`，则 `medium -> high`、`xhigh -> max`，且常驻思考模型跳过 `none`。
 */
export function normalizeReasoningEffort(
  requested: ReasoningEffort | undefined,
  supported?: readonly ReasoningEffort[]
): ReasoningEffort | undefined {
  if (!requested) return undefined;
  if (!supported || supported.length === 0) return requested;
  if (supported.includes(requested)) return requested;

  if (requested === 'none') return undefined;
  if (requested === 'xhigh') {
    return supported.includes('max') ? 'max' : supported.includes('high') ? 'high' : supported.at(-1);
  }
  if (requested === 'max') {
    return supported.includes('xhigh') ? 'xhigh' : supported.includes('high') ? 'high' : supported.at(-1);
  }
  if (requested === 'medium') {
    return supported.includes('high') ? 'high' : supported.includes('low') ? 'low' : supported[0];
  }
  return supported.includes('high') ? 'high' : supported[0];
}

/**
 * 根据供应商协议与 `models.dev` 适配器声明创建对应 Vercel AI SDK `LanguageModel` 实例：
 * 原生路由 `@ai-sdk/openai`、`@ai-sdk/anthropic`、`@ai-sdk/google`，其余 280+ 厂商统一走 `@ai-sdk/openai-compatible`。
 */
export function createCloudLanguageModel(
  modelId: string,
  ctx: CloudAdapterContext,
  callOptions: ModelCallOptions
): LanguageModel {
  if (ctx.protocol === 'openai') {
    const openai = createOpenAI({
      ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
      ...(ctx.baseURL ? { baseURL: ctx.baseURL } : {}),
      ...(ctx.headers ? { headers: ctx.headers } : {}),
    });
    return openai(modelId);
  }

  if (ctx.protocol === 'anthropic') {
    const anthropic = createAnthropic({
      ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
      ...(ctx.baseURL ? { baseURL: ctx.baseURL } : {}),
      ...(ctx.headers ? { headers: ctx.headers } : {}),
    });
    return anthropic(modelId);
  }

  if (ctx.protocol === 'google') {
    const google = createGoogleGenerativeAI({
      ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
      ...(ctx.baseURL ? { baseURL: ctx.baseURL } : {}),
      ...(ctx.headers ? { headers: ctx.headers } : {}),
    });
    return google(modelId);
  }

  if (!ctx.baseURL) {
    throw new Error(
      `Cloud provider "${ctx.providerId}" requires a baseURL (npm=${ctx.npm ?? 'openai-compatible'}). Configure baseURL in ~/.myhelper/models.json or environment.`
    );
  }

  const effectiveEffort = ctx.supportsReasoning
    ? normalizeReasoningEffort(callOptions.reasoningEffort, ctx.supportedReasoningEfforts)
    : undefined;
  const configuredBudget = ctx.supportsReasoning ? callOptions.thinkingBudget : undefined;

  const client = createOpenAICompatible({
    name: ctx.providerId,
    baseURL: ctx.baseURL,
    ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
    ...(ctx.headers ? { headers: ctx.headers } : {}),
    includeUsage: true,
    /** 为 OpenAI 兼容商业端点（如 Kimi Code / Moonshot / DeepSeek）注入归一化思考强度、可选思考预算与思考回传开关。 */
    transformRequestBody: (args) => {
      const baseBody =
        callOptions.preserveReasoning === false
          ? stripAssistantReasoningFromBody(args as Record<string, unknown>)
          : { ...(args as Record<string, unknown>) };
      const next: Record<string, unknown> = baseBody;
      if (effectiveEffort !== undefined && next.reasoning_effort === undefined) {
        next.reasoning_effort = effectiveEffort;
      }

      const rawBudget =
        typeof next.thinking_budget === 'number' ? next.thinking_budget : configuredBudget;
      if (rawBudget !== undefined) {
        const rawMaxTokens =
          typeof next.max_tokens === 'number'
            ? next.max_tokens
            : typeof next.max_completion_tokens === 'number'
              ? next.max_completion_tokens
              : undefined;
        next.thinking_budget = clampThinkingBudget(rawBudget, rawMaxTokens);
      }

      return applyParallelToolCallsToBody(next, callOptions.parallelToolCalls);
    },
  });

  return client.chatModel(modelId);
}

/**
 * 为原生云端协议（OpenAI / Anthropic / Google）构造传给 `streamText` / `generateText` 的 `providerOptions`。
 * OpenAI 兼容协议已在 `transformRequestBody` 中注入思考参数与 `parallel_tool_calls`，无需额外 `providerOptions`。
 */
export function buildCloudProviderOptions(
  ctx: CloudAdapterContext,
  callOptions: ModelCallOptions
): ModelProviderOptions | undefined {
  const disableParallelTools = callOptions.parallelToolCalls === false;
  const effort = ctx.supportsReasoning
    ? normalizeReasoningEffort(callOptions.reasoningEffort, ctx.supportedReasoningEfforts)
    : undefined;
  const budget = ctx.supportsReasoning ? callOptions.thinkingBudget : undefined;

  if (ctx.protocol === 'openai') {
    const openaiOpts: Record<string, unknown> = {};
    if (effort && effort !== 'none') {
      openaiOpts.reasoningEffort = effort === 'max' || effort === 'xhigh' ? 'high' : effort;
    }
    if (disableParallelTools) {
      openaiOpts.parallelToolCalls = false;
    }
    return Object.keys(openaiOpts).length > 0
      ? ({ openai: openaiOpts } as ModelProviderOptions)
      : undefined;
  }

  if (ctx.protocol === 'anthropic') {
    const anthropicOpts: Record<string, unknown> = {};
    if (effort === 'none') {
      anthropicOpts.thinking = { type: 'disabled' };
    } else {
      const budgetTokens = budget ?? (effort ? EFFORT_TO_BUDGET_TOKENS[effort] : undefined);
      if (budgetTokens) {
        anthropicOpts.thinking = { type: 'enabled', budgetTokens };
      }
    }
    if (disableParallelTools) {
      anthropicOpts.disableParallelToolUse = true;
    }
    return Object.keys(anthropicOpts).length > 0
      ? ({ anthropic: anthropicOpts } as ModelProviderOptions)
      : undefined;
  }

  if (ctx.protocol === 'google') {
    if (!effort && budget === undefined) return undefined;
    if (effort === 'none') {
      return {
        google: { thinkingConfig: { thinkingBudget: 0 } },
      } as ModelProviderOptions;
    }
    const thinkingBudget = budget ?? (effort ? EFFORT_TO_BUDGET_TOKENS[effort] : undefined);
    if (!thinkingBudget) return undefined;
    return {
      google: { thinkingConfig: { thinkingBudget, includeThoughts: true } },
    } as ModelProviderOptions;
  }

  return undefined;
}
