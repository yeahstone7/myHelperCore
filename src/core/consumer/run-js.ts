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

  /** 在每轮推理开始前记录全局轮次号并将急停信号透传给内部 ToolCallConsumer。 */
  beginStep(step: number, signal?: AbortSignal): void {
    this.currentStep = step;
    this.delegate.beginStep(step, signal);
  }

  /** 消费流式事件并转交内部 ToolCallConsumer 处理合法的 `run_js` 调用。 */
  consume(chunk: StreamChunk): Promise<void> {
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

    // 解析参数并校验超时（非法值回退默认 60 秒），透传急停信号支持毫秒级终止沙箱与子进程
    const { code, timeout } = runJsArgsSchema.parse(call.input);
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
      output: `Exit code: ${res.exitCode}\n\n${materialized.text}`,
      ok,
      ...(ok ? {} : { error: `JavaScript exited with code ${res.exitCode}` }),
      durationMs: res.durationMs,
      innerCalls: res.innerCalls,
    };
  }
}

/** 消费层局部入参校验 Schema，避免反向依赖原材料层 context/。 */
const runJsArgsSchema = z.object({
  code: z.string(),
  timeout: z.number().optional(),
});
