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
  /** 可选：触发无损落盘与索引卡片的 UTF-8 字节阈值，默认 10 KiB（10240）。 */
  outputOffloadBytes?: number;
  /** 可选：超长输出落盘根目录（默认全局 `~/.myhelper/tool-outputs`；相对路径基于 cwd 解析）。 */
  outputOffloadDir?: string;
}

/** 超长输出落盘与索引卡片构造入参。 */
export interface OutputOffloadOptions {
  cwd: string;
  /** 本场会话的唯一短标识，用于隔离并发会话的落盘子目录。 */
  sessionTag: string;
  /** 触发该输出的推理轮次编号。 */
  step: number;
  /** 本场会话内的 `run_js` 递增调用序号。 */
  callSeq: number;
  /** 沙箱返回的原始完整输出文本。 */
  output: string;
  /** 超过该 UTF-8 字节数即触发外置落盘，默认 10 KiB（10240）。 */
  thresholdBytes?: number;
  /** 落盘根目录（默认全局 `~/.myhelper/tool-outputs`；相对路径基于 cwd 解析）。 */
  baseDir?: string;
  /** 头尾预览各自最多展示的行数，默认 25 行。 */
  previewLines?: number;
  /** 头尾预览各自最多占用的 UTF-8 字节数，默认 2 KiB。 */
  previewSideBytes?: number;
}

/** 超长输出外置处理结果。 */
export interface OutputOffloadResult {
  /** 是否触发了超长外置落盘与索引卡片替换。 */
  offloaded: boolean;
  /** 返回给模型的文本（未超限时为原输出，超限时为结构化索引卡片）。 */
  text: string;
  /** 若成功写盘，返回落盘文件的绝对路径。 */
  filePath?: string;
  /** 原始输出的 UTF-8 总字节数。 */
  totalBytes: number;
  /** 原始输出的总行数。 */
  totalLines: number;
}
