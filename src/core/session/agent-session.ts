import type { ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentProducer,
  AgentPromptInput,
  AgentRunResult,
  AgentSession,
  CompactionProducer,
  CompactionResult,
  EventBus,
  ModelStepCompletedEvent,
  StreamConsumer,
  Unsubscribe,
} from '../contract/index.ts';
import type {
  AgentSessionRuntimeOptions,
  QueuedCompactTask,
  QueuedRunTask,
  QueuedSessionTask,
} from './type/session.ts';

const DEFAULT_CONTEXT_WINDOW = 131_072;
const DEFAULT_RESERVE_TOKENS = 16_384;

/**
 * 事件驱动的长驻会话运行时（大循环实现）：
 * 订阅 EventBus 上的 `user.message` 外部输入事件，通过 FIFO 串行队列依次驱动生产层小循环与手动压缩，
 * 并在 `model.step.completed` 同步屏障内按高水位阈值自动触发 Cache-Safe Fork 上下文压缩。
 */
export class AgentSessionRuntime implements AgentSession {
  readonly bus: EventBus;
  readonly context: AgentContext;
  private readonly consumer: StreamConsumer;
  private readonly producer: AgentProducer;
  private readonly compactor?: CompactionProducer;
  /** 自动触发压缩的输入 Token 高水位阈值；未启用自动压缩时为 null。 */
  private readonly autoCompactTriggerTokens: number | null;
  private readonly onClose?: () => Promise<void> | void;
  private readonly onRunError?: (error: unknown) => void;
  private readonly unsubscribeTrigger: Unsubscribe;
  private readonly unsubscribeCompaction: Unsubscribe;

  /** 等待与 user.message 事件配对的 send() 调用句柄队列。 */
  private readonly pendingSendWaiters: QueuedRunTask[] = [];
  /** 待串行执行的大循环任务队列（推理小循环与手动压缩严格互斥串行）。 */
  private readonly queue: QueuedSessionTask[] = [];
  /** 非 send() 路径且未配置 onRunError 时暂存的异常，交由 whenIdle() 抛出。 */
  private readonly unhandledErrors: unknown[] = [];

  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private compacting = false;
  private lastInputTokens = 0;
  private lastAutoCompactedStep = -1;

  private runCount = 0;
  private totalSteps = 0;
  private totalTokens = 0;
  private lastFinishReason = 'other';

  /** 绑定会话四层组件与可选压缩器，订阅 `user.message` 触发大循环并监听每步 Token 用量。 */
  constructor(options: AgentSessionRuntimeOptions) {
    this.bus = options.bus;
    this.context = options.context;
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

    this.unsubscribeTrigger = this.bus.on('user.message', () => {
      this.enqueueRun();
    });
    this.unsubscribeCompaction = this.bus.on('model.step.completed', (event) =>
      this.onModelStepCompleted(event)
    );
  }

