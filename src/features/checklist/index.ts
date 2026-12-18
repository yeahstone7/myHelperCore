import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type {
  DomainToolSpec,
  EventBus,
  EventEmitter,
  RunCompletedEvent,
  Unsubscribe,
} from '../../core/contract/index.ts';
import type {
  ChecklistCounts,
  ChecklistFeatureHandle,
  ChecklistFeatureOptions,
  ChecklistItem,
  ChecklistStatus,
} from './type/checklist.ts';

export type {
  ChecklistChangeEvent,
  ChecklistCounts,
  ChecklistFeatureHandle,
  ChecklistFeatureOptions,
  ChecklistItem,
  ChecklistStatus,
} from './type/checklist.ts';

/** 静态使用说明在 instruction 槽位的 Snippet ID。 */
export const CHECKLIST_GUIDE_SNIPPET_ID = 'checklist:guide';
/** 动态当前清单在 timeline 槽位的 Snippet ID（同 ID 原地覆盖，轮内抗压缩且零破 KV Cache）。 */
export const CHECKLIST_CURRENT_SNIPPET_ID = 'checklist:current';
/** 暴露给模型在 `run_js` 中调用的领域工具名。 */
export const CHECKLIST_TOOL_NAME = 'checklist__update';

const DEFAULT_MAX_ITEMS = 12;

/**
 * 创建完全独立于 Core 的 Checklist 可插拔特性（生命周期严格限定在单轮大循环内闭环）：
 * - 启动 `attach()` 时将静态使用指引写入 `instruction` 槽位（第 0 轮冻结，零破 KV Cache）；
 * - 注册单一领域工具 `checklist__update({ items })` 全量覆写清单，并发射 `snippet.upserted`（`timeline` 槽位），
 *   由 `FrozenPrefixContext` 自动以队尾 `<context_update>` 复述且在轮内上下文压缩时完整保留；
 * - 监听 `run.completed` 自动闭环单轮清单（收口遗留未完成项、停止动画并从上下文卸载旧清单块），
 *   在下一轮 `user.message` 到来时自动清空上一轮收口卡片，避免跨轮残留。
 */
export function createChecklistFeature(
  options: ChecklistFeatureOptions = {}
): ChecklistFeatureHandle {
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  let currentItems: ChecklistItem[] = [];
  let closedForTurn = false;

  /** 同步持久化可选快照并向外部 UI 推送最新结构化状态。 */
  const publishState = async (items: ChecklistItem[], closed: boolean): Promise<ChecklistCounts> => {
    currentItems = items;
    closedForTurn = closed;
    const counts = countChecklistStatuses(items);
    if (options.persistPath) {
      await persistChecklistSnapshot(options.persistPath, items);
    }
    options.onChange?.({ items: items.map((item) => ({ ...item })), counts, closed });
    return counts;
  };

  return {
    name: 'checklist',
    async attach(bus: EventBus): Promise<Unsubscribe> {
      await bus.emit({
        type: 'snippet.upserted',
        source: 'feature',
        timestamp: Date.now(),
        payload: {
          id: CHECKLIST_GUIDE_SNIPPET_ID,
          slot: 'instruction',
          tag: 'checklist_guide',
          content: buildChecklistGuide(maxItems),
        },
      });

      // 单轮大循环结束时强制闭环：收口遗留进行中/待办项，并卸载上下文中的旧清单块防止污染下轮
      const unsubRunCompleted = bus.on('run.completed', async (event: RunCompletedEvent) => {
        if (currentItems.length === 0) return;

        const finalized = finalizeChecklistOnRunEnd(currentItems, event.payload.finishReason);
        await bus.emit({
          type: 'snippet.removed',
          source: 'feature',
          timestamp: Date.now(),
          payload: { id: CHECKLIST_CURRENT_SNIPPET_ID },
        });
        await publishState(finalized, true);
      });

      // 下一轮真实用户输入到来时清空上一轮已收口的卡片展示（忽略内部 feature 续推避免误清）
      const unsubUserMessage = bus.on('user.message', async (event) => {
        if (event.source !== 'user' || !closedForTurn || currentItems.length === 0) return;
        await publishState([], false);
      });

      return () => {
        unsubUserMessage();
        unsubRunCompleted();
      };
    },
    getTools(emitter: EventEmitter): DomainToolSpec[] {
      return [
        buildUpdateTool(emitter, maxItems, async (nextItems) => {
          return publishState(nextItems, false);
        }),
      ];
    },
    getItems(): readonly ChecklistItem[] {
      return currentItems.map((item) => ({ ...item }));
    },
  };
}

/** 将结构化清单格式化为紧凑易读的 Markdown 勾选列表（供上下文 Snippet 与可选落盘共用）。 */
export function formatChecklistMarkdown(items: readonly ChecklistItem[]): string {
  if (items.length === 0) return '(empty checklist)';
  return items.map((item) => `- [${statusMarker(item.status)}] ${item.title}`).join('\n');
}

