import type { AgentRunResult } from '../contract/agent.ts';

/** 统计模型在各轮中实际尝试发起的工具调用总数（包含被 SDK 拦截未执行的无效调用）。 */
export function requestedCalls(run: AgentRunResult): number {
  return run.steps.reduce((total, step) => total + step.toolCalls, 0);
}
