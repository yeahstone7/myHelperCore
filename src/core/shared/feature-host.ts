import type {
  AgentContext,
  AgentFeature,
  CoreAgentEvent,
  DomainToolSpec,
  EventBus,
  EventEmitter,
  RuntimeInitialStats,
  Unsubscribe,
} from '../contract/index.ts';

/** 初始核心事件静默水合后产出的通用续接状态（供装配入口初始化 Producer 序号与上层统计）。 */
export interface HydratedContextState {
  /** 下一次推理应使用的起始全局轮次编号（历史最大 step + 1）。 */
  readonly nextStep: number;
  /** 下一次小循环应使用的起始运行编号（历史最大 runIndex + 1）。 */
  readonly nextRunIndex: number;
  /** 历史累计统计与最近输入 Token 水位。 */
  readonly initialStats: RuntimeInitialStats;
}

/** 收集所有扩展特性暴露的领域工具并与外部传入的 extraTools 合并。 */
export function collectFeatureTools(
  baseTools: readonly DomainToolSpec[] | undefined,
  features: readonly AgentFeature[] | undefined,
  emitter: EventEmitter
): DomainToolSpec[] {
  const merged: DomainToolSpec[] = [...(baseTools ?? [])];
  for (const feature of features ?? []) {
    const tools = feature.getTools?.(emitter);
    if (tools && tools.length > 0) {
      merged.push(...tools);
    }
  }
  return merged;
}

/** 依次收集所有扩展特性提供的初始纯核心历史事件（供运行时挂载活跃总线前静默水合上下文）。 */
export async function collectFeatureInitialEvents(
  features: readonly AgentFeature[] | undefined
): Promise<CoreAgentEvent[]> {
  const events: CoreAgentEvent[] = [];
  for (const feature of features ?? []) {
    const provided = await feature.getInitialEvents?.();
    if (provided && provided.length > 0) {
      events.push(...provided);
    }
  }
  return events;
}

/**
 * 在独立临时事件总线上静默水合 `AgentContext`（零日志回写、零推理误触发）：
 * 自动跳过缺失对应 `model.step.completed` 的孤儿 `tool.completed`，
 * 并返回供生产层与外层编排器无碰撞续接的序号与统计初值。
 */
export async function hydrateContextFromEvents(
  context: AgentContext,
  events: readonly CoreAgentEvent[],
  replayBus: EventBus
): Promise<HydratedContextState> {
  const completedSteps = new Set<number>();
  let maxStep = -1;
  let maxRunIndex = -1;
  let runCount = 0;
  let totalSteps = 0;
  let totalTokens = 0;
  let lastInputTokens = 0;
  let lastFinishReason = 'other';

  for (const event of events) {
    if (event.type === 'model.step.completed') {
      completedSteps.add(event.step);
      if (event.step > maxStep) maxStep = event.step;
      totalSteps += 1;
      const inTok = event.payload.usage.inputTokens ?? 0;
      const outTok = event.payload.usage.outputTokens ?? 0;
      totalTokens += inTok + outTok;
      lastInputTokens = inTok;
      lastFinishReason = event.payload.finishReason;
    } else if (event.type === 'tool.completed') {
      if (event.step > maxStep) maxStep = event.step;
    } else if (event.type === 'context.compacted') {
      const inTok = event.payload.usage?.inputTokens ?? 0;
      const outTok = event.payload.usage?.outputTokens ?? 0;
      totalTokens += inTok + outTok;
      lastInputTokens = 0;
    } else if (event.type === 'run.completed') {
      if (event.payload.runIndex > maxRunIndex) maxRunIndex = event.payload.runIndex;
      runCount += 1;
      lastFinishReason = event.payload.finishReason;
    }
  }

  const detach = context.attach(replayBus);
  try {
    for (const event of events) {
      if (event.type === 'tool.completed' && !completedSteps.has(event.step)) continue;
      await replayBus.emit(event);
    }
  } finally {
    detach();
  }

  return {
    nextStep: maxStep + 1,
    nextRunIndex: Math.max(maxRunIndex + 1, runCount),
    initialStats: {
      runCount,
      totalSteps,
      totalTokens,
      lastInputTokens,
      lastFinishReason,
    },
  };
}

/** 依次挂载全部扩展特性到事件总线，返回统一解绑函数；任一特性挂载失败时自动逆序回滚已挂载项。 */
export async function attachFeatures(
  features: readonly AgentFeature[] | undefined,
  bus: EventBus
): Promise<Unsubscribe> {
  const cleanups: Unsubscribe[] = [];

  try {
    for (const feature of features ?? []) {
      const cleanup = await feature.attach?.(bus);
      if (cleanup) cleanups.push(cleanup);
    }
  } catch (error) {
    runCleanups(cleanups);
    throw error;
  }

  return () => runCleanups(cleanups);
}

/** 按后进先出逆序执行全部特性清理回调。 */
function runCleanups(cleanups: Unsubscribe[]): void {
  for (let i = cleanups.length - 1; i >= 0; i--) {
    cleanups[i]!();
  }
}
