import type { ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentProducer,
  AgentPromptInput,
  AgentRunResult,
  AgentSession,
  AgentSessionState,
  CompactionProducer,
  CompactionResult,
  EventBus,
  MessageDeliveryMode,
  ModelDescriptor,
  ModelStepCompletedEvent,
  SendMessageOptions,
  StreamConsumer,
  Unsubscribe,
  UserMessageEvent,
} from '../contract/index.ts';
import type {
  AgentSessionRuntimeOptions,
  QueuedCompactTask,
  QueuedRunTask,
  QueuedSessionTask,
  RunWaiter,
} from './type/session.ts';

const DEFAULT_CONTEXT_WINDOW = 131_072;
const DEFAULT_RESERVE_TOKENS = 16_384;

/**
 * 事件驱动的长驻会话运行时（大循环实现，内置 5 态显式状态机）：
 * - 显式维护 `idle | running | compacting | aborting | closed` 互斥状态；
 * - 按 `followUp`（忙完排队，不提前污染在途上下文）、`steer`（步间插话转向）、`interrupt`（急停重开）分流消息；
 * - 贯通全链路 `AbortController` 支持 `abort()` 毫秒级急停，并在 `model.step.completed` 同步屏障内执行高水位自动压缩。
 */
export class AgentSessionRuntime implements AgentSession {
  readonly bus: EventBus;
  readonly context: AgentContext;
  readonly model?: ModelDescriptor;
  private readonly consumer: StreamConsumer;
  private readonly producer: AgentProducer;
  private readonly compactor?: CompactionProducer;
  /** 自动触发压缩的输入 Token 高水位阈值；未启用自动压缩时为 null。 */
  private readonly autoCompactTriggerTokens: number | null;
  private readonly onClose?: () => Promise<void> | void;
  private readonly onRunError?: (error: unknown) => void;
  private readonly unsubscribeTrigger: Unsubscribe;
  private readonly unsubscribeCompaction: Unsubscribe;

  /** 待串行执行的大循环任务队列（推理小循环与手动压缩严格互斥串行）。 */
  private readonly queue: QueuedSessionTask[] = [];
  /** 非 send() 路径且未配置 onRunError 时暂存的异常，交由 whenIdle() 抛出。 */
  private readonly unhandledErrors: unknown[] = [];
  /** 在途轮内自动压缩期间暂存的 steer 插话消息，等压缩 rebaseline 落定后立刻注入。 */
  private pendingMidRunSteers: ModelMessage[][] = [];

  private _state: AgentSessionState = 'idle';
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  /** 当前正在执行的推理或压缩任务的取消控制器。 */
  private currentAbortController: AbortController | null = null;
  /** 绑定到当前在途大循环的全部调用方等待句柄（首条发送 + 步间 steer）。 */
  private activeRunWaiters: RunWaiter[] | null = null;
  /** 内部受控发射 user.message 时的重入深度计数，避免外部事件监听器重复入队。 */
  private internalEmitDepth = 0;

  private lastInputTokens = 0;
  private lastAutoCompactedStep = -1;

  private runCount = 0;
  private totalSteps = 0;
  private totalTokens = 0;
  private lastFinishReason = 'other';

  /** 绑定会话四层组件与可选压缩器，订阅外部 `user.message` 触发大循环并监听每步 Token 用量。 */
  constructor(options: AgentSessionRuntimeOptions) {
    this.bus = options.bus;
    this.context = options.context;
    this.model = options.model;
    this.consumer = options.consumer;
    this.producer = options.producer;
    this.compactor = options.compactor;
    this.onClose = options.onClose;
    this.onRunError = options.onRunError;

    // 计算自动压缩高水位阈值（contextWindow - reserveTokens），未配压缩器或显式关闭时禁用
    const autoEnabled = Boolean(options.compactor) && options.compaction?.enabled !== false;
    const contextWindow = options.compaction?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const reserveTokens = options.compaction?.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
    this.autoCompactTriggerTokens = autoEnabled ? Math.max(1, contextWindow - reserveTokens) : null;

    this.unsubscribeTrigger = this.bus.on('user.message', (event) => {
      this.onExternalUserMessage(event);
    });
    this.unsubscribeCompaction = this.bus.on('model.step.completed', (event) =>
      this.onModelStepCompleted(event)
    );
  }

