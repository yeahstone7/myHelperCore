import { randomUUID } from 'node:crypto';
import type { EventBus } from '../core/contract/index.ts';
import { InMemoryEventBus } from '../core/event/bus.ts';
import { registerWorkflowEventValidators } from './schema.ts';
import type {
  WorkflowNode,
  WorkflowNodeContext,
  WorkflowNodeOutcome,
  WorkflowRunOptions,
  WorkflowRunResult,
  WorkflowStatus,
} from './type/workflow.ts';

/**
 * 极简有向无环图（DAG）工作流编排器（与 `src/session/` 平级，零依赖多轮会话）：
 * 支持静态拓扑合法性校验（重复节点、缺失依赖、环路检测）、动态并行调度、条件边跳过与菱形汇合。
 */
export class DagWorkflow<TInput = unknown> {
  private readonly nodes: WorkflowNode<TInput, any>[] = [];

  /** 向当前工作流注册一个新节点并返回自身以支持链式编排。 */
  addNode<TOutput>(node: WorkflowNode<TInput, TOutput>): this {
    this.nodes.push(node);
    return this;
  }

  /** 返回当前已注册节点的只读快照。 */
  getNodes(): readonly WorkflowNode<TInput, any>[] {
    return [...this.nodes];
  }

  /** 静态校验 DAG 图结构并返回合法的拓扑序节点 ID 列表；非法时立即抛错。 */
  validate(): string[] {
    return validateDagGraph(this.nodes);
  }

  /** 按依赖拓扑并发执行全部节点，返回包含节点产出与状态轨迹的汇总结果。 */
  run(input: TInput, options?: WorkflowRunOptions): Promise<WorkflowRunResult> {
    return runDagWorkflow(this.nodes, input, options);
  }
}

/**
 * 主函数：校验并按依赖拓扑并行执行一组 DAG 节点（动态就绪队列调度，支持并发度限制、条件边与急停）。
 * 主流程：validateDagGraph -> registerEvents -> emit(workflow.started) -> scheduleReadyNodes -> emit(workflow.completed)。
 */
