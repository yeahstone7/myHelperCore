import { z } from 'zod';
import type {
  AgentEvent,
  CoreAgentEvent,
  CustomAgentEvent,
  EventValidator,
} from '../contract/event.ts';

/** 事件发射来源标签校验 Schema。 */
export const eventSourceTagSchema = z.enum([
  'user',
  'producer',
  'consumer',
  'context',
  'feature',
  'system',
]);

/** Snippet 渲染槽位校验 Schema。 */
export const snippetSlotSchema = z.enum(['instruction', 'timeline']);

/** 上下文压缩触发原因校验 Schema。 */
export const compactionReasonSchema = z.enum(['threshold', 'manual', 'pair']);

/** 上下文压缩策略校验 Schema。 */
export const compactionStrategySchema = z.enum(['fork', 'standalone']);

/** `run_js` 上一轮状态评价枚举校验 Schema。 */
export const runJsReasonSchema = z.enum(['explore', 'fix', 'build']);

/** 所有领域事件共享的基础信封字段（供核心与外层扩展 Schema 复用）。 */
export const baseEnvelopeFields = {
  source: eventSourceTagSchema,
  timestamp: z.number().finite(),
  step: z.number().int().nonnegative().optional(),
};

/** 通用领域事件基础信封校验 Schema（外层扩展事件同样必须满足该信封约定）。 */
export const baseEventEnvelopeSchema = z.object({
  ...baseEnvelopeFields,
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

const modelMessageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant', 'tool']),
    content: z.unknown(),
  })
  .passthrough();

const toolResultPartSchema = z
  .object({
    type: z.literal('tool-result'),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    output: z.unknown(),
  })
  .passthrough();

const toolExecutionRecordSchema = z.object({
  resultPart: toolResultPartSchema,
  toolName: z.string().min(1),
  durationMs: z.number().nonnegative(),
  ok: z.boolean(),
  error: z.string().optional(),
  innerCalls: z.record(z.string(), z.number()).optional(),
  reason: runJsReasonSchema.optional(),
});

/** `user.message` 领域事件校验 Schema。 */
export const userMessageEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('user.message'),
  payload: z.object({
    messages: z.array(modelMessageSchema).min(1),
  }),
});

/** `model.step.completed` 领域事件校验 Schema。 */
export const modelStepCompletedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('model.step.completed'),
  step: z.number().int().nonnegative(),
  payload: z.object({
    responseMessages: z.array(modelMessageSchema),
    finishReason: z.string().min(1),
    text: z.string(),
    usage: z.object({}).passthrough(),
    toolCallNames: z.array(z.string()),
  }),
});

/** `tool.completed` 领域事件校验 Schema。 */
export const toolCompletedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('tool.completed'),
  step: z.number().int().nonnegative(),
  payload: z.object({
    record: toolExecutionRecordSchema,
  }),
});

/** `snippet.upserted` 领域事件校验 Schema（timeline 块必填 XML tag；instruction 槽位允许省略 tag 以写入裸指令）。 */
export const snippetUpsertedEventSchema = z
  .object({
    ...baseEnvelopeFields,
    type: z.literal('snippet.upserted'),
    payload: z.object({
      id: z.string().min(1),
      slot: snippetSlotSchema.optional(),
      tag: z.string().regex(/^[a-zA-Z][\w-]*$/).optional(),
      attrs: z.record(z.string(), z.string()).optional(),
      content: z.string(),
    }),
  })
  .superRefine((event, ctx) => {
    const slot = event.payload.slot ?? 'timeline';
    if (slot !== 'instruction' && !event.payload.tag) {
      ctx.addIssue({
        code: 'custom',
        path: ['payload', 'tag'],
        message: 'Invalid snippet.upserted: tag is required when slot is timeline',
      });
    }
    if (event.payload.tag !== undefined && event.payload.content.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['payload', 'content'],
        message: 'Invalid snippet.upserted: content must be non-empty when tag is set',
      });
    }
  });

/** `snippet.removed` 领域事件校验 Schema。 */
export const snippetRemovedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('snippet.removed'),
  payload: z.object({
    id: z.string().min(1),
  }),
});

/** `context.compacted` 领域事件校验 Schema。 */
export const contextCompactedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('context.compacted'),
  payload: z.object({
    summaryId: z.string().min(1),
    summary: z.string().min(1),
    // 回放旧日志时仍需识别已落盘的探索摘要。
    reason: compactionReasonSchema.or(z.literal('explore')),
    strategy: compactionStrategySchema,
    removedSnippetIds: z.array(z.string().min(1)),
    beforeInputTokens: z.number().nonnegative(),
    usage: z.object({}).passthrough().optional(),
    focus: z.string().optional(),
    tipsId: z.string().min(1).optional(),
    tips: z.string().min(1).optional(),
  }),
});

/** `run.completed` 领域事件校验 Schema。 */
export const runCompletedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('run.completed'),
  payload: z.object({
    runIndex: z.number().int().nonnegative(),
    finishReason: z.string().min(1),
    totalTokens: z.number().nonnegative(),
    stepCount: z.number().int().nonnegative(),
  }),
});

/** 核心 7 个内置领域事件校验器映射表（按事件 type 精确分发，严禁包含外层编排事件）。 */
export const CORE_EVENT_SCHEMAS: ReadonlyMap<string, z.ZodTypeAny> = new Map<string, z.ZodTypeAny>([
  ['user.message', userMessageEventSchema],
  ['model.step.completed', modelStepCompletedEventSchema],
  ['tool.completed', toolCompletedEventSchema],
  ['snippet.upserted', snippetUpsertedEventSchema],
  ['snippet.removed', snippetRemovedEventSchema],
  ['context.compacted', contextCompactedEventSchema],
  ['run.completed', runCompletedEventSchema],
]);

/** 判断给定事件类型字符串是否属于 Core 内置的 7 个原子事件之一。 */
export function isCoreEventType(type: string): type is CoreAgentEvent['type'] {
  return CORE_EVENT_SCHEMAS.has(type);
}

/**
 * 校验待发射事件是否符合核心事件 Schema 或已注册的外层扩展事件校验器；
 * 未注册或负载非法的事件立即抛出带 `Invalid` 前缀的错误阻断传播。
 */
export function validateAgentEvent(
  event: unknown,
  extraValidators?: ReadonlyMap<string, EventValidator>
): AgentEvent | CustomAgentEvent {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('Invalid agent event: expected a non-null object');
  }

  const eventType = (event as { type?: unknown }).type;
  if (typeof eventType !== 'string' || eventType.length === 0) {
    throw new Error('Invalid agent event: missing non-empty string type');
  }

  const coreSchema = CORE_EVENT_SCHEMAS.get(eventType);
  if (coreSchema) {
    coreSchema.parse(event);
    return event as CoreAgentEvent;
  }

  const customValidator = extraValidators?.get(eventType);
  if (customValidator) {
    baseEventEnvelopeSchema.parse(event);
    return customValidator(event);
  }

  throw new Error(`Invalid agent event type: "${eventType}" is not registered`);
}
