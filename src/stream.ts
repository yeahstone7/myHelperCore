import { streamText, type ToolResultPart } from 'ai';
import type {
  ConsoleStreamConsumerOptions,
  ModelStepInput,
  ModelStepOutput,
  StreamChunk,
  StreamConsumer,
  TextWriter,
  ToolCallConsumerOptions,
  ToolCallHandler,
  ToolCallInvocation,
} from './type/stream.ts';

/**
 * 单步模型流式 Producer：不传 stopWhen（固定单步），流式产出的全部事件通过 onChunk 交给 Consumer 消费，
 * 消费完毕后返回本步落定结果；若流中发生异常，优先抛出首个真实根因错误。
 */
export async function streamModelStep(input: ModelStepInput): Promise<ModelStepOutput> {
  const { model, instructions, messages, tools, consumer } = input;
  let streamError: unknown;

  // 仅发起单步流式推理：模型产出的所有分片统一交由 consumer 消费
  const result = streamText({
    model,
    instructions,
    messages,
    tools,
    onChunk: ({ chunk }) => consumer.consume(chunk),
    onError: ({ error }) => {
      streamError ??= error;
    },
  });

  // 驱动整条流消费完毕后再汇总本步产物，避免 streamText 以泛化错误掩盖根因
  await result.consumeStream();
  try {
    const [finishReason, text, step, responseMessages] = await Promise.all([
      result.finishReason,
      result.text,
      result.finalStep,
      result.responseMessages,
    ]);
    if (streamError !== undefined) throw streamError;
    return { finishReason, text, step, responseMessages };
  } catch (error) {
    throw streamError ?? error;
  }
}

/**
 * 组合流式消费者：将模型 Producer 产出的每条 StreamChunk 按注册顺序广播给多个下游消费者
 * （例如同时驱动 ConsoleStreamConsumer 展示与 ToolCallConsumer 执行工具）。
 */
export class CompositeStreamConsumer implements StreamConsumer {
  private readonly consumers: readonly StreamConsumer[];

  /** 按传入顺序注册一组下游 StreamConsumer。 */
  constructor(consumers: readonly StreamConsumer[]) {
    this.consumers = consumers;
  }

  /** 将单条流式事件依次分发给所有已注册的消费者。 */
  async consume(chunk: StreamChunk): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.consume(chunk);
    }
  }

  /** 依次冲刷所有已注册的消费者。 */
  async flush(): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.flush?.();
    }
  }
}

/**
 * 工具调用消费者：作为模型输出流的一员，专门消费合法的 `tool-call` 事件、执行对应工具并收集
 * 待回传给下一轮模型的 `ToolResultPart[]`；同时把结果事件转发给可选观察者以便实时打印。
 */
export class ToolCallConsumer implements StreamConsumer {
  private readonly execute: ToolCallHandler;
  private readonly observer?: StreamConsumer;
  private readonly mode: 'sequential' | 'parallel';
  /** 当前轮次尚未被主循环取走的工具执行 Promise 列表（按触发顺序排列）。 */
  private pending: Array<Promise<ToolResultPart>> = [];

  /** 初始化工具调用消费者，绑定工具执行器、可选下游观察者与串/并行执行模式。 */
  constructor(options: ToolCallConsumerOptions) {
    this.execute = options.execute;
    this.observer = options.observer;
    this.mode = options.mode ?? 'sequential';
  }

  /** 消费流式事件：忽略非合法客户端工具调用，其余交由执行器运行并记录结果。 */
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

  /** 等待本轮所有工具调用执行落定，按触发顺序返回待写回消息历史的结果列表并清空暂存。 */
  async drainResults(): Promise<ToolResultPart[]> {
    const tasks = this.pending;
    this.pending = [];
    if (tasks.length === 0) return [];
    return Promise.all(tasks);
  }

  /** 执行单次工具调用、通知下游观察者并封装为 AI SDK 标准的 ToolResultPart。 */
  private async runInvocation(call: ToolCallInvocation): Promise<ToolResultPart> {
    try {
      const output = await this.execute(call);
      await this.observer?.consume({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        output,
      } as StreamChunk);

      return {
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: { type: 'text', value: output },
      };
    } catch (error) {
      const message = formatError(error);
      await this.observer?.consume({
        type: 'tool-error',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        error,
      } as StreamChunk);

      return {
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: { type: 'error-text', value: message },
      };
    }
  }
}

/**
 * 终端流式消费者：按 CLI 输出约定将正文增量（text-delta）实时输出到 stdout，
 * 并将思考过程、工具入参/调用/结果、轮次边界与错误等其余全部流事件打印到 stderr。
 */
export class ConsoleStreamConsumer implements StreamConsumer {
  private readonly stdout: TextWriter;
  private readonly stderr: TextWriter;
  /** 记录当前是否处于无换行追加输出状态及其对应通道，避免不同事件粘连在同一行。 */
  private inlineChannel: 'stdout' | 'stderr' | null = null;
  /** 标记最近一次内联写入是否已以换行符结尾，防止 flush 时多打空行。 */
  private lastInlineEndedWithNewline = true;
  /** 当前已打印的轮次序号（从 1 开始，随 start-step 递增）。 */
  private stepIndex = 0;
  /** 是否已经向 stdout 流式输出过非空正文内容，供 CLI 避免重复打印最终结果。 */
  private emittedText = false;

  /** 初始化终端流式消费者，支持注入自定义输出流便于测试或重定向。 */
  constructor(options: ConsoleStreamConsumerOptions = {}) {
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
  }

  /** 返回本次流式消费期间是否已向 stdout 输出过正文文本。 */
  get hasTextOutput(): boolean {
    return this.emittedText;
  }

