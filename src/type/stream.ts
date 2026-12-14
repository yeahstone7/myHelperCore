import type { LanguageModel, ModelMessage, StepResult, TextStreamPart, ToolSet } from 'ai';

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

/** 消费单次合法工具调用并返回结果文本的执行器签名。 */
export type ToolCallHandler = (call: ToolCallInvocation) => Promise<string> | string;

/** ToolCallConsumer 的构造配置。 */
export interface ToolCallConsumerOptions {
  /** 实际执行合法工具调用的处理器。 */
  execute: ToolCallHandler;
  /** 可选：将工具执行后生成的 tool-result / tool-error 事件转发给下游观察者（如 ConsoleStreamConsumer）。 */
  observer?: StreamConsumer;
  /** 同轮多工具调用的执行方式：sequential 在 onChunk 内按序落定，parallel 并发启动并在 drainResults 统一收集。 */
  mode?: 'sequential' | 'parallel';
}

/** 单步模型流式推理（纯 Producer）的入参。 */
export interface ModelStepInput {
  model: LanguageModel;
  instructions: string;
  messages: ModelMessage[];
  tools: ToolSet;
  consumer: StreamConsumer;
}

/** 单步模型流式推理的落定结果，供显式 AgentLoop 统计与续接下一轮消息。 */
export interface ModelStepOutput {
  finishReason: string;
  text: string;
  step: StepResult<ToolSet>;
  /** 本步生成的 assistant 消息（及 SDK 拦截非法工具调用时附带的 tool 错误消息）。 */
  responseMessages: ModelMessage[];
}

/**
 * 流式事件消费者契约：在 streamText 的 onChunk 中逐条接收并消费模型产出的流式事件。
 * 采用 TypeScript 习惯的 interface 抽象，调用方既可编写类 implements 本接口，也可直接传轻量对象字面量。
 */
export interface StreamConsumer {
  /** 消费单条流式事件；返回 Promise 时流会等待该次消费完成后再处理下一条。 */
  consume(chunk: StreamChunk): void | PromiseLike<void>;
  /** 可选：整条流结束后冲刷未闭合的换行或释放消费者内部状态。 */
  flush?(): void | PromiseLike<void>;
}
