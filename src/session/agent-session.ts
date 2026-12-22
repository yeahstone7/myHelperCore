import type { ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentPromptInput,
  AgentRunResult,
  AgentRuntime,
  CompactionResult,
  EventBus,
  ModelDescriptor,
  Unsubscribe,
} from '../core/contract/index.ts';
import { registerSessionEventValidators } from './schema.ts';
import type {
  AgentSession,
  AgentSessionRuntimeOptions,
  AgentSessionState,
  QueuedCompactTask,
  QueuedRunTask,
  QueuedSessionTask,
  RunWaiter,
  SendMessageOptions,
} from './type/session.ts';

/**
 * 交互式多轮会话运行时（组合持有底层 `AgentRuntime`，内置 5 态显式状态机）：
 * - 显式维护 `idle | running | compacting | aborting | closed` 互斥状态；
 * - 按 `followUp`（忙完排队）、`steer`（步间插话转向）、`interrupt`（急停重开）分流消息；
 * - 推理、手动/自动压缩与资源释放统一委托给持有的 `AgentRuntime`，自身只负责调度状态机与 `session.*` 生命周期事件。
 */
export class AgentSessionRuntime implements AgentSession {
  private readonly runtime: AgentRuntime;
  private readonly onRunError?: (error: unknown) => void;
  private readonly unsubscribeTrigger: Unsubscribe;
  private readonly unsubscribeAutoCompaction?: Unsubscribe;

  /** 待串行执行的大循环任务队列（推理小循环与手动压缩严格互斥串行）。 */
  private readonly queue: QueuedSessionTask[] = [];
  /** 非 send() 路径且未配置 onRunError 时暂存的异常，交由 whenIdle() 抛出。 */
  private readonly unhandledErrors: unknown[] = [];
  /** 在途轮内自动压缩期间暂存的 steer 插话消息，等压缩 rebaseline 落定后立刻注入。 */
  private pendingMidRunSteers: ModelMessage[][] = [];

  private _state: AgentSessionState = 'idle';
  private stateBeforeAutoCompact: AgentSessionState = 'running';
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  /** 当前正在执行的推理或压缩任务的取消控制器。 */
  private currentAbortController: AbortController | null = null;
  /** 绑定到当前在途大循环的全部调用方等待句柄（首条发送 + 步间 steer）。 */
  private activeRunWaiters: RunWaiter[] | null = null;
  /** 内部受控发射 user.message 时的重入深度计数，避免外部事件监听器重复入队。 */
  private internalEmitDepth = 0;

  private runCount = 0;
  private totalSteps = 0;
  private totalTokens = 0;
  private lastFinishReason = 'other';

  /** 绑定底层 AgentRuntime、注册会话扩展事件校验器，并接入外部 `user.message` 与自动压缩状态钩子。 */
  constructor(options: AgentSessionRuntimeOptions) {
    this.runtime = options.runtime;
    this.onRunError = options.onRunError;

    registerSessionEventValidators(this.runtime.bus);

    if (this.runtime.initialStats) {
      this.runCount = this.runtime.initialStats.runCount;
      this.totalSteps = this.runtime.initialStats.totalSteps;
      this.totalTokens = this.runtime.initialStats.totalTokens;
      this.lastFinishReason = this.runtime.initialStats.lastFinishReason;
    }

    this.unsubscribeTrigger = this.runtime.bus.on('user.message', () => {
      this.onExternalUserMessage();
    });

    this.unsubscribeAutoCompaction = this.runtime.onAutoCompaction?.({
      shouldRun: () =>
        this._state !== 'closed' &&
        this._state !== 'compacting' &&
        this._state !== 'aborting' &&
        !this.currentAbortController?.signal.aborted,
      onStart: () => {
        this.stateBeforeAutoCompact = this._state;
        this._state = 'compacting';
      },
      onEnd: async (result) => {
        if (result) {
          this.recordCompactionTokens(result);
        }
        if (this._state !== 'closed') {
          this._state = this.currentAbortController?.signal.aborted
            ? 'aborting'
            : this.stateBeforeAutoCompact;
        }
        if (this._state === 'running' && this.pendingMidRunSteers.length > 0) {
          const queuedSteers = this.pendingMidRunSteers;
          this.pendingMidRunSteers = [];
          for (const steerMessages of queuedSteers) {
            await this.emitInternalUserMessage(steerMessages);
          }
        }
      },
    });
  }

