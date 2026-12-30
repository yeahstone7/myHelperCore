import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { ModelsUserConfig } from './type/config.ts';

const reasoningEffortSchema = z.enum(['none', 'low', 'medium', 'high', 'max', 'xhigh']);

const callOptionsSchema = z
  .object({
    reasoningEffort: reasoningEffortSchema.optional(),
    thinkingBudget: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    preserveReasoning: z.boolean().optional(),
    parallelToolCalls: z.boolean().optional(),
  })
  .strict();

const modelMetadataOverrideSchema = z
  .object({
    name: z.string().min(1).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoning: z.boolean().optional(),
    reasoningEfforts: z.array(reasoningEffortSchema).optional(),
    toolCall: z.boolean().optional(),
    defaultCallOptions: callOptionsSchema.optional(),
  })
  .strict();

const cloudProviderOverrideSchema = z
  .object({
    baseURL: z.string().min(1).optional(),
    envKeys: z.array(z.string().min(1)).optional(),
    apiKey: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    defaultCallOptions: callOptionsSchema.optional(),
    models: z.record(z.string(), modelMetadataOverrideSchema).optional(),
  })
  .strict();

const localProviderConfigSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    kind: z.enum(['omlx', 'ollama', 'openai-compatible']),
    baseURL: z.string().min(1),
    apiKey: z.string().optional(),
    apiKeyEnv: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    defaultContextWindow: z.number().int().positive().optional(),
    defaultMaxOutputTokens: z.number().int().positive().optional(),
    defaultCallOptions: callOptionsSchema.optional(),
    staticModels: z.array(z.string().min(1)).optional(),
    models: z.record(z.string(), modelMetadataOverrideSchema).optional(),
  })
  .strict();

/** `~/.myhelper/models.json` 用户模型配置的严格 Zod 校验 Schema。 */
export const modelsUserConfigSchema = z
  .object({
    defaultModel: z.string().min(1).optional(),
    defaultReasoningEffort: reasoningEffortSchema.optional(),
    catalogUrl: z.string().url().optional(),
    catalogTtlMs: z.number().int().positive().optional(),
    cloudProviders: z.record(z.string(), cloudProviderOverrideSchema).optional(),
    localProviders: z.array(localProviderConfigSchema).optional(),
    aliases: z.record(z.string(), z.string().min(1)).optional(),
  })
  .strict();

/**
 * 同步加载并校验 `~/.myhelper/models.json` 用户模型配置：
 * 文件不存在时返回空配置 `{}`；文件存在但 JSON 或字段非法时抛出清晰错误提示。
 */
export function loadModelsUserConfigSync(configPath?: string): ModelsUserConfig {
  if (!configPath || !existsSync(configPath)) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in models config (${configPath}): ${message}`);
  }

  const result = modelsUserConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid models config (${configPath}): ${result.error.message}`);
  }
  return result.data;
}
