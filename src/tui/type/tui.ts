import type { Box, Text, TUI } from '@earendil-works/pi-tui';
import type { AgentSession, AgentSessionOptions } from '../../core/contract/index.ts';
import type { SkillSpec } from '../../features/skill/index.ts';

/** 启动 pi-tui 交互界面的配置参数。 */
export interface PiTuiAppOptions {
  cwd: string;
  /** 可选：指定自定义 skills 目录（省略时自动加载仓库 skills/ 与工作区 <cwd>/skills/）。 */
  skillsDir?: string;
  /** 单次大循环最大推理轮次，默认 40。 */
  maxSteps?: number;
  /** 可选：自定义会话工厂（便于单测注入 mock 或自定义特征）。 */
  createSession?: (options: AgentSessionOptions) => Promise<AgentSession>;
}

/** PiTuiStreamConsumer 的构造参数。 */
export interface PiTuiStreamConsumerOptions {
  /** 顶层 TUI 实例，用于触发增量局部重绘。 */
  tui: TUI;
  /** 对话流历史记录容器（思考、工具卡片与流式 Markdown 均追加于此）。 */
  transcript: { addChild(component: { render(width: number): readonly string[]; invalidate(): void }): void };
  /** 状态加载提示回调，用于实时刷新 Spinner 文案（如 Thinking / Running run_js）。 */
  onStatus?: (message: string) => void;
}

/** 渲染中的单张工具调用卡片追踪项。 */
export interface ToolCardRecord {
  toolName: string;
  title: string;
  codePreview?: string;
  box: Box;
  text: Text;
}

/** 已加载技能列表与当前活跃会话的视图元数据。 */
export interface TuiRuntimeStats {
  turns: number;
  totalTokens: number;
  skills: readonly SkillSpec[];
}
