import type { ModelMessage, ToolResultPart, ToolSet } from 'ai';
import type { EventSource, EventSourceTag, Unsubscribe } from './event.ts';

/** 会话启动时的输入消息形态：传单条文本 prompt，或直接传多轮 ModelMessage 数组（二选一）。 */
export type AgentPromptInput =
  | {
      prompt: string;
      messages?: never;
    }
  | {
      /** 完整对话消息数组（支持多轮历史与多模态内容），默认不允许包含 system 角色。 */
      messages: ModelMessage[];
      prompt?: never;
    };

/** Skill 技能定义契约：支持静态预装或会话中途按需激活为 SkillSnippet。 */
export interface SkillSpec {
  /** 技能唯一名称（用作激活参数与 Snippet ID 键）。 */
  name: string;
  /** 简短用途说明，暴露给模型用于按需检索与决策是否激活。 */
  description: string;
  /** 技能完整指令正文，激活后以 SkillSnippet 注入上下文。 */
  content: string;
  /** 为 true 时在会话启动即写入 instruction 稳定前缀槽位；默认 false（按需激活入 timeline 保 KV Cache）。 */
  alwaysActive?: boolean;
}

/** Snippet 渲染槽位：instruction 拼入稳定系统指令前缀，timeline 按时间顺序渲染为 ModelMessage[]。 */
export type SnippetSlot = 'instruction' | 'timeline';

/** 所有上下文基本单元共享的公共字段。 */
export interface BaseSnippet {
  /** 单元唯一标识（同 id 再次聚合时原地覆盖，支持动态更新与按 id 卸载）。 */
  id: string;
  /** 决定该单元渲染到系统指令前缀还是对话消息时间线。 */
  slot: SnippetSlot;
  createdAt: number;
  source: EventSourceTag;
}

/** 系统核心指令单元（常驻 instruction 稳定前缀槽位）。 */
export interface InstructionSnippet extends BaseSnippet {
  kind: 'instruction';
  slot: 'instruction';
  content: string;
}

/** 用户或外部注入的消息单元（渲染到 timeline 对话时间线）。 */
export interface MessageSnippet extends BaseSnippet {
  kind: 'message';
  slot: 'timeline';
  messages: ModelMessage[];
}

/** 单轮完整交互原子单元：将本轮 assistant 回复与全部 tool 结果成对绑定，裁剪时不可拆散。 */
export interface TurnSnippet extends BaseSnippet {
  kind: 'turn';
  slot: 'timeline';
  /** 所属推理轮次编号（从 0 开始）。 */
  step: number;
  assistantMessages: ModelMessage[];
  toolResults: ToolResultPart[];
}

/** 技能上下文单元：可预装在 instruction 槽位，或中途动态激活/卸载在 timeline 槽位。 */
export interface SkillSnippet extends BaseSnippet {
  kind: 'skill';
  name: string;
  description?: string;
  content: string;
}

/** 预留：上下文压缩折叠后生成的历史摘要单元。 */
export interface SummarySnippet extends BaseSnippet {
  kind: 'summary';
  slot: 'timeline';
  content: string;
  /** 该摘要所覆盖的原始轮次编号列表。 */
  coveredSteps?: number[];
}

/** 上下文层维护的全部基本单元联合类型。 */
export type ContextSnippet =
  | InstructionSnippet
  | MessageSnippet
  | TurnSnippet
  | SkillSnippet
  | SummarySnippet;

/** 单轮生产所需的全部上下文原材料，由原材料层将当前 Snippet[] 投影渲染得出。 */
export interface StepMaterial {
  /** 本轮发给模型的顶层系统指令（由所有 instruction 槽位 Snippet 拼接而成）。 */
  instructions: string;
  /** 本轮发给模型的对话历史快照（由所有 timeline 槽位 Snippet 按序展开而成）。 */
  messages: ModelMessage[];
  /** 本轮暴露给模型的工具 Schema 声明（仅声明描述与入参 Schema，不挂载 execute）。 */
  tools: ToolSet;
}

/**
 * 原材料层核心契约：主动订阅事件源（attach），将领域事件聚合为 ContextSnippet[]，
 * 并在每轮推理前通过 prepare() 投影渲染出不可变的 StepMaterial。
 */
export interface AgentContext {
  /** 主动订阅事件源，开始监听领域事件并聚合维护内部 Snippet[]；返回取消订阅函数。 */
  attach(source: EventSource): Unsubscribe;
  /** 为第 step 轮（从 0 开始）将当前 Snippet[] 投影渲染为本轮所需的系统指令、消息历史与工具声明。 */
  prepare(step: number): Promise<StepMaterial> | StepMaterial;
  /** 返回当前已聚合的全部 Snippet 浅拷贝快照，便于审计、调试或持久化。 */
  getSnippets(): readonly ContextSnippet[];
}
