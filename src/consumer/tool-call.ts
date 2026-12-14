import type {
  StreamChunk,
  StreamConsumer,
  ToolCallHandler,
  ToolCallInvocation,
  ToolExecutionRecord,
} from '../contract/consumer.ts';
import type { ToolCallConsumerOptions } from './type/consumer.ts';

/**
 * 工具调用消费者：专门消费模型流中合法的 `tool-call` 事件，调用注入处理器执行并统一计时、捕获异常、
 * 向观察者转发 `tool-result`/`tool-error`，并在本步结束时通过 `drainToolResults()` 交回完整执行记录。
 */
export class ToolCallConsumer implements StreamConsumer {
  private readonly execute: ToolCallHandler;
  private readonly observer?: StreamConsumer;
  private readonly mode: 'sequential' | 'parallel';
  /** 当前轮次尚未被生产层取走的工具执行 Promise 列表（按触发顺序排列）。 */
  private pending: Array<Promise<ToolExecutionRecord>> = [];

  /** 初始化工具调用消费者，绑定执行处理器、可选下游观察者与串/并行模式。 */
  constructor(options: ToolCallConsumerOptions) {
    this.execute = options.execute;
    this.observer = options.observer;
    this.mode = options.mode ?? 'sequential';
  }

  /** 消费流式事件：忽略非合法客户端工具调用，其余交由执行器运行并暂存执行任务。 */
  async consume(chunk: StreamChunk): Promise<void> {
    if (chunk.type !== 'tool-call' || chunk.invalid || chunk.providerExecuted) return;

    const invocation: ToolCallInvocation = {
      toolCallId: chunk.toolCallId,
      toolName: chunk.toolName,
      input: chunk.input,
    };
    const task = this.runInvocation(invocation);
    this.pending.push(task);

    if (this.mode === 'sequential') {
      await task;
    }
  }

  /** 等待本步所有工具调用执行落定，按触发顺序返回执行记录并清空当前轮次暂存。 */
  async drainToolResults(): Promise<ToolExecutionRecord[]> {
    const tasks = this.pending;
    this.pending = [];
    if (tasks.length === 0) return [];
    return Promise.all(tasks);
  }

  /** 执行单次工具调用、自动计时、通知下游观察者并封装为 ToolExecutionRecord。 */
  private async runInvocation(call: ToolCallInvocation): Promise<ToolExecutionRecord> {
    const t0 = performance.now();

    try {
      const outcome = await this.execute(call);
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
}
