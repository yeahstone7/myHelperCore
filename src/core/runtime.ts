import { normalizePromptInput } from './context/snippet-context.ts';
import type {
  AgentContext,
  AgentProducer,
  AgentRunResult,
  AgentRuntime,
  AgentRuntimeCompactOptions,
  AgentRuntimeRunOptions,
  AutoCompactionHooks,
  CompactionProducer,
  CompactionResult,
  EventBus,
  ModelDescriptor,
  ModelStepCompletedEvent,
  RuntimeInitialStats,
  StreamConsumer,
  ToolTraceExploreRun,
  ToolTracePair,
  TurnSnippet,
  Unsubscribe,
} from './contract/index.ts';
import { estimateTurnSnippetTokens } from './shared/tokens.ts';
import type { DefaultAgentRuntimeOptions } from './type/runtime.ts';

const DEFAULT_CONTEXT_WINDOW = 131_072;
const DEFAULT_RESERVE_TOKENS = 16_384;
const DEFAULT_EXPLORE_TRANSITION_TOKENS = 32_000;
const DEFAULT_EXPLORE_MAX_TOKENS = 64_000;

/**
 * 默认底层执行容器实现（AgentRuntime）：
 * 组合四层内核与可选上下文压缩器，内置 `model.step.completed` 同步屏障高水位自动压缩，
 * 提供 `run()` / `compact()` / `onAutoCompaction()` / `close()` 原子原语供 Session、DAG Workflow 或脚本直接复用。
 */
export class DefaultAgentRuntime implements AgentRuntime {
  readonly bus: EventBus;
  readonly context: AgentContext;
  readonly model?: ModelDescriptor;
  readonly modelName: string;
  readonly cwd: string;
  readonly baseInstructions: string;
  readonly initialStats?: RuntimeInitialStats;

  private readonly consumer: StreamConsumer;
  private readonly producer: AgentProducer;
  private readonly compactor?: CompactionProducer;
  private readonly onClose?: () => Promise<void> | void;
  /** 自动触发全量压缩的输入 Token 高水位阈值；未启用全量自动压缩时为 null。 */
  private readonly autoCompactTriggerTokens: number | null;
  /** 是否在每步封箱后自动检测并局部压缩已闭合的负向/正向突变 Pair。 */
  private readonly pairCompactionEnabled: boolean;
  /** 是否在每步封箱后自动检测并局部压缩重度连续 `explore(ok)` 探索区间。 */
  private readonly exploreCompactionEnabled: boolean;
  /** 连续 `explore(ok)` 遇到 `build/fix/error` 切出时触发局部压缩的 Token 门槛（默认 32K）。 */
  private readonly exploreTransitionTokens: number;
  /** 连续 `explore(ok)` 未切出时触发硬上限局部压缩的 Token 门槛（默认 64K）。 */
  private readonly exploreMaxTokens: number;
  /** 是否将历史 assistant 思考链计入上下文回传占用（与模型发送策略对齐）。 */
  private readonly preserveReasoning: boolean;
  private readonly unsubscribeCompaction: Unsubscribe;
  private readonly autoCompactionHooks = new Set<AutoCompactionHooks>();
  /** 记录已尝试过局部压缩的 Pair 键（`start-end`），防止压缩失败或跳过时在后续轮次重复触发。 */
  private readonly attemptedPairKeys = new Set<string>();
  /** 记录已尝试过局部压缩的 Explore 区间键（`start-end`），防止压缩失败时重复触发。 */
  private readonly attemptedExploreKeys = new Set<string>();

  private _closed = false;
  private closePromise: Promise<void> | null = null;
  private activeRunSignal: AbortSignal | undefined;
  private autoCompacting = false;
  private lastInputTokens = 0;
  private lastAutoCompactedStep = -1;

