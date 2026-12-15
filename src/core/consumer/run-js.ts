import { z } from 'zod';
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
 * 专门消费模型产出的 `run_js` 工具调用并在隔离沙箱中执行脚本，结果经事件源发射，结束时通过 close() 回收 Worker。
 */
export class RunJsConsumer implements StreamConsumer {
  private readonly runner: QuickJsRunner;
  private readonly delegate: ToolCallConsumer;

  /** 初始化沙箱运行器与内部串行工具调用消费者。 */
  constructor(options: RunJsConsumerOptions) {
    this.runner = new QuickJsRunner(options.cwd, options.extraTools);
    this.delegate = new ToolCallConsumer({
      execute: (call) => this.executeRunJs(call),
      emitter: options.emitter,
      observer: options.observer,
      mode: 'sequential',
    });
  }

  /** 在每轮推理开始前将全局轮次号透传给内部 ToolCallConsumer。 */
  beginStep(step: number): void {
    this.delegate.beginStep(step);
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

  /** 校验 `run_js` 参数并提交 QuickJsRunner 执行，封装为统一的结构化执行结果。 */
  private async executeRunJs(call: ToolCallInvocation): Promise<ToolExecutionOutcome> {
    if (call.toolName !== 'run_js') {
      throw new Error(`Unexpected tool: ${call.toolName}`);
    }

    // 解析参数并校验超时（非法值回退默认 60 秒）
    const { code, timeout } = runJsArgsSchema.parse(call.input);
    const isValidTimeout = timeout !== undefined && Number.isFinite(timeout) && timeout > 0;
    const timeoutSec = isValidTimeout ? timeout : 60;
    const res = await this.runner.run(code, timeoutSec);

    const ok = res.exitCode === 0;
    return {
      output: `Exit code: ${res.exitCode}\n\n${res.output}`,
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
