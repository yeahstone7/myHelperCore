import type { TextStreamPart, ToolResultPart, ToolSet } from 'ai';

/** 单条流式输出事件，覆盖思考增量、正文增量、工具输入/调用/结果、轮次起止与错误等全部 chunk 类型。 */
export type StreamChunk = TextStreamPart<ToolSet>;

/** 单次由模型产出、经参数校验通过的合法工具调用描述。 */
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
  /** 可选自定义耗时（毫秒）；省略时由工具消费端自动计时。 */
  durationMs?: number;
  /** 可选：该次调用关联的底层宿主原语或领域工具计数分布。 */
  innerCalls?: Record<string, number>;
}

/** 消费单次合法工具调用并返回结构化执行结果的函数签名。 */
export type ToolCallHandler = (
  call: ToolCallInvocation
) => Promise<ToolExecutionOutcome> | ToolExecutionOutcome;

/** 单次工具执行落定后的完整记录，同时携带回写模型的结果分片与供生产层汇总的指标。 */
export interface ToolExecutionRecord {
  resultPart: ToolResultPart;
  toolName: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** 该次调用关联的底层宿主原语或领域工具计数分布。 */
  innerCalls?: Record<string, number>;
}

/**
 * 消费层核心契约：统一消费生产线吐出的全部模型输出分片，承接一切由模型输出驱动的展示或执行副作用。
 * - 展示/传输型消费者（如终端打印、SSE 推送、UI 渲染）：实现 `consume`（及可选 `flush`）。
 * - 执行型消费者（如代码沙箱、业务工具调用）：额外实现 `drainToolResults`，在单步结束后将本步结果交回生产线。
 * - 资源型消费者（如持有 Worker 线程或网络连接）：额外实现 `close`，在会话结束时统一回收资源。
 */
export interface StreamConsumer {
  /** 消费单条流式事件；返回 Promise 时生产线会等待本次消费完成后再推送下一条。 */
  consume(chunk: StreamChunk): void | PromiseLike<void>;
  /** 可选：单步结束后由生产线取回消费层在本步产出的工具执行记录，调用后应清空当前步暂存。 */
  drainToolResults?(): Promise<ToolExecutionRecord[]> | ToolExecutionRecord[];
  /** 可选：整条会话结束后冲刷未闭合的换行或内部输出缓冲。 */
  flush?(): void | PromiseLike<void>;
  /** 可选：整条会话结束后释放消费者持有的外部资源（如终止沙箱 Worker 线程）。 */
  close?(): void | PromiseLike<void>;
}