  /**
   * 公开入口：向事件总线发射 `user.message` 外部事件，并等待该事件驱动的小循环执行完毕返回结果。
   * 主流程：校验未关闭 -> 注册等待句柄 -> emit(user.message) -> 等待串行队列执行完毕。
   */
  async send(input: AgentPromptInput): Promise<AgentRunResult> {
    if (this.closed) {
      throw new Error('AgentSession is already closed');
    }

    let resolveRun!: (result: AgentRunResult) => void;
    let rejectRun!: (error: unknown) => void;
    const runPromise = new Promise<AgentRunResult>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });
    const waiter: QueuedRunTask = { kind: 'run', resolve: resolveRun, reject: rejectRun };
    this.pendingSendWaiters.push(waiter);

    try {
      await this.bus.emit({
        type: 'user.message',
        source: 'user',
        timestamp: Date.now(),
        payload: { messages: normalizeMessages(input) },
      });
    } catch (error) {
      const idx = this.pendingSendWaiters.indexOf(waiter);
      if (idx >= 0) this.pendingSendWaiters.splice(idx, 1);
      throw error;
    }

    return runPromise;
  }

  /** 公开入口：手动触发一次上下文压缩（与推理小循环共享 FIFO 串行队列，保证无并发冲突）。 */
  compact(focus?: string): Promise<CompactionResult> {
    if (this.closed) {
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

  /** 等待当前队列中所有由外部事件或手动压缩触发的任务全部串行执行完毕。 */
  async whenIdle(): Promise<void> {
    while (this.draining || this.queue.length > 0) {
      await this.drainPromise;
    }
    if (this.unhandledErrors.length > 0) {
      throw this.unhandledErrors.shift();
    }
  }

  /** 幂等关闭整场会话：停止接收新触发、等待在途轮次、发射 session.ended 并释放全部资源。 */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.performClose();
    }
    return this.closePromise;
  }

  /** 将收到的外部触发事件压入串行任务队列，并在微任务后启动队列排空泵。 */
  private enqueueRun(): void {
    if (this.closed) return;
    const waiter = this.pendingSendWaiters.shift() ?? { kind: 'run' as const };
    this.queue.push(waiter);
    this.scheduleDrain();
  }

  /** 延后一个微任务启动队列排空泵，确保触发事件先在事件总线完成全员派发。 */
  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    this.drainPromise = Promise.resolve().then(() => this.drainQueue());
  }

  /** 按 FIFO 顺序逐个执行队列中的推理与手动压缩任务，避免并发驱动上下文造成错乱。 */
  private async drainQueue(): Promise<void> {
    try {
      while (this.queue.length > 0 && !this.closed) {
        const nextTask = this.queue.shift()!;
        if (nextTask.kind === 'run') {
          await this.executeQueuedRun(nextTask);
        } else {
          await this.executeQueuedCompact(nextTask);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** 驱动单次生产小循环、冲刷当轮输出、累计会话级指标并兑现对应调用方 Promise。 */
  private async executeQueuedRun(run: QueuedRunTask): Promise<void> {
    try {
      const result = await this.producer.produce(this.context, this.consumer, this.bus);
      await this.consumer.flush?.();

      this.runCount += 1;
      this.totalSteps += result.stepCount;
      this.totalTokens += result.totalTokens;
      this.lastFinishReason = result.finalFinishReason;
      run.resolve?.(result);
    } catch (error) {
      await this.consumer.flush?.();
      if (run.reject) {
        run.reject(error);
      } else if (this.onRunError) {
        this.onRunError(error);
      } else {
        this.unhandledErrors.push(error);
      }
    }
  }

  /** 执行队列中的单次手动上下文压缩任务并兑现 Promise。 */
  private async executeQueuedCompact(task: QueuedCompactTask): Promise<void> {
    if (!this.compactor) {
      task.reject(new Error('Compaction is not configured for this session'));
      return;
    }

    this.compacting = true;
    try {
      const result = await this.compactor.compact(this.context, this.bus, {
        reason: 'manual',
        focus: task.focus,
        beforeInputTokens: this.lastInputTokens,
      });
      this.recordCompactionTokens(result);
      task.resolve(result);
    } catch (error) {
      task.reject(error);
    } finally {
      this.compacting = false;
    }
  }

  /** 监听单步推理完成事件：刷新最新输入 Token 数并在超过高水位阈值时趁热触发同步屏障压缩。 */
  private async onModelStepCompleted(event: ModelStepCompletedEvent): Promise<void> {
    const inputTokens = event.payload.usage.inputTokens ?? 0;
    this.lastInputTokens = inputTokens;

    if (
      !this.compactor ||
      this.autoCompactTriggerTokens === null ||
      this.closed ||
      this.compacting ||
      this.lastAutoCompactedStep === event.step ||
      inputTokens < this.autoCompactTriggerTokens
    ) {
      return;
    }

    // 在 model.step.completed 同步屏障内执行 Fork 压缩，确保下一轮推理立即使用重建后的干净基线
    this.compacting = true;
    this.lastAutoCompactedStep = event.step;
    try {
      const result = await this.compactor.compact(this.context, this.bus, {
        reason: 'threshold',
        beforeInputTokens: inputTokens,
        step: event.step,
      });
      this.recordCompactionTokens(result);
    } finally {
      this.compacting = false;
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

  /** 执行会话关闭的完整收尾步骤：取消未启动任务、等在途完成、发 session.ended 并释放消费端与订阅。 */
  private async performClose(): Promise<void> {
    this.closed = true;
    this.unsubscribeTrigger();
    this.unsubscribeCompaction();

    // 拒绝尚未开始排队的调用并等待当前正在运行的小循环自然结束
    while (this.queue.length > 0) {
      this.queue.shift()?.reject?.(new Error('AgentSession closed before run started'));
    }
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