export async function runDagWorkflow<TInput = unknown>(
  nodes: readonly WorkflowNode<TInput, any>[],
  input: TInput,
  options: WorkflowRunOptions = {}
): Promise<WorkflowRunResult> {
  const topoOrder = validateDagGraph(nodes);
  const workflowId = options.workflowId?.trim() || `wf-${randomUUID().slice(0, 8)}`;
  const concurrency = parseConcurrency(options.concurrency);
  const errorPolicy = options.onNodeError ?? 'fail-fast';
  const bus = options.eventBus ?? new InMemoryEventBus();
  registerWorkflowEventValidators(bus);

  const startedAt = performance.now();
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const dependents = buildDependentsMap(nodes);
  const remainingDeps = new Map(nodes.map((node) => [node.id, new Set(node.deps ?? []).size]));
  const outcomes: Record<string, WorkflowNodeOutcome> = {};
  const outputs: Record<string, unknown> = {};
  const executionOrder: string[] = [];

  // 合并外部取消信号与 fail-fast 内部取消控制器，确保任一路径触发时及时中止全部在途节点
  const internalAbort = new AbortController();
  const detachExternalAbort = linkExternalSignal(options.signal, internalAbort);

  await bus.emit({
    type: 'workflow.started',
    source: 'system',
    timestamp: Date.now(),
    payload: { workflowId, nodeIds: topoOrder },
  });

  const readyQueue = topoOrder.filter((id) => (remainingDeps.get(id) ?? 0) === 0);
  const inFlight = new Set<Promise<void>>();
  let hasFailed = false;

  const markSkipped = async (nodeId: string): Promise<void> => {
    const outcome: WorkflowNodeOutcome = { nodeId, status: 'skipped', durationMs: 0 };
    outcomes[nodeId] = outcome;
    executionOrder.push(nodeId);
    await bus.emit({
      type: 'workflow.node.completed',
      source: 'system',
      timestamp: Date.now(),
      payload: { workflowId, nodeId, status: 'skipped', durationMs: 0 },
    });
    unlockDependents(nodeId);
  };

  const unlockDependents = (finishedId: string): void => {
    for (const childId of dependents.get(finishedId) ?? []) {
      const nextCount = (remainingDeps.get(childId) ?? 0) - 1;
      remainingDeps.set(childId, nextCount);
      if (nextCount === 0) {
        readyQueue.push(childId);
      }
    }
  };

  const launchNode = (nodeId: string): void => {
    const node = nodeMap.get(nodeId)!;
    const task = (async () => {
      // 检查是否已因取消或上游失败/跳过而无需运行
      if (internalAbort.signal.aborted || (hasFailed && errorPolicy === 'fail-fast')) {
        await markSkipped(nodeId);
        return;
      }

      if (shouldSkipFromDeps(node, outcomes)) {
        await markSkipped(nodeId);
        return;
      }

      const ctx = buildNodeContext(workflowId, nodeId, input, outputs, outcomes, internalAbort.signal, bus);
      const nodeStart = performance.now();

      try {
        if (node.when) {
          const shouldExecute = await node.when(ctx);
          if (!shouldExecute) {
            await markSkipped(nodeId);
            return;
          }
        }

        await bus.emit({
          type: 'workflow.node.started',
          source: 'system',
          timestamp: Date.now(),
          payload: { workflowId, nodeId, deps: [...new Set(node.deps ?? [])] },
        });

        const output = await node.run(ctx);
        const durationMs = Math.max(0, performance.now() - nodeStart);
        outcomes[nodeId] = { nodeId, status: 'completed', output, durationMs };
        outputs[nodeId] = output;
        executionOrder.push(nodeId);
        await bus.emit({
          type: 'workflow.node.completed',
          source: 'system',
          timestamp: Date.now(),
          payload: { workflowId, nodeId, status: 'completed', durationMs },
        });
        unlockDependents(nodeId);
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - nodeStart);
        const message = error instanceof Error ? error.message : String(error);
        hasFailed = true;
        outcomes[nodeId] = { nodeId, status: 'failed', error: message, durationMs };
        executionOrder.push(nodeId);
        await bus.emit({
          type: 'workflow.node.completed',
          source: 'system',
          timestamp: Date.now(),
          payload: { workflowId, nodeId, status: 'failed', durationMs, error: message },
        });
        if (errorPolicy === 'fail-fast' && !internalAbort.signal.aborted) {
          internalAbort.abort(error);
        }
        unlockDependents(nodeId);
      }
    })();

    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  };

  try {
    // 动态事件驱动循环：只要有就绪节点且并发槽位有空余立即拉起，任一在途节点落定即刻推进下游
    while (readyQueue.length > 0 || inFlight.size > 0) {
      while (readyQueue.length > 0 && inFlight.size < concurrency) {
        launchNode(readyQueue.shift()!);
      }
      if (inFlight.size > 0) {
        await Promise.race(inFlight);
      }
    }
  } finally {
    detachExternalAbort();
  }

  const durationMs = Math.max(0, performance.now() - startedAt);
  const counts = countOutcomeStatuses(outcomes);
  const status: WorkflowStatus = resolveWorkflowStatus(hasFailed, Boolean(options.signal?.aborted));

  await bus.emit({
    type: 'workflow.completed',
    source: 'system',
    timestamp: Date.now(),
    payload: {
      workflowId,
      status,
      durationMs,
      completedCount: counts.completed,
      skippedCount: counts.skipped,
      failedCount: counts.failed,
    },
  });

  return {
    workflowId,
    status,
    durationMs,
    executionOrder,
    outcomes,
    outputs,
  };
}

/**
 * 静态校验 DAG 节点集合的合法性并计算 Kahn 拓扑排序：
 * 拦截空 ID、重名 ID、缺失依赖、自依赖与任意长度环路。
 */
