import type { TextStreamPart, ToolResultPart, ToolSet } from 'ai';

/** 单条流式输出事件，覆盖思考增量、正文增量、工具输入/调用/结果、轮次起止与错误等全部 chunk 类型。 */
export type StreamChunk = TextStreamPart<ToolSet>;

/** 最小可写流接口，便于向 ConsoleStreamConsumer 注入 stdout/stderr 或测试内存缓冲。 */
export interface TextWriter {
  write(chunk: string): unknown;
}

/** ConsoleStreamConsumer 的构造配置。 */
export interface ConsoleStreamConsumerOptions {
  /** 正文增量（text-delta）输出目标，默认 process.stdout。 */
  stdout?: TextWriter;
  /** 思考、工具输入/调用/结果、轮次与错误等过程事件输出目标，默认 process.stderr。 */
  stderr?: TextWriter;
}

/** 单次由模型产出、经 SDK 参数校验通过的合法工具调用描述。 */
export interface ToolCallInvocation {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/** 单次工具处理器执行后的结构化返回值。 */
export interface ToolExecutionOutcome {
  /** 回传给模型的工具结果文本。 */
  output: string;
  /** 工具业务语义是否成功（默认 true；如脚本非零退出或执行异常时为 false）。 */
  ok?: boolean;
  /** 失败时的简要错误说明。 */
  error?: string;
  /** 可选自定义耗时（毫秒）；省略时由 ToolCallConsumer 自动计时。 */
  durationMs?: number;
  /** 可选：该次调用关联的底层宿主原语或领域工具计数分布。 */
  innerCalls?: Record<string, number>;
}

/** 消费单次合法工具调用并返回结构化执行结果的函数签名。 */
export type ToolCallHandler = (
  call: ToolCallInvocation
) => Promise<ToolExecutionOutcome> | ToolExecutionOutcome;

/** 单次工具执行落定后的完整记录，同时携带回写模型的结果分片与供生产层统计的指标。 */
export interface ToolExecutionRecord {
  resultPart: ToolResultPart;
  toolName: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** 该次调用关联的底层宿主原语或领域工具计数分布。 */
  innerCalls?: Record<string, number>;
}

/** ToolCallConsumer 的构造配置。 */
export interface ToolCallConsumerOptions {
  /** 实际执行合法工具调用的处理器。 */
  execute: ToolCallHandler;
  /** 可选：将工具执行后生成的 tool-result / tool-error 事件转发给下游观察者（如 ConsoleStreamConsumer）。 */
  observer?: StreamConsumer;
  /** 同轮多工具调用的执行方式：sequential 在 onChunk 内按序落定，parallel 并发启动并在 drainToolResults 统一收齐。 */
  mode?: 'sequential' | 'parallel';
}

/**
 * 消费层契约：统一消费生产线吐出的全部模型输出分片。
 * 展示型消费者只需实现 consume（及可选 flush）；执行型消费者额外实现 drainToolResults 将本步结果交回生产线。
 */
export interface StreamConsumer {
  /** 消费单条流式事件；返回 Promise 时生产线会等待本次消费完成后再推送下一条。 */
  consume(chunk: StreamChunk): void | PromiseLike<void>;
  /** 可选：单步结束后由生产线取回消费层在本步产出的工具执行记录。 */
  drainToolResults?(): Promise<ToolExecutionRecord[]> | ToolExecutionRecord[];
  /** 可选：整条会话结束后冲刷未闭合的换行或释放消费者内部状态。 */
  flush?(): void | PromiseLike<void>;
}