  /** 透传底层执行容器共享的事件总线。 */
  get bus(): EventBus {
    return this.runtime.bus;
  }

  /** 透传底层执行容器维护的上下文实例。 */
  get context(): AgentContext {
    return this.runtime.context;
  }

  /** 透传底层执行容器当前绑定的标准模型元数据快照。 */
  get model(): ModelDescriptor | undefined {
    return this.runtime.model;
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
        await this.emitInternalUserMessage(messages);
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
    if (!this.runtime.hasCompactor) {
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

  /** 幂等关闭整场会话：急停在途任务、等待退出、发射 session.ended 并关闭底层 AgentRuntime。 */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.performClose();
    }
    return this.closePromise;
  }

  /** 响应外部直接向 EventBus 发射的 `user.message`（跳过内部受控发射避免重复入队）。 */
  private onExternalUserMessage(): void {
    if (this.internalEmitDepth > 0 || this._state === 'closed') return;

    this.queue.push({ kind: 'run' });
    this.scheduleDrain();
  }

  /** 受控向 EventBus 发射 `user.message`（不触发自身外部入队监听器）。 */
  private async emitInternalUserMessage(messages: ModelMessage[]): Promise<void> {
    this.internalEmitDepth += 1;
    try {
      await this.runtime.bus.emit({
        type: 'user.message',
        source: 'user',
        timestamp: Date.now(),
        payload: { messages },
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

  /** 委托底层 AgentRuntime 驱动单次推理小循环，绑定急停信号、累计统计并兑现等待句柄。 */
  private async executeQueuedRun(run: QueuedRunTask): Promise<void> {
    const waiters: RunWaiter[] = [run];
    const controller = new AbortController();
    this.activeRunWaiters = waiters;
    this.currentAbortController = controller;
    this.pendingMidRunSteers = [];
    this._state = 'running';

    try {
      if (run.inputMessages) {
        await this.emitInternalUserMessage(run.inputMessages);
      }

      const result = await this.runtime.run({ signal: controller.signal });

      this.runCount += 1;
      this.totalSteps += result.stepCount;
      this.totalTokens += result.totalTokens;
      this.lastFinishReason = result.finalFinishReason;
      for (const waiter of waiters) {
        waiter.resolve?.(result);
      }
    } catch (error) {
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

  /** 委托底层 AgentRuntime 执行队列中的单次手动上下文压缩任务（支持 abort 急停）。 */
  private async executeQueuedCompact(task: QueuedCompactTask): Promise<void> {
    if (!this.runtime.hasCompactor) {
      task.reject(new Error('Compaction is not configured for this session'));
      return;
    }

    const controller = new AbortController();
    this.currentAbortController = controller;
    this._state = 'compacting';

    try {
      const result = await this.runtime.compact({
        focus: task.focus,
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

  /** 将压缩调用消耗的 Token 计入整场会话累计用量。 */
  private recordCompactionTokens(result: CompactionResult): void {
    if (!result.compacted) return;
    const inTok = result.usage?.inputTokens ?? 0;
    const outTok = result.usage?.outputTokens ?? 0;
    this.totalTokens += inTok + outTok;
  }

  /** 执行会话关闭的完整收尾步骤：先急停在途任务、清空队列、等退出后发 session.ended 并关闭底层运行时。 */
  private async performClose(): Promise<void> {
    this._state = 'closed';
    this.unsubscribeTrigger();
    this.unsubscribeAutoCompaction?.();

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
      await this.runtime.bus.emit({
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
      await this.runtime.close();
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
