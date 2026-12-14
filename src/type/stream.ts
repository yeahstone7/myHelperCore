import type { TextStreamPart, ToolSet } from 'ai';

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

/**
 * 流式事件消费者契约：在 streamText 的 onChunk 中逐条接收并消费流式事件。
 * 采用 TypeScript 习惯的 interface 抽象，调用方既可编写类 implements 本接口，也可直接传轻量对象字面量。
 */
export interface StreamConsumer {
  /** 消费单条流式事件；返回 Promise 时流会等待该次消费完成后再处理下一条。 */
  consume(chunk: StreamChunk): void | PromiseLike<void>;
  /** 可选：整条流结束后冲刷未闭合的换行或释放消费者内部状态。 */
  flush?(): void | PromiseLike<void>;
}
