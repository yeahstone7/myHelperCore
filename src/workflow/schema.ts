import { z } from 'zod';
import type { CustomAgentEvent, EventBus } from '../core/contract/index.ts';
import { baseEnvelopeFields } from '../core/event/schema.ts';
import type {
  WorkflowCompletedEvent,
  WorkflowNodeCompletedEvent,
  WorkflowNodeStartedEvent,
  WorkflowStartedEvent,
} from './type/workflow.ts';

const workflowNodeStatusSchema = z.enum(['completed', 'skipped', 'failed']);
const workflowStatusSchema = z.enum(['completed', 'failed', 'aborted']);

/** `workflow.started` 工作流扩展事件校验 Schema。 */
export const workflowStartedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('workflow.started'),
  payload: z.object({
    workflowId: z.string().min(1),
    nodeIds: z.array(z.string().min(1)),
  }),
});

/** `workflow.node.started` 工作流扩展事件校验 Schema。 */
export const workflowNodeStartedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('workflow.node.started'),
  payload: z.object({
    workflowId: z.string().min(1),
    nodeId: z.string().min(1),
    deps: z.array(z.string().min(1)),
  }),
});

/** `workflow.node.completed` 工作流扩展事件校验 Schema。 */
export const workflowNodeCompletedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('workflow.node.completed'),
  payload: z.object({
    workflowId: z.string().min(1),
    nodeId: z.string().min(1),
    status: workflowNodeStatusSchema,
    durationMs: z.number().nonnegative(),
    error: z.string().optional(),
  }),
});

/** `workflow.completed` 工作流扩展事件校验 Schema。 */
export const workflowCompletedEventSchema = z.object({
  ...baseEnvelopeFields,
  type: z.literal('workflow.completed'),
  payload: z.object({
    workflowId: z.string().min(1),
    status: workflowStatusSchema,
    durationMs: z.number().nonnegative(),
    completedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
  }),
});

/** 向开放事件总线注册全部 `workflow.*` 扩展事件的运行时校验器。 */
export function registerWorkflowEventValidators(bus: EventBus): void {
  bus.registerEventValidator?.('workflow.started', (event) => {
    workflowStartedEventSchema.parse(event);
    return event as unknown as CustomAgentEvent & WorkflowStartedEvent;
  });
  bus.registerEventValidator?.('workflow.node.started', (event) => {
    workflowNodeStartedEventSchema.parse(event);
    return event as unknown as CustomAgentEvent & WorkflowNodeStartedEvent;
  });
  bus.registerEventValidator?.('workflow.node.completed', (event) => {
    workflowNodeCompletedEventSchema.parse(event);
    return event as unknown as CustomAgentEvent & WorkflowNodeCompletedEvent;
  });
  bus.registerEventValidator?.('workflow.completed', (event) => {
    workflowCompletedEventSchema.parse(event);
    return event as unknown as CustomAgentEvent & WorkflowCompletedEvent;
  });
}
