import { z } from 'zod';
import type { AgentEvent } from '../contract/event.ts';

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
export const compactionReasonSchema = z.enum(['threshold', 'manual']);

/** 上下文压缩策略校验 Schema。 */
export const compactionStrategySchema = z.enum(['fork', 'standalone']);

/** 消息投递模式校验 Schema。 */
export const messageDeliveryModeSchema = z.enum(['followUp', 'steer', 'interrupt']);

const baseEnvelopeFields = {
  source: eventSourceTagSchema,
  timestamp: z.number().finite(),
  step: z.number().int().nonnegative().optional(),
};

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
});

/** `session.started` 领域事件校验 Schema。 */
export const sessionStartedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('session.started'),
  payload: z.object({
    model: z.string().min(1),
    cwd: z.string().min(1),
    instructions: z.string(),
  }),
});

/** `user.message` 领域事件校验 Schema。 */
export const userMessageEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('user.message'),
  payload: z.object({
    messages: z.array(modelMessageSchema).min(1),
    delivery: messageDeliveryModeSchema.optional(),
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

/** `snippet.upserted` 领域事件校验 Schema。 */
export const snippetUpsertedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('snippet.upserted'),
  payload: z.object({
    id: z.string().min(1),
    slot: snippetSlotSchema.optional(),
    tag: z.string().regex(/^[a-zA-Z][\w-]*$/),
    attrs: z.record(z.string(), z.string()).optional(),
    content: z.string().min(1),
  }),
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
    reason: compactionReasonSchema,
    strategy: compactionStrategySchema,
    removedSnippetIds: z.array(z.string().min(1)),
    beforeInputTokens: z.number().nonnegative(),
    usage: z.object({}).passthrough().optional(),
    focus: z.string().optional(),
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

/** `session.ended` 领域事件校验 Schema。 */
export const sessionEndedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('session.ended'),
  payload: z.object({
    finishReason: z.string().min(1),
    totalTokens: z.number().nonnegative(),
    stepCount: z.number().int().nonnegative(),
    runCount: z.number().int().nonnegative().optional(),
  }),
});

/** 全量领域事件联合 Schema（按 type 字段判别分支）。 */
export const agentEventSchema = z.discriminatedUnion('type', [
  sessionStartedEventSchema,
  userMessageEventSchema,
  modelStepCompletedEventSchema,
  toolCompletedEventSchema,
  snippetUpsertedEventSchema,
  snippetRemovedEventSchema,
  contextCompactedEventSchema,
  runCompletedEventSchema,
  sessionEndedEventSchema,
]);

/** 校验待发射事件是否符合领域事件 Schema，非法事件立即抛错阻断传播。 */
export function validateAgentEvent(event: unknown): AgentEvent {
  agentEventSchema.parse(event);
  return event as AgentEvent;
}