  /** 返回当前会话状态机所处状态（idle / running / compacting / aborting / closed）。 */
  get state(): AgentSessionState {
    return this._state;
  }

  /**
   * 公开入口：按指定投递模式发送消息并等待对应大循环执行完毕返回汇总结果。
   * - `followUp`（默认）：忙时仅暂存队列，等前序任务彻底结束后再发射 `user.message` 启动新轮，绝不提前污染上下文；
   * - `steer`：在 `running` 态立即发射步间插话供下一步吸收（若恰逢轮内压缩则暂存至压缩落定后注入），不重复开新轮；
   * - `interrupt`：立即急停当前在途任务并清空旧排队，随即以本条消息开启全新一轮。
   */
  async send(input: AgentPromptInput, options?: SendMessageOptions): Promise<AgentRunResult> {
    if (this._state === 'closed') {
      throw new Error('AgentSession is already closed');
    }

    const mode = options?.mode ?? 'followUp';
    const messages = normalizeMessages(input);

    let resolveRun!: (result: AgentRunResult) => void;
    let rejectRun!: (error: unknown) => void;
    const runPromise = new Promise<AgentRunResult>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });

    if (mode === 'steer') {
      if (this._state === 'running' && this.activeRunWaiters) {
        this.activeRunWaiters.push({ resolve: resolveRun, reject: rejectRun });
        await this.emitInternalUserMessage(messages, 'steer');
        return runPromise;
      }
      if (this._state === 'compacting' && this.activeRunWaiters) {
        this.activeRunWaiters.push({ resolve: resolveRun, reject: rejectRun });
        this.pendingMidRunSteers.push(messages);
        return runPromise;
      }
    }

    if (mode === 'interrupt') {
      this.abort('Interrupted by new user message');
    }

    this.queue.push({
      kind: 'run',
      inputMessages: messages,
      resolve: resolveRun,
      reject: rejectRun,
    });
    this.scheduleDrain();
    return runPromise;
  }

  /** 公开入口：急停当前在途推理/工具/压缩并清空尚未启动的排队任务，会话本身保持存活可继续对话。 */
  abort(reason = 'Aborted by user'): void {
    if (this._state === 'closed') return;

    const abortErr = new Error(reason);
    abortErr.name = 'AbortError';

    // 先拒绝尚未启动的排队任务并清空待发 steer，防止旧排队在急停后继续跑出下一轮
    while (this.queue.length > 0) {
      this.queue.shift()?.reject?.(abortErr);
    }
    this.pendingMidRunSteers = [];

    if (this.currentAbortController && !this.currentAbortController.signal.aborted) {
      this._state = 'aborting';
      this.currentAbortController.abort(abortErr);
    }
  }

  /** 公开入口：手动触发一次上下文压缩（与推理小循环共享 FIFO 串行队列，保证无并发冲突）。 */
  compact(focus?: string): Promise<CompactionResult> {
    if (this._state === 'closed') {
      return Promise.reject(new Error('AgentSession is already closed'));
    }
    if (!this.compactor) {
      return Promise.reject(new Error('Compaction is not configured for this session'));
    }

    return new Promise<CompactionResult>((resolve, reject) => {
      this.queue.push({ kind: 'compact', focus, resolve, reject });
      this.scheduleDrain();
    });
  }

  /** 等待当前队列中所有由外部事件、链式续推或手动压缩触发的任务全部串行执行完毕。 */
  async whenIdle(): Promise<void> {
    while (
      this.draining ||
      this.queue.length > 0 ||
      this._state === 'running' ||
      this._state === 'compacting' ||
      this._state === 'aborting'
    ) {
      await this.drainPromise;
    }
    if (this.unhandledErrors.length > 0) {
      throw this.unhandledErrors.shift();
    }
  }

  /** 幂等关闭整场会话：急停在途任务、等待退出、发射 session.ended 并释放全部资源。 */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.performClose();
    }
    return this.closePromise;
  }

  /** 响应外部直接向 EventBus 发射的 `user.message`（跳过内部受控发射与在途 steer 避免重复入队）。 */
  private onExternalUserMessage(event: UserMessageEvent): void {
    if (this.internalEmitDepth > 0 || this._state === 'closed') return;
    if (
      event.payload.delivery === 'steer' &&
      (this._state === 'running' || (this._state === 'compacting' && this.activeRunWaiters !== null))
    ) {
      return;
    }

    this.queue.push({ kind: 'run' });
    this.scheduleDrain();
  }

  /** 受控向 EventBus 发射 `user.message`（不触发自身外部入队监听器）。 */
  private async emitInternalUserMessage(
    messages: ModelMessage[],
    delivery?: MessageDeliveryMode
  ): Promise<void> {
    this.internalEmitDepth += 1;
    try {
      await this.bus.emit({
        type: 'user.message',
        source: 'user',
        timestamp: Date.now(),
        payload: {
          messages,
          ...(delivery ? { delivery } : {}),
        },
      });
    } finally {
      this.internalEmitDepth -= 1;
    }
  }

  /** 延后一个微任务启动队列排空泵，确保外部触发事件先在事件总线完成全员派发。 */
  private scheduleDrain(): void {
    if (this.draining || this._state === 'closed') return;
    this.draining = true;
    this.drainPromise = Promise.resolve().then(() => this.drainQueue());
  }

  /** 按 FIFO 顺序逐个执行队列中的推理与手动压缩任务，全部清空后回到 idle。 */
  private async drainQueue(): Promise<void> {
    try {
      while (this.queue.length > 0 && this._state !== 'closed') {
        const nextTask = this.queue.shift()!;
        if (nextTask.kind === 'run') {
          await this.executeQueuedRun(nextTask);
        } else {
          await this.executeQueuedCompact(nextTask);
        }
      }
    } finally {
      this.draining = false;
      if (this._state !== 'closed') {
        this._state = 'idle';
      }
    }
  }

  /** 驱动单次生产小循环、绑定 AbortController、冲刷输出、累计指标并兑现全部等待句柄。 */
  private async executeQueuedRun(run: QueuedRunTask): Promise<void> {
    const waiters: RunWaiter[] = [run];
    const controller = new AbortController();
    this.activeRunWaiters = waiters;
    this.currentAbortController = controller;
    this.pendingMidRunSteers = [];
    this._state = 'running';

    try {
      if (run.inputMessages) {
        await this.emitInternalUserMessage(run.inputMessages, 'followUp');
      }

      const result = await this.producer.produce(this.context, this.consumer, this.bus, {
        signal: controller.signal,
      });
      await this.consumer.flush?.();

      this.runCount += 1;
      this.totalSteps += result.stepCount;
      this.totalTokens += result.totalTokens;
      this.lastFinishReason = result.finalFinishReason;
      for (const waiter of waiters) {
        waiter.resolve?.(result);
      }
    } catch (error) {
      await this.consumer.flush?.();
      let handled = false;
      for (const waiter of waiters) {
        if (waiter.reject) {
          waiter.reject(error);
          handled = true;
        }
      }
      if (!handled) {
        if (this.onRunError) this.onRunError(error);
        else this.unhandledErrors.push(error);
      }
    } finally {
      this.activeRunWaiters = null;
      this.currentAbortController = null;
      this.pendingMidRunSteers = [];
    }
  }

  /** 执行队列中的单次手动上下文压缩任务（支持 abort() 急停）并兑现 Promise。 */
  private async executeQueuedCompact(task: QueuedCompactTask): Promise<void> {
    if (!this.compactor) {
      task.reject(new Error('Compaction is not configured for this session'));
      return;
    }

    const controller = new AbortController();
    this.currentAbortController = controller;
    this._state = 'compacting';

    try {
      const result = await this.compactor.compact(this.context, this.bus, {
        reason: 'manual',
        focus: task.focus,
        beforeInputTokens: this.lastInputTokens,
        signal: controller.signal,
      });
      this.recordCompactionTokens(result);
      task.resolve(result);
    } catch (error) {
      task.reject(error);
    } finally {
      this.currentAbortController = null;
    }
  }

  /** 监听单步推理完成事件：刷新最新输入 Token 数并在超过高水位阈值时趁热触发同步屏障压缩。 */
  private async onModelStepCompleted(event: ModelStepCompletedEvent): Promise<void> {
    const inputTokens = event.payload.usage.inputTokens ?? 0;
    this.lastInputTokens = inputTokens;

    if (
      !this.compactor ||
      this.autoCompactTriggerTokens === null ||
      this._state === 'closed' ||
      this._state === 'compacting' ||
      this._state === 'aborting' ||
      this.currentAbortController?.signal.aborted ||
      this.lastAutoCompactedStep === event.step ||
      inputTokens < this.autoCompactTriggerTokens
    ) {
      return;
    }

    // 在 model.step.completed 同步屏障内切入 compacting 执行 Fork 压缩，完成后恢复运行态并冲刷期间暂存的 steer
    const previousState = this._state;
    this._state = 'compacting';
    this.lastAutoCompactedStep = event.step;
    try {
      const result = await this.compactor.compact(this.context, this.bus, {
        reason: 'threshold',
        beforeInputTokens: inputTokens,
        step: event.step,
        signal: this.currentAbortController?.signal,
      });
      this.recordCompactionTokens(result);
    } finally {
      if (this.state !== 'closed') {
        this._state = this.currentAbortController?.signal.aborted ? 'aborting' : previousState;
      }

      if (this.state === 'running' && this.pendingMidRunSteers.length > 0) {
        const queuedSteers = this.pendingMidRunSteers;
        this.pendingMidRunSteers = [];
        for (const steerMessages of queuedSteers) {
          await this.emitInternalUserMessage(steerMessages, 'steer');
        }
      }
    }
  }

  /** 将压缩调用消耗的 Token 计入会话总用量，并复位最近输入水位避免重复触发。 */
  private recordCompactionTokens(result: CompactionResult): void {
    if (!result.compacted) return;
    const inTok = result.usage?.inputTokens ?? 0;
    const outTok = result.usage?.outputTokens ?? 0;
    this.totalTokens += inTok + outTok;
    this.lastInputTokens = 0;
  }

  /** 执行会话关闭的完整收尾步骤：先急停在途任务、清空队列、等退出后发 session.ended 并释放全部资源。 */
  private async performClose(): Promise<void> {
    this._state = 'closed';
    this.unsubscribeTrigger();
    this.unsubscribeCompaction();

    const closeErr = new Error('AgentSession closed before run started');
    while (this.queue.length > 0) {
      this.queue.shift()?.reject?.(closeErr);
    }
    this.pendingMidRunSteers = [];
    this.currentAbortController?.abort(new Error('AgentSession closed'));

    if (this.drainPromise) {
      await this.drainPromise;
    }

    try {
      await this.bus.emit({
        type: 'session.ended',
        source: 'system',
        timestamp: Date.now(),
        payload: {
          finishReason: this.lastFinishReason,
          totalTokens: this.totalTokens,
          stepCount: this.totalSteps,
          runCount: this.runCount,
        },
      });
    } finally {
      await this.consumer.flush?.();
      await this.consumer.close?.();
      await this.onClose?.();
    }
  }
}

/** 将二选一的 prompt 或 messages 拷贝归一化为标准 ModelMessage 数组。 */
function normalizeMessages(input: AgentPromptInput): ModelMessage[] {
  if (input.messages !== undefined) {
    return [...input.messages];
  }
  return [{ role: 'user', content: input.prompt }];
}
