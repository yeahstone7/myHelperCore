import type { DomainToolSpec, EventEmitter, SkillSpec } from '../contract/index.ts';

/**
 * 为按需激活的 Skill 列表生成宿主领域工具（`skill__activate` / `skill__deactivate`）：
 * 工具执行时通过 EventEmitter 发射 `skill.activated` / `skill.deactivated` 事件，
 * 驱动 Context 层动态聚合或卸载对应的 SkillSnippet。
 */
export function createSkillTools(
  skills: readonly SkillSpec[],
  emitter: EventEmitter
): DomainToolSpec[] {
  const onDemand = skills.filter((s) => !s.alwaysActive);
  if (onDemand.length === 0) return [];

  const catalog = new Map(onDemand.map((s) => [s.name, s]));

  return [
    {
      name: 'skill__activate',
      namespace: 'skill',
      description: 'Activate an available on-demand skill so its full instructions enter context as a SkillSnippet.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill name to activate' },
        },
        required: ['name'],
      },
      execute: async (args) => {
        const name = String(args.name ?? '').trim();
        const skill = catalog.get(name);
        if (!skill) {
          throw new Error(`Unknown skill: ${name}. Available: ${[...catalog.keys()].join(', ')}`);
        }

        // 发射 skill.activated 事件，由 Context 聚合为 timeline 槽位的 SkillSnippet（保护前缀 KV Cache）
        await emitter.emit({
          type: 'skill.activated',
          source: 'consumer',
          timestamp: Date.now(),
          payload: {
            name: skill.name,
            description: skill.description,
            content: skill.content,
            slot: 'timeline',
          },
        });

        return { activated: skill.name, description: skill.description };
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
        const name = String(args.name ?? '').trim();
        if (!catalog.has(name)) {
          throw new Error(`Unknown skill: ${name}. Available: ${[...catalog.keys()].join(', ')}`);
        }

        await emitter.emit({
          type: 'skill.deactivated',
          source: 'consumer',
          timestamp: Date.now(),
          payload: { name },
        });

        return { deactivated: name };
      },
    },
  ];
}
