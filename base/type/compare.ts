import type { AgentRunResult } from '../../src/type/agent.ts';
import type { DomainToolSpec } from '../../src/type/tools.ts';

/** 单项任务的外部客观验收结果。 */
export interface TaskGrade {
  passed: boolean;
  detail: string;
}

/** 长程对比任务的标准化声明（含隔离环境构建、判分器与清理钩子）。 */
export interface CompareTask {
  id: string;
  name: string;
  maxSteps?: number;
  /** 创建单次隔离运行环境，返回工作区路径、提示词、领域工具、判分器与清理函数。 */
  setup(): Promise<{
    cwd: string;
    prompt: string;
    extraTools?: DomainToolSpec[];
    deferDomainSchemas?: boolean;
    grade(run: AgentRunResult): Promise<TaskGrade>;
    cleanup(): Promise<void>;
  }>;
}

/** 单个方案在单项任务上的汇总对比行。 */
export interface Row {
  taskId: string;
  taskName: string;
  side: 'base (4-tool)' | 'myHelper (QuickJS)';
  passed: boolean;
  detail: string;
  rounds: number;
  /** 模型实际触发的顶层 SDK 工具调用次数。 */
  sdkToolCalls: number;
  /** 宿主侧实际执行的底层原语与领域工具总次数。 */
  hostCalls: number;
  toolErrors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  wallSec: number;
  toolSec: number;
}
