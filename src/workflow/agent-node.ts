import { createAgentRuntime } from '../core/agent.ts';
import type { AgentPromptInput, AgentRunResult } from '../core/contract/index.ts';
import type { AgentWorkflowNodeOptions, WorkflowNode } from './type/workflow.ts';

/**
 * 将底层 `AgentRuntime` 封装为标准的 DAG 节点（直接复用 Core 执行容器，完全零依赖 `src/session/`）：
 * 节点启动时创建独立 `AgentRuntime`、按上游输出动态构造提示词并透传工作流 `AbortSignal`，结束后在 `finally` 中安全释放。
 */
export function createAgentNode<TInput = unknown, TOutput = AgentRunResult>(
  options: AgentWorkflowNodeOptions<TInput, TOutput>
): WorkflowNode<TInput, TOutput> {
  return {
    id: options.id,
    ...(options.deps ? { deps: options.deps } : {}),
    ...(options.when ? { when: options.when } : {}),
    ...(options.runOnSkippedDeps !== undefined
      ? { runOnSkippedDeps: options.runOnSkippedDeps }
      : {}),
    async run(ctx): Promise<TOutput> {
      const runtimeOptions =
        typeof options.runtime === 'function' ? await options.runtime(ctx) : options.runtime;
      const rawPrompt =
        typeof options.prompt === 'function' ? await options.prompt(ctx) : options.prompt;
      const input: AgentPromptInput =
        typeof rawPrompt === 'string' ? { prompt: rawPrompt } : rawPrompt;

      const runtime = await createAgentRuntime(runtimeOptions);
      try {
        const result = await runtime.run({ input, signal: ctx.signal });
        return options.selectOutput
          ? options.selectOutput(result, ctx)
          : (result as unknown as TOutput);
      } finally {
        await runtime.close();
      }
    },
  };
}
