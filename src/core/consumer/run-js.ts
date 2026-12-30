import { z } from 'zod';
import {
  createOutputSessionTag,
  DEFAULT_OFFLOAD_THRESHOLD_BYTES,
  offloadLargeOutput,
  RUN_JS_CAPTURE_MAX_BYTES,
  RUN_JS_CAPTURE_MAX_LINES,
} from './output-offload.ts';
import { QuickJsRunner } from './sandbox/runner.ts';
import { ToolCallConsumer } from './tool-call.ts';
import type {
  StreamChunk,
  StreamConsumer,
  ToolCallInvocation,
  ToolExecutionOutcome,
} from '../contract/consumer.ts';
import type { RunJsConsumerOptions } from './type/consumer.ts';

/** 当单次正常结束的 `run_js` 仅触发 1 次工具调用时追加在结果末尾的轻量调度提示。 */
export const SINGLE_TOOL_CALL_HINT =
  '<hint>Only 1 tool was called in this `run_js`. Batch independent calls or sequential steps that do not need your judgment in between into one script; use a single-tool turn only when you must inspect this output before deciding the next step.</hint>';

/** 当模型在同一推理轮次内并发发出第 2 次及以上的 `run_js` 工具调用时，拒绝执行并返回的明确提示。 */
export const PARALLEL_RUN_JS_REJECTED_MESSAGE =
  'Error: Parallel `run_js` tool calls are disabled. Only the first `run_js` call in a turn is executed; this extra call was NOT executed. Combine independent operations inside a single `run_js` script using `Promise.all(...)`.';

/**
 * `run_js` 代码执行消费者：持有 QuickJS WASM 沙箱运行器生命周期，
 * 专门消费模型产出的 `run_js` 工具调用并在隔离沙箱中执行脚本；
 * 当输出超过 10 KiB 阈值时自动无损落盘并替换为索引卡片，结果经事件源发射，结束时通过 close() 回收 Worker。
 */
export class RunJsConsumer implements StreamConsumer {
  private readonly cwd: string;
  private readonly runner: QuickJsRunner;
  private readonly delegate: ToolCallConsumer;
  private readonly outputOffloadBytes: number;
  private readonly outputOffloadDir?: string;
  private readonly sessionTag: string;
  private currentStep = 0;
  private callSeq = 0;
  /** 当前推理轮次内已接收到的合法 `run_js` 调用次数（用于拦截同轮并发多余调用）。 */
  private stepCallCount = 0;
  private explicitStepSynced = false;

  /** 初始化沙箱运行器（放宽至 512 KiB 原始捕获以支撑无损落盘）与内部串行工具调用消费者。 */
  constructor(options: RunJsConsumerOptions) {
    this.cwd = options.cwd;
    this.outputOffloadBytes = options.outputOffloadBytes ?? DEFAULT_OFFLOAD_THRESHOLD_BYTES;
    this.outputOffloadDir = options.outputOffloadDir;
    this.sessionTag = createOutputSessionTag();
    this.runner = new QuickJsRunner(options.cwd, options.extraTools, {
      maxOutputBytes: RUN_JS_CAPTURE_MAX_BYTES,
      maxOutputLines: RUN_JS_CAPTURE_MAX_LINES,
    });
    this.delegate = new ToolCallConsumer({
      execute: (call, signal) => this.executeRunJs(call, signal),
      emitter: options.emitter,
      observer: options.observer,
      mode: 'sequential',
    });
  }

  /** 在每轮推理开始前记录全局轮次号、重置步内调用计数并将急停信号透传给内部 ToolCallConsumer。 */
  beginStep(step: number, signal?: AbortSignal): void {
    this.currentStep = step;
    this.stepCallCount = 0;
    this.explicitStepSynced = true;
    this.delegate.beginStep(step, signal);
  }