  /** 逐条消费并打印流式事件，覆盖 AI SDK TextStreamPart 的全部事件类型。 */
  consume(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'start':
        this.writeLine('[stream] start');
        break;
      case 'start-step': {
        this.stepIndex++;
        this.writeLine(`[step ${this.stepIndex}] start`);
        if (chunk.warnings.length > 0) {
          this.writeLine(`[step ${this.stepIndex} warnings] ${safeJson(chunk.warnings)}`);
        }
        break;
      }
      case 'reasoning-start':
        this.writeLine('[reasoning]');
        break;
      case 'reasoning-delta':
        this.writeInline('stderr', chunk.text);
        break;
      case 'reasoning-end':
        this.endInline();
        break;
      case 'tool-input-start':
        this.writeInline('stderr', `[tool-input:${chunk.toolName}] `);
        break;
      case 'tool-input-delta':
        this.writeInline('stderr', chunk.delta);
        break;
      case 'tool-input-end':
        this.endInline();
        break;
      case 'tool-call':
        this.writeLine(`[tool-call] ${chunk.toolName} ${safeJson(chunk.input)}`);
        break;
      case 'tool-result':
        this.writeLine(`[tool-result] ${chunk.toolName} => ${formatValue(chunk.output)}`);
        break;
      case 'tool-error':
        this.writeLine(`[tool-error] ${chunk.toolName}: ${formatError(chunk.error)}`);
        break;
      case 'tool-output-denied':
        this.writeLine(`[tool-denied] ${chunk.toolName}`);
        break;
      case 'tool-approval-request':
        this.writeLine(
          `[tool-approval-request] ${chunk.toolCall.toolName} (id=${chunk.approvalId})`
        );
        break;
      case 'tool-approval-response':
        this.writeLine(
          `[tool-approval-response] ${chunk.toolCall.toolName} approved=${chunk.approved}`
        );
        break;
      case 'text-start':
        this.writeLine('[text]');
        break;
      case 'text-delta':
        if (chunk.text.length > 0) this.emittedText = true;
        this.writeInline('stdout', chunk.text);
        break;
      case 'text-end':
        this.endInline();
        if (chunk.citations?.length) {
          this.writeLine(`[citations] ${safeJson(chunk.citations)}`);
        }
        break;
      case 'source':
        this.writeLine(`[source] ${safeJson(chunk)}`);
        break;
      case 'file':
      case 'reasoning-file':
        this.writeLine(`[${chunk.type}] mediaType=${chunk.file.mediaType}`);
        break;
      case 'steering-message':
        this.writeLine(`[steering step=${chunk.stepNumber}] ${safeJson(chunk.message)}`);
        break;
      case 'finish-step':
        this.writeLine(
          `[step ${this.stepIndex}] finish reason=${chunk.finishReason} in=${chunk.usage.inputTokens ?? 0} out=${chunk.usage.outputTokens ?? 0}`
        );
        break;
      case 'finish':
        this.writeLine(
          `[stream] finish reason=${chunk.finishReason} totalTokens=${chunk.totalUsage.totalTokens ?? 0}`
        );
        break;
      case 'abort':
        this.writeLine(`[stream] abort${chunk.reason ? `: ${chunk.reason}` : ''}`);
        break;
      case 'error':
        this.writeLine(`[stream-error] ${formatError(chunk.error)}`);
        break;
      case 'ping':
        this.writeLine('[ping]');
        break;
      case 'raw':
        this.writeLine(`[raw] ${safeJson(chunk.rawValue)}`);
        break;
      case 'custom':
        this.writeLine(`[custom:${chunk.kind}] ${safeJson(chunk)}`);
        break;
      default: {
        // 兜底打印未来 SDK 新增的未知 chunk 类型，确保不静默吞掉事件
        const unknownChunk = chunk as { type?: string };
        this.writeLine(`[${unknownChunk.type ?? 'chunk'}] ${safeJson(chunk)}`);
        break;
      }
    }
  }

  /** 冲刷未闭合的内联增量输出，确保流结束后终端光标停在新行。 */
  flush(): void {
    this.endInline();
  }

  /** 向指定通道流式追加增量文本，切换通道前自动补齐上一通道的换行。 */
  private writeInline(channel: 'stdout' | 'stderr', text: string): void {
    if (!text) return;
    if (this.inlineChannel && this.inlineChannel !== channel) {
      this.endInline();
    }

    const writer = channel === 'stdout' ? this.stdout : this.stderr;
    writer.write(text);
    this.inlineChannel = channel;
    this.lastInlineEndedWithNewline = text.endsWith('\n');
  }

  /** 结束当前内联增量输出，若末尾缺少换行则自动补一个换行符。 */
  private endInline(): void {
    if (this.inlineChannel && !this.lastInlineEndedWithNewline) {
      const writer = this.inlineChannel === 'stdout' ? this.stdout : this.stderr;
      writer.write('\n');
    }
    this.inlineChannel = null;
    this.lastInlineEndedWithNewline = true;
  }

  /** 在 stderr 输出一条独立的结构化事件行，输出前先闭合未结束的内联流。 */
  private writeLine(line: string): void {
    this.endInline();
    this.stderr.write(`${line}\n`);
  }
}

/** 安全序列化任意值为单行 JSON 文本，循环引用等异常时退回 String()。 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** 将工具返回值等任意数据格式化为可读文本（字符串原样保留，对象转 JSON）。 */
function formatValue(value: unknown): string {
  return typeof value === 'string' ? value : safeJson(value);
}

/** 将错误对象或未知异常值提取为可读错误消息。 */
function formatError(error: unknown): string {
  return error instanceof Error ? error.message : formatValue(error);
}
