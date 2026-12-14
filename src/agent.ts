import { CompositeStreamConsumer } from './consumer/composite.ts';
import { ToolCallConsumer } from './consumer/tool-call.ts';
import type { StreamConsumer, ToolCallInvocation, ToolExecutionOutcome } from './consumer/type/consumer.ts';
import { createCodeModeContext, runJsInputSchema } from './context/code-mode.ts';
import { localModel, OMLX_MODEL } from './model.ts';
import { AiSdkAgentProducer } from './producer/agent-loop.ts';
import { QuickJsRunner } from './sandbox/runner.ts';
import type { AgentRunResult, RunAgentOptions } from './type/agent.ts';

/**
 * 主函数：装配三层模块（原材料 context / 生产 producer / 消费 consumer）启动一次 QuickJS 沙箱会话，
 * 并在结束或异常时自动冲刷消费端与回收 Worker。
 * 主流程：createCodeModeContext -> createConsumer -> AiSdkAgentProducer.produce -> flush & runner.close。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer } = options;
  const runner = new QuickJsRunner(cwd, options.extraTools);

  // 1. 原材料层：准备系统指令、run_js Schema 与初始对话历史
  const context = createCodeModeContext(options);

  // 2. 消费层：组装工具执行消费者与可选外部展示消费者
  const consumer = createConsumer(runner, streamConsumer);

  // 3. 生产层：驱动完整多轮 AgentLoop 产出最终结果，结束时保证清理资源
  const producer = new AiSdkAgentProducer({
    model: localModel,
    modelName: OMLX_MODEL,
    cwd,
    maxSteps,
    verbose,
  });

  try {
    return await producer.produce(context, consumer);
  } finally {
    await consumer.flush?.();
    await runner.close();
  }
}

/** 构造本次会话的统一消费链路：先交外部观察者展示，再交 ToolCallConsumer 消费并执行 run_js。 */
function createConsumer(runner: QuickJsRunner, observer?: StreamConsumer): StreamConsumer {
  const toolConsumer = new ToolCallConsumer({
    execute: (call) => executeRunJsCall(call, runner),
    observer,
    mode: 'sequential',
  });

  if (!observer) return toolConsumer;
  return new CompositeStreamConsumer([observer, toolConsumer]);
}

/** 执行单次 `run_js` 工具调用，交由 QuickJsRunner 沙箱运行并封装为结构化执行结果。 */
async function executeRunJsCall(
  call: ToolCallInvocation,
  runner: QuickJsRunner
): Promise<ToolExecutionOutcome> {
  if (call.toolName !== 'run_js') {
    throw new Error(`Unexpected tool: ${call.toolName}`);
  }

  // 解析参数、校验超时（非法值回退 60s）并提交脚本到沙箱执行
  const { code, timeout } = runJsInputSchema.parse(call.input);
  const isValidTimeout = timeout !== undefined && Number.isFinite(timeout) && timeout > 0;
  const timeoutSec = isValidTimeout ? timeout : 60;
  const res = await runner.run(code, timeoutSec);

  const ok = res.exitCode === 0;
  return {
    output: `Exit code: ${res.exitCode}\n\n${res.output}`,
    ok,
    ...(ok ? {} : { error: `JavaScript exited with code ${res.exitCode}` }),
    durationMs: res.durationMs,
    innerCalls: res.innerCalls,
  };
}