  /** 绑定四层组件、可选压缩器与自动压缩阈值，并订阅单步完成事件跟踪输入 Token 水位与突变 Pair。 */
  constructor(options: DefaultAgentRuntimeOptions) {
    this.bus = options.bus;
    this.context = options.context;
    this.consumer = options.consumer;
    this.producer = options.producer;
    this.model = options.model;
    this.modelName = options.modelName;
    this.cwd = options.cwd;
    this.baseInstructions = options.baseInstructions ?? readBaseInstructions(options.context);
    this.compactor = options.compactor;
    this.onClose = options.onClose;

    if (options.initialStats) {
      this.initialStats = {
        runCount: options.initialStats.runCount ?? 0,
        totalSteps: options.initialStats.totalSteps ?? 0,
        totalTokens: options.initialStats.totalTokens ?? 0,
        lastInputTokens: options.initialStats.lastInputTokens ?? 0,
        lastFinishReason: options.initialStats.lastFinishReason ?? 'other',
      };
      this.lastInputTokens = this.initialStats.lastInputTokens;
    }

    const autoEnabled = Boolean(options.compactor) && options.compaction?.enabled !== false;
    const contextWindow = options.compaction?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const reserveTokens = options.compaction?.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
    this.autoCompactTriggerTokens = autoEnabled ? Math.max(1, contextWindow - reserveTokens) : null;
    this.pairCompactionEnabled =
      Boolean(options.compactor) && (options.compaction?.pairCompaction ?? autoEnabled);
    this.exploreCompactionEnabled =
      Boolean(options.compactor) && (options.compaction?.exploreCompaction ?? autoEnabled);
    this.exploreTransitionTokens =
      options.compaction?.exploreTransitionTokens ?? DEFAULT_EXPLORE_TRANSITION_TOKENS;
    this.exploreMaxTokens =
      options.compaction?.exploreMaxTokens ?? DEFAULT_EXPLORE_MAX_TOKENS;
    this.preserveReasoning = options.preserveReasoning !== false;

    this.unsubscribeCompaction = this.bus.on('model.step.completed', (event) =>
      this.onModelStepCompleted(event)
    );
  }

  /** 是否已配置独立上下文压缩生产器。 */
  get hasCompactor(): boolean {
    return Boolean(this.compactor);
  }

  /** 是否已关闭释放。 */
  get closed(): boolean {
    return this._closed;
  }

  /**
   * 驱动单次 ReAct 小循环推理：可选先注入输入消息，结束后自动冲刷流式输出。
   * 主流程：checkClosed -> emitInput? -> producer.produce -> consumer.flush。
   */
  async run(options?: AgentRuntimeRunOptions): Promise<AgentRunResult> {
    if (this._closed) {
      throw new Error('AgentRuntime is already closed');
    }

    this.activeRunSignal = options?.signal;
    try {
      if (options?.input) {
        await this.bus.emit({
          type: 'user.message',
          source: 'user',
          timestamp: Date.now(),
          payload: { messages: normalizePromptInput(options.input) },
        });
      }

      const result = await this.producer.produce(this.context, this.consumer, this.bus, {
        signal: options?.signal,
      });
      await this.consumer.flush?.();
      return result;
    } catch (error) {
      try {
        await this.consumer.flush?.();
      } catch {
        // 避免流冲刷次生异常掩盖原始推理错误
      }
      throw error;
    } finally {
      this.activeRunSignal = undefined;
    }
  }

  /** 手动执行一次上下文压缩；成功折叠时重置最近输入水位，避免紧接着误触发阈值压缩。 */
  async compact(options?: AgentRuntimeCompactOptions): Promise<CompactionResult> {
    if (this._closed) {
      throw new Error('AgentRuntime is already closed');
    }
    if (!this.compactor) {
      throw new Error('Compaction is not configured for this runtime');
    }

    const result = await this.compactor.compact(this.context, this.bus, {
      reason: 'manual',
      focus: options?.focus,
      beforeInputTokens: this.lastInputTokens,
      signal: options?.signal,
    });
    if (result.compacted) {
      this.lastInputTokens = 0;
      await this.consumer.consumeToolTrace?.(this.context.getToolTrace());
    }
    return result;
  }

  /** 注册高水位自动压缩生命周期钩子（供上层编排器同步状态机与缓冲消息），返回解绑函数。 */
  onAutoCompaction(hooks: AutoCompactionHooks): Unsubscribe {
    this.autoCompactionHooks.add(hooks);
    return () => {
      this.autoCompactionHooks.delete(hooks);
    };
  }

