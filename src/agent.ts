import { CompositeStreamConsumer } from './consumer/composite.ts';
import { RunJsConsumer } from './consumer/run-js.ts';
import { createCodeModeContext } from './context/code-mode.ts';
import type { AgentRunResult, RunAgentOptions, StreamConsumer } from './contract/index.ts';
import { localModel, OMLX_MODEL } from './model.ts';
import { AiSdkAgentProducer } from './producer/agent-loop.ts';

/**
 * 主函数：装配三层模块（原材料 context / 生产 producer / 消费 consumer）启动一次 Code-Mode 会话，
 * 结束或异常时通过消费层契约统一冲刷输出并关闭沙箱 Worker。
 * 主流程：createCodeModeContext -> RunJsConsumer(+Composite) -> AiSdkAgentProducer.produce -> flush & close。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer } = options;

  // 1. 原材料层：准备系统指令、run_js Schema 与初始对话历史
  const context = createCodeModeContext(options);

  // 2. 消费层：组装沙箱执行消费者与可选外部展示消费者
  const runJsConsumer = new RunJsConsumer({
    cwd,
    extraTools: options.extraTools,
    observer: streamConsumer,
  });
  const consumer: StreamConsumer = streamConsumer
    ? new CompositeStreamConsumer([streamConsumer, runJsConsumer])
    : runJsConsumer;

  // 3. 生产层：驱动完整多轮 AgentLoop 产出最终结果，收尾统一冲刷并释放消费层资源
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
    await consumer.close?.();
  }
}
