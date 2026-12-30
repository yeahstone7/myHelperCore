import type { TextStreamPart, ToolResultPart, ToolSet } from 'ai';
import type { ToolTraceSnapshot } from './context.ts';

/** 单条高频流式输出事件，覆盖思考增量、正文增量、工具输入/调用/结果、轮次起止与错误等全部 chunk 类型。 */
export type StreamChunk = TextStreamPart<ToolSet>;

/** `run_js` 调用前对上一小轮状态的枚举评价：explore（尚无结论需继续探索）、fix（引入或遗留问题待修复）、build（思路清晰正向推进）。 */
export type RunJsReason = 'explore' | 'fix' | 'build';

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
  /** 可选：本次 `run_js` 调用前模型对上一小轮状态的枚举评价。 */
  reason?: RunJsReason;
}

/** 消费单次合法工具调用并返回结构化执行结果的函数签名（支持透传 AbortSignal 急停）。 */
export type ToolCallHandler = (
  call: ToolCallInvocation,
  signal?: AbortSignal
) => Promise<ToolExecutionOutcome> | ToolExecutionOutcome;

/** 单次工具执行落定后的完整记录，随 `tool.completed` 事件发射供上下文层与指标统计消费。 */
export interface ToolExecutionRecord {
  resultPart: ToolResultPart;
  toolName: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** 该次调用关联的底层宿主原语或领域工具计数分布。 */
  innerCalls?: Record<string, number>;
  /** 可选：本次 `run_js` 调用前模型对上一小轮状态的枚举评价。 */
  reason?: RunJsReason;
}

/**
 * 消费层核心契约：统一消费生产线吐出的高频流分片，承接展示与执行副作用；
 * 执行型消费者在工具完成后直接向事件源发射 `tool.completed` 等强类型领域事件，不再向外暴露倒拉后门。
 */
export interface StreamConsumer {
  /** 可选：在每轮推理开始前同步全局轮次号（从 0 开始）与本轮急停信号，确保跨多次大循环编号一致且可随时中断。 */
  beginStep?(step: number, signal?: AbortSignal): void | PromiseLike<void>;
  /** 消费单条流式事件；返回 Promise 时生产线会等待本次消费完成后再推送下一条。 */
  consume(chunk: StreamChunk): void | PromiseLike<void>;
  /** 可选：单步流结束后等待本步并行工具全部落定并按序发完领域事件，保证轮次屏障。 */
  settleStep?(step: number): void | PromiseLike<void>;
  /** 可选：在每轮封箱或上下文压缩前后消费上下文层维护的独立 `toolTrace` 只读快照。 */
  consumeToolTrace?(toolTrace: ToolTraceSnapshot): void | PromiseLike<void>;
  /** 可选：整条会话结束后冲刷未闭合的换行或内部输出缓冲。 */
  flush?(): void | PromiseLike<void>;
  /** 可选：整条会话结束后释放消费者持有的外部资源（如终止沙箱 Worker 线程）。 */
  close?(): void | PromiseLike<void>;
}