  /** 消费流式事件：同步未显式调用 beginStep 时的轮次边界并转交内部 ToolCallConsumer 处理 `run_js` 调用。 */
  consume(chunk: StreamChunk): Promise<void> {
    if (chunk.type === 'start-step') {
      if (!this.explicitStepSynced) {
        this.stepCallCount = 0;
      }
      this.explicitStepSynced = false;
    }
    return this.delegate.consume(chunk);
  }

  /** 等待本步沙箱脚本执行落定并确保对应领域事件已发射完毕。 */
  settleStep(step: number): Promise<void> {
    return this.delegate.settleStep(step);
  }

  /** 关闭底层 QuickJS Worker 线程并等待队列清理完成。 */
  close(): Promise<void> {
    return this.runner.close();
  }

  /** 校验 `run_js` 参数、执行脚本并在输出超限时落盘生成索引卡片，封装为统一结构化执行结果。 */
  private async executeRunJs(
    call: ToolCallInvocation,
    signal?: AbortSignal
  ): Promise<ToolExecutionOutcome> {
    if (call.toolName !== 'run_js') {
      throw new Error(`Unexpected tool: ${call.toolName}`);
    }

    // 解析参数并在同一轮内存在第 2+ 次并发 `run_js` 调用时直接拒绝执行，避免冗余沙箱执行与步界混乱
    const { reason, code, timeout } = runJsArgsSchema.parse(call.input);
    const callIndexInStep = this.stepCallCount++;
    if (callIndexInStep >= 1) {
      return {
        output: PARALLEL_RUN_JS_REJECTED_MESSAGE,
        ok: false,
        error: 'Parallel run_js calls are disabled',
        durationMs: 0,
        reason,
      };
    }

    const isValidTimeout = timeout !== undefined && Number.isFinite(timeout) && timeout > 0;
    const timeoutSec = isValidTimeout ? timeout : 60;
    const res = await this.runner.run(code, timeoutSec, signal);

    if (signal?.aborted) {
      return {
        output: `Exit code: ${res.exitCode}\n\n${res.output}`,
        ok: false,
        error: 'Script cancelled',
        durationMs: res.durationMs,
        innerCalls: res.innerCalls,
        reason,
      };
    }

    // 超过 10 KiB 阈值时无损落盘并替换为含头尾预览与克制读取引导的索引卡片
    const callSeq = ++this.callSeq;
    const materialized = await offloadLargeOutput({
      cwd: this.cwd,
      sessionTag: this.sessionTag,
      step: this.currentStep,
      callSeq,
      output: res.output,
      thresholdBytes: this.outputOffloadBytes,
      baseDir: this.outputOffloadDir,
    });

    const ok = res.exitCode === 0;
    return {
      output: formatRunJsOutput(res.exitCode, materialized.text, res.innerCalls),
      ok,
      ...(ok ? {} : { error: `JavaScript exited with code ${res.exitCode}` }),
      durationMs: res.durationMs,
      innerCalls: res.innerCalls,
      reason,
    };
  }
}

/** 统计单次 `run_js` 脚本内部累计调用宿主与领域工具的总次数。 */
function countInnerToolCalls(innerCalls: Record<string, number>): number {
  let total = 0;
  for (const count of Object.values(innerCalls)) {
    total += count;
  }
  return total;
}

/** 组装返回给模型的 `run_js` 文本输出：仅在成功退出且恰调用 1 次工具时于末尾附带轻量合并提示。 */
function formatRunJsOutput(
  exitCode: number,
  body: string,
  innerCalls: Record<string, number>
): string {
  const base = `Exit code: ${exitCode}\n\n${body}`;
  if (exitCode !== 0 || countInnerToolCalls(innerCalls) !== 1) {
    return base;
  }
  const suffix = body.length > 0 ? `\n\n${SINGLE_TOOL_CALL_HINT}` : SINGLE_TOOL_CALL_HINT;
  return `${base}${suffix}`;
}

/** 消费层局部入参校验 Schema，避免反向依赖原材料层 context/。 */
const runJsArgsSchema = z.object({
  reason: z.enum(['explore', 'fix', 'build']),
  code: z.string(),
  timeout: z.number().optional(),
});
