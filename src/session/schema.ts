import { z } from 'zod';
import type { CustomAgentEvent, EventBus } from '../core/contract/index.ts';
import { baseEnvelopeFields } from '../core/event/schema.ts';
import type { SessionEndedEvent, SessionStartedEvent } from './type/events.ts';

/** `session.started` 会话扩展事件校验 Schema。 */
export const sessionStartedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('session.started'),
  payload: z.object({
    model: z.string().min(1),
    cwd: z.string().min(1),
    instructions: z.string(),
  }),
});

/** `session.ended` 会话扩展事件校验 Schema。 */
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

/** 向开放事件总线注册 `session.started` 与 `session.ended` 的运行时 Schema 校验器。 */
export function registerSessionEventValidators(bus: EventBus): void {
  bus.registerEventValidator?.('session.started', (event) => {
    sessionStartedEventSchema.parse(event);
    return event as unknown as CustomAgentEvent & SessionStartedEvent;
  });
  bus.registerEventValidator?.('session.ended', (event) => {
    sessionEndedEventSchema.parse(event);
    return event as unknown as CustomAgentEvent & SessionEndedEvent;
  });
}