export function validateDagGraph<TInput>(nodes: readonly WorkflowNode<TInput, any>[]): string[] {
  const seen = new Set<string>();
  for (const node of nodes) {
    if (!node.id || !node.id.trim()) {
      throw new Error('DAG workflow node id must be a non-empty string');
    }
    if (seen.has(node.id)) {
      throw new Error(`Duplicate node id in DAG workflow: "${node.id}"`);
    }
    seen.add(node.id);
  }

  const inDegree = new Map<string, number>();
  const dependents = buildDependentsMap(nodes);

  for (const node of nodes) {
    const deps = node.deps ?? [];
    for (const dep of deps) {
      if (dep === node.id) {
        throw new Error(`Self-dependency detected on DAG node "${node.id}"`);
      }
      if (!seen.has(dep)) {
        throw new Error(`Unknown dependency "${dep}" referenced by DAG node "${node.id}"`);
      }
    }
    inDegree.set(node.id, new Set(deps).size);
  }

  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
    }
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of dependents.get(current) ?? []) {
      const degree = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, degree);
      if (degree === 0) queue.push(next);
    }
  }

  if (order.length !== nodes.length) {
    const cyclic = nodes.filter((node) => !order.includes(node.id)).map((node) => node.id);
    throw new Error(`Cycle detected in DAG workflow involving nodes: ${cyclic.join(', ')}`);
  }

  return order;
}

/** 构造「上游节点 -> 下游直接依赖节点集合」的去重邻接表。 */
function buildDependentsMap<TInput>(
  nodes: readonly WorkflowNode<TInput, any>[]
): Map<string, string[]> {
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    const uniqueDeps = new Set(node.deps ?? []);
    for (const dep of uniqueDeps) {
      const list = dependents.get(dep) ?? [];
      list.push(node.id);
      dependents.set(dep, list);
    }
  }
  return dependents;
}

/** 判断某节点是否因上游依赖失败或跳过而应自动级联跳过。 */
function shouldSkipFromDeps<TInput>(
  node: WorkflowNode<TInput, any>,
  outcomes: Record<string, WorkflowNodeOutcome>
): boolean {
  const deps = node.deps ?? [];
  if (deps.length === 0) return false;

  for (const dep of deps) {
    const depOutcome = outcomes[dep];
    if (!depOutcome || depOutcome.status === 'failed') {
      return true;
    }
    if (depOutcome.status === 'skipped' && !node.runOnSkippedDeps) {
      return true;
    }
  }
  return false;
}

/** 构造传递给节点的只读上下文视图与强类型上游结果读取器。 */
function buildNodeContext<TInput>(
  workflowId: string,
  nodeId: string,
  input: TInput,
  outputs: Record<string, unknown>,
  outcomes: Record<string, WorkflowNodeOutcome>,
  signal: AbortSignal,
  bus: EventBus
): WorkflowNodeContext<TInput> {
  const resultsSnapshot = { ...outputs };
  const outcomesSnapshot = { ...outcomes };
  return {
    workflowId,
    nodeId,
    input,
    results: resultsSnapshot,
    outcomes: outcomesSnapshot,
    signal,
    bus,
    getResult<T = unknown>(targetId: string): T {
      if (!(targetId in resultsSnapshot)) {
        throw new Error(
          `Upstream node "${targetId}" has no completed output available for "${nodeId}"`
        );
      }
      return resultsSnapshot[targetId] as T;
    },
  };
}

/** 将可选外部取消信号桥接到内部 AbortController，返回解绑清理函数。 */
function linkExternalSignal(
  external: AbortSignal | undefined,
  internal: AbortController
): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    internal.abort(external.reason);
    return () => {};
  }
  const onAbort = () => internal.abort(external.reason);
  external.addEventListener('abort', onAbort, { once: true });
  return () => external.removeEventListener('abort', onAbort);
}

/** 校验并归一化最大并发度参数。 */
function parseConcurrency(concurrency: number | undefined): number {
  if (concurrency === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid DAG concurrency: ${concurrency}. Expected a positive integer.`);
  }
  return concurrency;
}

/** 统计整场工作流三类节点状态的最终数量。 */
function countOutcomeStatuses(outcomes: Record<string, WorkflowNodeOutcome>): {
  completed: number;
  skipped: number;
  failed: number;
} {
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  for (const outcome of Object.values(outcomes)) {
    if (outcome.status === 'completed') completed += 1;
    else if (outcome.status === 'skipped') skipped += 1;
    else failed += 1;
  }
  return { completed, skipped, failed };
}

/** 根据外部取消与节点失败标记推导工作流最终状态（外部主动取消归类为 aborted，节点异常归类为 failed）。 */
function resolveWorkflowStatus(hasFailed: boolean, externalAborted: boolean): WorkflowStatus {
  if (externalAborted) return 'aborted';
  if (hasFailed) return 'failed';
  return 'completed';
}