  /** 幂等关闭执行容器：解绑自动压缩监听、冲刷并关闭沙箱消费层、执行外部解绑回调。 */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.performClose();
    }
    return this.closePromise;
  }

  /** 监听单步推理完成事件：高水位时优先触发全量压缩，否则检查已闭合突变 Pair 并执行局部高思考压缩。 */
  private async onModelStepCompleted(event: ModelStepCompletedEvent): Promise<void> {
    const inputTokens = event.payload.usage.inputTokens ?? 0;
    this.lastInputTokens = inputTokens;

    if (
      !this.compactor ||
      this._closed ||
      this.autoCompacting ||
      this.activeRunSignal?.aborted
    ) {
      return;
    }

    // 路径 1：达到高水位阈值时优先执行全量窗口压缩（涵盖所有旧轮次含已闭合 Pair）
    if (
      this.autoCompactTriggerTokens !== null &&
      this.lastAutoCompactedStep !== event.step &&
      inputTokens >= this.autoCompactTriggerTokens
    ) {
      await this.runAutoCompactionCycle(event.step, async () => {
        this.lastAutoCompactedStep = event.step;
        const result = await this.compactor!.compact(this.context, this.bus, {
          reason: 'threshold',
          beforeInputTokens: inputTokens,
          step: event.step,
          signal: this.activeRunSignal,
        });
        if (result.compacted) {
          this.lastInputTokens = 0;
        }
        return result;
      });
      return;
    }

    // 路径 2：未达全量水位但发现新闭合的“负向→正向”突变 Pair 时，立即对其执行局部高思考压缩
    if (this.pairCompactionEnabled) {
      const pair = this.findPendingPairToCompact();
      if (pair) {
        const pairKey = formatPairKey(pair);
        await this.runAutoCompactionCycle(event.step, async () => {
          this.attemptedPairKeys.add(pairKey);
          try {
            return await this.compactor!.compact(this.context, this.bus, {
              reason: 'pair',
              pair,
              beforeInputTokens: inputTokens,
              step: event.step,
              signal: this.activeRunSignal,
            });
          } catch (error) {
            if (this.activeRunSignal?.aborted || isAbortError(error)) {
              throw error;
            }
            // Pair 局部压缩失败时跳过并保留原上下文继续运行，绝不击垮主推理循环
            return undefined;
          }
        });
        return;
      }
    }

    // 路径 3：检测连续 `explore(ok)` 探索区间是否达到 64K 硬上限或“32K + 切出到 build/fix/error”拐点
    if (!this.exploreCompactionEnabled) return;
    const exploreCandidate = this.findPendingExploreRunToCompact();
    if (!exploreCandidate) return;

    const exploreKey = formatStepRangeKey(
      exploreCandidate.run.startStep,
      exploreCandidate.run.endStep
    );
    await this.runAutoCompactionCycle(event.step, async () => {
      this.attemptedExploreKeys.add(exploreKey);
      try {
        return await this.compactor!.compact(this.context, this.bus, {
          reason: 'explore',
          exploreRun: exploreCandidate.run,
          exploreTrigger: exploreCandidate.trigger,
          beforeInputTokens: inputTokens,
          step: event.step,
          signal: this.activeRunSignal,
        });
      } catch (error) {
        if (this.activeRunSignal?.aborted || isAbortError(error)) {
          throw error;
        }
        // Explore 局部压缩失败时跳过并保留原上下文继续运行，绝不击垮主推理循环
        return undefined;
      }
    });
  }

  /** 在自动压缩互斥锁与生命周期钩子保护下执行一次压缩动作，压缩前先向消费层同步压缩前 `toolTrace`。 */
  private async runAutoCompactionCycle(
    _step: number,
    execute: () => Promise<CompactionResult | undefined>
  ): Promise<void> {
    const hooks = [...this.autoCompactionHooks];
    if (hooks.some((hook) => hook.shouldRun && !hook.shouldRun())) {
      return;
    }

    this.autoCompacting = true;
    let result: CompactionResult | undefined;

    try {
      for (const hook of hooks) {
        await hook.onStart?.();
      }
      // 压缩执行前先将当前窗口的 toolTrace 快照同步给消费层，确保消费者能感知压缩前轨迹
      await this.consumer.consumeToolTrace?.(this.context.getToolTrace());
      result = await execute();
    } finally {
      this.autoCompacting = false;
      for (let i = hooks.length - 1; i >= 0; i--) {
        await hooks[i]!.onEnd?.(result);
      }
    }
  }

  /** 从当前上下文 `toolTrace.closedPairs` 中挑选首个尚未尝试过局部压缩的闭合突变 Pair。 */
  private findPendingPairToCompact(): ToolTracePair | undefined {
    const { closedPairs } = this.context.getToolTrace();
    return closedPairs.find((pair) => !this.attemptedPairKeys.has(formatPairKey(pair)));
  }

  /**
   * 从当前上下文 `toolTrace.exploreRuns` 中筛选首个满足局部压缩条件的连续 `explore(ok)` 区间：
   * - 切出触发：后继步为 `build` / `fix` / `error` 且本段累计估算 Token >= `exploreTransitionTokens`（默认 32K），压 `[start..end]`；
   * - 硬上限触发：仍在活跃尾部探索且本段累计估算 Token >= `exploreMaxTokens`（默认 64K），多步时压 `[start..end-1]` 保留最新 1 步热手线索。
   */
  private findPendingExploreRunToCompact():
    | { run: ToolTraceExploreRun; trigger: 'overflow' | 'transition' }
    | undefined {
    const { exploreRuns } = this.context.getToolTrace();
    if (exploreRuns.length === 0) return undefined;

    const turnByStep = new Map<number, TurnSnippet>();
    for (const snippet of this.context.getSnippets()) {
      if (snippet.kind === 'turn') {
        turnByStep.set(snippet.step, snippet);
      }
    }

    for (const run of exploreRuns) {
      const runTokens = estimateExploreRunTokens(run, turnByStep, this.preserveReasoning);

      if (run.nextTrigger !== undefined) {
        if (runTokens < this.exploreTransitionTokens) continue;
        const key = formatStepRangeKey(run.startStep, run.endStep);
        if (this.attemptedExploreKeys.has(key)) continue;
        return { run, trigger: 'transition' };
      }

      if (runTokens < this.exploreMaxTokens) continue;
      const compactEndStep = run.startStep < run.endStep ? run.endStep - 1 : run.endStep;
      const keptHotStep = run.startStep < run.endStep ? run.endStep : undefined;
      const key = formatStepRangeKey(run.startStep, compactEndStep);
      if (this.attemptedExploreKeys.has(key)) continue;
      return {
        run: {
          startStep: run.startStep,
          endStep: compactEndStep,
          ...(keptHotStep !== undefined ? { nextStep: keptHotStep } : {}),
          entries: run.entries.filter((entry) => entry.step <= compactEndStep),
        },
        trigger: 'overflow',
      };
    }

    return undefined;
  }

  /** 执行容器关闭的实际清理步骤（解绑事件、释放消费层与沙箱、执行上层卸载回调）。 */
  private async performClose(): Promise<void> {
    this._closed = true;
    this.unsubscribeCompaction();
    this.autoCompactionHooks.clear();
    try {
      await this.consumer.flush?.();
    } finally {
      try {
        await this.consumer.close?.();
      } finally {
        await this.onClose?.();
      }
    }
  }
}

