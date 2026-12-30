import type {
  EventEmitter,
  StreamChunk,
  StreamConsumer,
  ToolCallHandler,
  ToolCallInvocation,
  ToolExecutionRecord,
} from '../contract/index.ts';
import type { ToolCallConsumerOptions } from './type/consumer.ts';

/**
 * 工具调用消费者：消费模型流中合法的 `tool-call` 事件，调用处理器执行并统一计时、捕获异常、
 * 向观察者转发 `tool-result`/`tool-error`，并将落定结果通过 EventEmitter 发射为 `tool.completed` 领域事件。
 */
export class ToolCallConsumer implements StreamConsumer {
  private readonly execute: ToolCallHandler;
  private readonly emitter: EventEmitter;
  private readonly observer?: StreamConsumer;
  private readonly mode: 'sequential' | 'parallel';
  /** 并行模式下本轮尚未按触发顺序发射 tool.completed 的执行任务列表。 */
  private pending: Array<Promise<ToolExecutionRecord>> = [];
  /** 当前推理轮次编号（从 0 开始，优先由 beginStep 显式同步，兼容独立使用时的 start-step 自增）。 */
  private currentStep = -1;
  private explicitStepSynced = false;
  /** 本轮推理关联的外部急停取消信号。 */
  private currentSignal?: AbortSignal;

  /** 初始化工具调用消费者，绑定执行处理器、事件发射端、可选下游观察者与串/并行模式。 */
  constructor(options: ToolCallConsumerOptions) {
    this.execute = options.execute;
    this.emitter = options.emitter;
    this.observer = options.observer;
    this.mode = options.mode ?? 'sequential';
  }

  /** 在每轮推理开始前显式同步生产层分配的全局轮次号与急停信号，避免异常中断导致轮次号漂移。 */
  beginStep(step: number, signal?: AbortSignal): void {
    this.currentStep = step;
    this.currentSignal = signal;
    this.explicitStepSynced = true;
  }

  /** 消费流式事件：追踪轮次边界并执行合法客户端工具调用；已急停时跳过工具启动与事件发射。 */
  async consume(chunk: StreamChunk): Promise<void> {
    if (chunk.type === 'start-step') {
      if (!this.explicitStepSynced) this.currentStep++;
      this.explicitStepSynced = false;
      return;
    }
    if (chunk.type !== 'tool-call' || chunk.invalid || chunk.providerExecuted) return;
    if (this.currentSignal?.aborted) return;

    const invocation: ToolCallInvocation = {
      toolCallId: chunk.toolCallId,
      toolName: chunk.toolName,
      input: chunk.input,
    };

    if (this.mode === 'sequential') {
      const record = await this.runInvocation(invocation);
      if (!this.currentSignal?.aborted) {
        await this.emitToolCompleted(Math.max(0, this.currentStep), record);
      }
      return;
    }

    this.pending.push(this.runInvocation(invocation));
  }

  /** 等待本轮并行工具调用全部落定，未中止时严格按原始触发顺序发射 tool.completed 领域事件。 */
  async settleStep(step: number): Promise<void> {
    if (this.pending.length === 0) return;

    const tasks = this.pending;
    this.pending = [];
    const records = await Promise.all(tasks);
    if (this.currentSignal?.aborted) return;

    for (const record of records) {
      await this.emitToolCompleted(step, record);
    }
  }

  /** 执行单次工具调用、自动计时、通知下游观察者并封装为 ToolExecutionRecord。 */
  private async runInvocation(call: ToolCallInvocation): Promise<ToolExecutionRecord> {
    const t0 = performance.now();

    try {
      const outcome = await this.execute(call, this.currentSignal);
      const durationMs = outcome.durationMs ?? Math.round(performance.now() - t0);
      const ok = outcome.ok ?? true;

      // 转发 tool-result 给下游观察者（如 ConsoleStreamConsumer），便于终端实时展示
      await this.observer?.consume({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        output: outcome.output,
      } as StreamChunk);

      return {
        resultPart: {
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: { type: 'text', value: outcome.output },
        },
        toolName: call.toolName,
        durationMs,
        ok,
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.innerCalls ? { innerCalls: outcome.innerCalls } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - t0);
      const message = error instanceof Error ? error.message : String(error);

      // 未被处理器内部兜底的异常统一转为 tool-error 事件通知观察者并回传模型
      await this.observer?.consume({
        type: 'tool-error',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        error,
      } as StreamChunk);

      return {
        resultPart: {
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: { type: 'error-text', value: message },
        },
        toolName: call.toolName,
        durationMs,
        ok: false,
        error: message,
      };
    }
  }

  /** 向事件源发射标准 tool.completed 领域事件，交由上下文层与指标统计订阅消费。 */
  private emitToolCompleted(step: number, record: ToolExecutionRecord): Promise<void> {
    return this.emitter.emit({
      type: 'tool.completed',
      source: 'consumer',
      step,
      timestamp: Date.now(),
      payload: { record },
    });
  }
}
