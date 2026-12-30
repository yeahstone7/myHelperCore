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
  Unsubscribe,
} from './contract/index.ts';
import type { DefaultAgentRuntimeOptions } from './type/runtime.ts';

const DEFAULT_CONTEXT_WINDOW = 131_072;
const DEFAULT_RESERVE_TOKENS = 16_384;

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
  /** 自动触发压缩的输入 Token 高水位阈值；未启用自动压缩时为 null。 */
  private readonly autoCompactTriggerTokens: number | null;
  private readonly unsubscribeCompaction: Unsubscribe;
  private readonly autoCompactionHooks = new Set<AutoCompactionHooks>();

  private _closed = false;
  private closePromise: Promise<void> | null = null;
  private activeRunSignal: AbortSignal | undefined;
  private autoCompacting = false;
  private lastInputTokens = 0;
  private lastAutoCompactedStep = -1;

  /** 绑定四层组件、可选压缩器与自动压缩阈值，并订阅单步完成事件跟踪输入 Token 水位。 */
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

  /** 监听单步推理完成事件：刷新最新输入 Token 数并在超过高水位阈值时在同步屏障内自动压缩。 */
  private async onModelStepCompleted(event: ModelStepCompletedEvent): Promise<void> {
    const inputTokens = event.payload.usage.inputTokens ?? 0;
    this.lastInputTokens = inputTokens;

    if (
      !this.compactor ||
      this.autoCompactTriggerTokens === null ||
      this._closed ||
      this.autoCompacting ||
      this.activeRunSignal?.aborted ||
      this.lastAutoCompactedStep === event.step ||
      inputTokens < this.autoCompactTriggerTokens
    ) {
      return;
    }

    const hooks = [...this.autoCompactionHooks];
    if (hooks.some((hook) => hook.shouldRun && !hook.shouldRun())) {
      return;
    }

    this.autoCompacting = true;
    this.lastAutoCompactedStep = event.step;
    let result: CompactionResult | undefined;

    try {
      for (const hook of hooks) {
        await hook.onStart?.();
      }
      // 压缩执行前先将当前窗口的 toolTrace 快照同步给消费层，确保消费者能感知压缩前轨迹
      await this.consumer.consumeToolTrace?.(this.context.getToolTrace());
      result = await this.compactor.compact(this.context, this.bus, {
        reason: 'threshold',
        beforeInputTokens: inputTokens,
        step: event.step,
        signal: this.activeRunSignal,
      });
      if (result.compacted) {
        this.lastInputTokens = 0;
      }
    } finally {
      this.autoCompacting = false;
      for (let i = hooks.length - 1; i >= 0; i--) {
        await hooks[i]!.onEnd?.(result);
      }
    }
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
