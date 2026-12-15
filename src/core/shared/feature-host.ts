import type {
  AgentFeature,
  DomainToolSpec,
  EventBus,
  EventEmitter,
  Unsubscribe,
} from '../contract/index.ts';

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
