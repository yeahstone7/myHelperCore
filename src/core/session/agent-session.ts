import type { ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentProducer,
  AgentPromptInput,
  AgentRunResult,
  AgentSession,
  EventBus,
  StreamConsumer,
  Unsubscribe,
} from '../contract/index.ts';
import type { AgentSessionRuntimeOptions, QueuedSessionRun } from './type/session.ts';

/**
 * 事件驱动的长驻会话运行时（大循环实现）：
 * 订阅 EventBus 上的 `user.message` 外部输入事件，通过 FIFO 串行队列依次驱动生产层小循环，
 * 跨多轮大循环持续保留 SnippetContext、沙箱与特性状态，直至 close() 统一收尾释放。
 */
export class AgentSessionRuntime implements AgentSession {
  readonly bus: EventBus;
  readonly context: AgentContext;
  private readonly consumer: StreamConsumer;
  private readonly producer: AgentProducer;
  private readonly onClose?: () => Promise<void> | void;
  private readonly onRunError?: (error: unknown) => void;
  private readonly unsubscribeTrigger: Unsubscribe;

  /** 等待与 user.message 事件配对的 send() 调用句柄队列。 */
  private readonly pendingSendWaiters: QueuedSessionRun[] = [];
  /** 待串行执行的大循环任务队列（保证同一时刻最多只运行一个小循环）。 */
  private readonly queue: QueuedSessionRun[] = [];
  /** 非 send() 路径且未配置 onRunError 时暂存的异常，交由 whenIdle() 抛出。 */
  private readonly unhandledErrors: unknown[] = [];

  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private runCount = 0;
  private totalSteps = 0;
  private totalTokens = 0;
  private lastFinishReason = 'other';

  /** 绑定会话四层组件并订阅 `user.message` 外部触发事件，启动长驻大循环监听。 */
  constructor(options: AgentSessionRuntimeOptions) {
    this.bus = options.bus;
    this.context = options.context;
    this.consumer = options.consumer;
    this.producer = options.producer;
    this.onClose = options.onClose;
    this.onRunError = options.onRunError;

    this.unsubscribeTrigger = this.bus.on('user.message', () => {
      this.enqueueRun();
    });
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
    const waiter: QueuedSessionRun = { resolve: resolveRun, reject: rejectRun };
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

  /** 等待当前队列中所有由外部事件触发的大循环轮次全部串行执行完毕。 */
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
    const waiter = this.pendingSendWaiters.shift() ?? {};
    this.queue.push(waiter);

    // 延后一个微任务启动排空，保证触发本次大循环的 user.message 先在事件总线完成全员派发
    if (!this.draining) {
      this.draining = true;
      this.drainPromise = Promise.resolve().then(() => this.drainQueue());
    }
  }

  /** 按 FIFO 顺序逐个执行队列中的大循环任务，避免并发驱动生产层造成上下文错乱。 */
  private async drainQueue(): Promise<void> {
    try {
      while (this.queue.length > 0 && !this.closed) {
        const nextRun = this.queue.shift()!;
        await this.executeQueuedRun(nextRun);
      }
    } finally {
      this.draining = false;
    }
  }

  /** 驱动单次生产小循环、冲刷当轮输出、累计会话级指标并兑现对应调用方 Promise。 */
  private async executeQueuedRun(run: QueuedSessionRun): Promise<void> {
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

  /** 执行会话关闭的完整收尾步骤：取消未启动任务、等在途完成、发 session.ended 并释放消费端与订阅。 */
  private async performClose(): Promise<void> {
    this.closed = true;
    this.unsubscribeTrigger();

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
