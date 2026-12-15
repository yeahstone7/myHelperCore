import type {
  DomainToolSpec,
  EventEmitter,
  StreamConsumer,
  ToolCallHandler,
} from '../../contract/index.ts';

/** 最小可写流接口，便于向 ConsoleStreamConsumer 注入 stdout/stderr 或测试内存缓冲。 */
export interface TextWriter {
  write(chunk: string): unknown;
}

/** ConsoleStreamConsumer 具体实现的构造配置。 */
export interface ConsoleStreamConsumerOptions {
  /** 正文增量（text-delta）输出目标，默认 process.stdout。 */
  stdout?: TextWriter;
  /** 思考、工具输入/调用/结果、轮次与错误等过程事件输出目标，默认 process.stderr。 */
  stderr?: TextWriter;
}

/** ToolCallConsumer 具体实现的构造配置。 */
export interface ToolCallConsumerOptions {
  /** 实际执行合法工具调用的处理器。 */
  execute: ToolCallHandler;
  /** 事件发射端：每次工具调用完成后向事件源发射带 Schema 校验的 tool.completed 事件。 */
  emitter: EventEmitter;
  /** 可选：将工具执行后生成的 tool-result / tool-error 事件转发给下游观察者（如 ConsoleStreamConsumer）。 */
  observer?: StreamConsumer;
  /** 同轮多工具调用的执行方式：sequential 在 onChunk 内按序发射，parallel 并发执行并在 settleStep 按触发顺序发射。 */
  mode?: 'sequential' | 'parallel';
}

/** RunJsConsumer 具体实现的构造配置。 */
export interface RunJsConsumerOptions {
  cwd: string;
  /** 事件发射端：供内部 ToolCallConsumer 发射 tool.completed 等领域事件。 */
  emitter: EventEmitter;
  /** 可选：注入 QuickJS 沙箱通过 tools.list / tools.call 访问的外部/领域工具列表。 */
  extraTools?: DomainToolSpec[];
  /** 可选：将工具执行后生成的 tool-result / tool-error 事件转发给下游观察者。 */
  observer?: StreamConsumer;
}