/** 从上下文 Snippet 集合中读取当前基础系统提示词文本（对应 `instruction:base`）。 */
function readBaseInstructions(context: AgentContext): string {
  const snippet = context.getSnippets().find((s) => s.id === 'instruction:base');
  return snippet?.kind === 'instruction' ? snippet.content : '';
}

/** 生成用于去重防重试的突变 Pair 唯一键（`<startStep>-<endStep>`）。 */
function formatPairKey(pair: ToolTracePair): string {
  return formatStepRangeKey(pair.startStep, pair.endStep);
}

/** 生成步数区间的去重键（`<startStep>-<endStep>`）。 */
function formatStepRangeKey(startStep: number, endStep: number): string {
  return `${startStep}-${endStep}`;
}

/** 汇总一段连续 `explore(ok)` 区间对应所有 `TurnSnippet` 的估算上下文 Token 总占用。 */
function estimateExploreRunTokens(
  run: ToolTraceExploreRun,
  turnByStep: ReadonlyMap<number, TurnSnippet>,
  preserveReasoning: boolean
): number {
  let total = 0;
  for (let step = run.startStep; step <= run.endStep; step++) {
    const turn = turnByStep.get(step);
    if (turn) {
      total += estimateTurnSnippetTokens(turn, preserveReasoning);
    }
  }
  return total;
}

/** 判断异常是否属于标准 AbortError 取消异常。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}
