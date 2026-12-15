import type {
  AgentFeature,
  DomainToolSpec,
  EventBus,
  EventEmitter,
} from '../../core/contract/index.ts';
import type { SkillSpec } from './type/skill.ts';

export { loadSkillsFromDir, loadSkillsFromDirs, parseSkillMarkdown } from './loader.ts';
export type { ParsedSkillDocument, SkillSpec } from './type/skill.ts';

/**
 * 创建完全独立于 Core 的 Skill 可插拔特性：
 * - 预装技能（alwaysActive）与按需技能目录在 attach() 时通过 `snippet.upserted` 写入 instruction 稳定前缀；
 * - 按需技能通过 `skill__activate` / `skill__deactivate` 领域工具按需发射 `snippet.upserted`（timeline 槽位）与 `snippet.removed`。
 */
export function createSkillFeature(skills: readonly SkillSpec[]): AgentFeature {
  const alwaysActive = skills.filter((s) => s.alwaysActive);
  const onDemand = skills.filter((s) => !s.alwaysActive);

  return {
    name: 'skill',
    async attach(bus: EventBus): Promise<void> {
      await emitInitialSkillSnippets(bus, alwaysActive, onDemand);
    },
    getTools(emitter: EventEmitter): DomainToolSpec[] {
      return createSkillTools(onDemand, emitter);
    },
  };
}

/** 在会话启动阶段向事件总线注入预装技能正文与按需技能目录（均落在 instruction 稳定前缀槽位）。 */
async function emitInitialSkillSnippets(
  bus: EventBus,
  alwaysActive: readonly SkillSpec[],
  onDemand: readonly SkillSpec[]
): Promise<void> {
  // 注入所有常驻预装技能正文
  for (const skill of alwaysActive) {
    await bus.emit({
      type: 'snippet.upserted',
      source: 'feature',
      timestamp: Date.now(),
      payload: {
        id: skillSnippetId(skill.name),
        slot: 'instruction',
        tag: 'skill',
        attrs: buildSkillAttrs(skill),
        content: skill.content,
      },
    });
  }

  // 若存在按需技能，仅向系统前缀注入轻量目录，正文延后至激活时追加到 timeline
  if (onDemand.length > 0) {
    await bus.emit({
      type: 'snippet.upserted',
      source: 'feature',
      timestamp: Date.now(),
      payload: {
        id: 'skill:catalog',
        slot: 'instruction',
        tag: 'skills',
        content: formatSkillCatalog(onDemand),
      },
    });
  }
}

/** 为按需技能列表生成 `skill__activate` 与 `skill__deactivate` 两个领域工具。 */
function createSkillTools(
  onDemand: readonly SkillSpec[],
  emitter: EventEmitter
): DomainToolSpec[] {
  if (onDemand.length === 0) return [];

  const catalog = new Map(onDemand.map((s) => [s.name, s]));

  return [
    {
      name: 'skill__activate',
      namespace: 'skill',
      description: 'Activate an available on-demand skill so its full instructions enter context.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill name to activate' },
        },
        required: ['name'],
      },
      execute: async (args) => {
        const skill = resolveSkillOrThrow(catalog, args.name);

        // 写入 timeline 槽位以保护已有系统前缀与历史轮次的 KV Cache
        await emitter.emit({
          type: 'snippet.upserted',
          source: 'feature',
          timestamp: Date.now(),
          payload: {
            id: skillSnippetId(skill.name),
            slot: 'timeline',
            tag: 'skill',
            attrs: buildSkillAttrs(skill),
            content: skill.content,
          },
        });

        return {
          activated: skill.name,
          description: skill.description,
          ...(skill.dir ? { dir: skill.dir } : {}),
        };
      },
    },
    {
      name: 'skill__deactivate',
      namespace: 'skill',
      description: 'Unload a previously activated skill from context to free prompt budget.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill name to deactivate' },
        },
        required: ['name'],
      },
      execute: async (args) => {
        const skill = resolveSkillOrThrow(catalog, args.name);

        await emitter.emit({
          type: 'snippet.removed',
          source: 'feature',
          timestamp: Date.now(),
          payload: { id: skillSnippetId(skill.name) },
        });

        return { deactivated: skill.name };
      },
    },
  ];
}

/** 拼装按需技能目录文本，提示模型通过领域工具加载或卸载具体技能。 */
function formatSkillCatalog(skills: readonly SkillSpec[]): string {
  const lines = [
    'Available on-demand skills (use domain tool `skill__activate` with `{ name }` to load full instructions, and `skill__deactivate` to unload):',
  ];
  for (const skill of skills) {
    lines.push(`- ${skill.name}: ${skill.description}`);
  }
  return lines.join('\n');
}

/** 从按需目录解析并校验目标技能，未命中时抛出含可用清单的明确错误。 */
function resolveSkillOrThrow(catalog: Map<string, SkillSpec>, rawName: unknown): SkillSpec {
  const name = String(rawName ?? '').trim();
  const skill = catalog.get(name);
  if (!skill) {
    throw new Error(`Unknown skill: ${name}. Available: ${[...catalog.keys()].join(', ')}`);
  }
  return skill;
}

/** 构造 `<skill>` 语义块的 XML 属性集合，若存在本地目录则附带 dir 供定位随技能附带的脚本。 */
function buildSkillAttrs(skill: SkillSpec): Record<string, string> {
  return {
    name: skill.name,
    description: skill.description,
    ...(skill.dir ? { dir: skill.dir } : {}),
  };
}

/** 生成统一规范的技能 Snippet ID（确保激活与卸载使用同一键）。 */
function skillSnippetId(name: string): string {
  return `skill:${name}`;
}
