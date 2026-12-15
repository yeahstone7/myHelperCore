/** Skill 技能定义：支持会话启动时静态预装，或在推理中途由模型按需激活与卸载。 */
export interface SkillSpec {
  /** 技能唯一名称（用作激活参数与 Snippet ID 后缀）。 */
  name: string;
  /** 简短用途说明，写入按需技能目录供模型决策是否加载。 */
  description: string;
  /** 技能完整指令正文，加载后以 `<skill>` 语义块注入上下文。 */
  content: string;
  /** 为 true 时在会话启动即写入 instruction 稳定前缀槽位；默认 false（按需加载入 timeline 保 KV Cache）。 */
  alwaysActive?: boolean;
  /** 可选：该技能在本地磁盘上的目录绝对路径（便于定位随技能附带的脚本与资源）。 */
  dir?: string;
}

/** 解析单个 SKILL.md 文档后得到的元信息与正文。 */
export interface ParsedSkillDocument {
  name?: string;
  description?: string;
  alwaysActive?: boolean;
  content: string;
}