/** 按状态统计清单各档条目数量。 */
export function countChecklistStatuses(items: readonly ChecklistItem[]): ChecklistCounts {
  const counts: ChecklistCounts = {
    total: items.length,
    pending: 0,
    inProgress: 0,
    done: 0,
    skipped: 0,
    failed: 0,
  };
  for (const item of items) {
    if (item.status === 'pending') counts.pending++;
    else if (item.status === 'in_progress') counts.inProgress++;
    else if (item.status === 'done') counts.done++;
    else if (item.status === 'skipped') counts.skipped++;
    else if (item.status === 'failed') counts.failed++;
  }
  return counts;
}

/** 在单轮大循环结束时自动收口仍处于进行中或待办状态的条目，避免结束后继续空转。 */
function finalizeChecklistOnRunEnd(
  items: readonly ChecklistItem[],
  finishReason: string
): ChecklistItem[] {
  const abnormal = finishReason !== 'stop';
  return items.map((item) => {
    if (item.status === 'in_progress') {
      return { ...item, status: abnormal ? 'failed' : 'skipped' };
    }
    if (item.status === 'pending') {
      return { ...item, status: 'skipped' };
    }
    return { ...item };
  });
}

/** 构造 `checklist__update` 领域工具声明与执行器，校验全量列表并发射对应 Snippet 事件。 */
function buildUpdateTool(
  emitter: EventEmitter,
  maxItems: number,
  onUpdated: (items: ChecklistItem[]) => Promise<ChecklistCounts>
): DomainToolSpec {
  const argsSchema = z.object({
    items: z
      .array(
        z.object({
          title: z.string().trim().min(1),
          status: z.enum(['pending', 'in_progress', 'done', 'skipped', 'failed']),
        })
      )
      .max(maxItems),
  });

  return {
    name: CHECKLIST_TOOL_NAME,
    namespace: 'checklist',
    description:
      'Replace the live task checklist for the current turn. Send the full ordered list on multi-step (3+) tasks and resolve every item before your final reply.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems,
          description: 'Full ordered checklist items (pass [] to clear)',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short imperative step title (2-6 words)' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'],
              },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['items'],
    },
    execute: async (rawArgs) => {
      const { items } = argsSchema.parse(rawArgs);
      const previewCounts = countChecklistStatuses(items);

      // 空数组卸载当前清单块，非空则原地覆盖 timeline 槽位的唯一清单 Snippet
      if (items.length === 0) {
        await emitter.emit({
          type: 'snippet.removed',
          source: 'feature',
          timestamp: Date.now(),
          payload: { id: CHECKLIST_CURRENT_SNIPPET_ID },
        });
      } else {
        await emitter.emit({
          type: 'snippet.upserted',
          source: 'feature',
          timestamp: Date.now(),
          payload: {
            id: CHECKLIST_CURRENT_SNIPPET_ID,
            slot: 'timeline',
            tag: 'checklist',
            attrs: { progress: `${previewCounts.done}/${previewCounts.total}` },
            content: formatChecklistMarkdown(items),
          },
        });
      }

      const counts = await onUpdated(items);
      return { ok: true, ...counts };
    },
  };
}

/** 构造注入 `instruction` 槽位的 Checklist 使用指引文本。 */
function buildChecklistGuide(maxItems: number): string {
  return [
    `For multi-step tasks (3+ distinct steps), maintain a live checklist via \`await tools.call('${CHECKLIST_TOOL_NAME}', { items })\` inside \`run_js\`.`,
    '- Skip the checklist for simple 1-2 step requests or pure Q&A.',
    `- Always send the full ordered list (up to ${maxItems} concise imperative titles). Mark active step(s) \`in_progress\`, completed ones \`done\`, remaining \`pending\` (or \`skipped\`/\`failed\`).`,
    '- A checklist is strictly scoped to the current turn (single outer-loop run). Complete all remaining steps and call `checklist__update` so every item is resolved (`done`, `skipped`, or `failed`) BEFORE sending your final reply — never end a turn with items left `in_progress` or `pending`.',
    '- Batch checklist updates inside the same `run_js` call as your work to avoid extra turns.',
  ].join('\n');
}

/** 将最新清单 Markdown 快照写入可选本地路径（父目录不存在时自动递归创建）。 */
async function persistChecklistSnapshot(
  filePath: string,
  items: readonly ChecklistItem[]
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const content = items.length > 0 ? `${formatChecklistMarkdown(items)}\n` : '';
  await writeFile(filePath, content, 'utf8');
}

/** 将状态值映射为紧凑的单字符 Markdown 标记。 */
function statusMarker(status: ChecklistStatus): string {
  switch (status) {
    case 'done':
      return 'x';
    case 'in_progress':
      return '~';
    case 'skipped':
      return '-';
    case 'failed':
      return '!';
    default:
      return ' ';
  }
}
