import type { ModelMessage, ToolResultPart, ToolSet } from 'ai';
import type {
  AgentContext,
  AgentPromptInput,
  BlockSnippet,
  ContextCompactedEvent,
  ContextSnippet,
  EventSource,
  InstructionSnippet,
  ModelStepCompletedEvent,
  SnippetRemovedEvent,
  SnippetUpsertedEvent,
  StepMaterial,
  ToolCompletedEvent,
  ToolTraceSnapshot,
  TurnSnippet,
  Unsubscribe,
  UserMessageEvent,
} from '../contract/index.ts';
import { ToolTrace } from './tool-trace.ts';
import type { SnippetContextOptions } from './type/context.ts';

/**
 * 事件驱动的上下文聚合器（原材料层实现）：
 * 仅订阅 7 个纯内核领域事件（零 session 概念依赖），将用户消息、模型轮次、工具结果、裸系统指令与通用语义块
 * 聚合为 ContextSnippet[]，并在每轮 prepare() 时按 instruction / timeline 槽位投影渲染为发给模型的 StepMaterial。
 */
export class SnippetContext implements AgentContext {
  private readonly tools: ToolSet;
  /** 有序上下文基本单元映射（原生 Map 保留插入顺序且按 id 覆盖/删除均为 O(1)）。 */
  private readonly snippets = new Map<string, ContextSnippet>();
  /** 按轮次暂存本步已落定的工具结果，待 model.step.completed 到达时封箱成原子 TurnSnippet。 */
  private readonly pendingToolResults = new Map<number, ToolResultPart[]>();
  /** 暂存步内动态注入的 timeline 片段，等本步 TurnSnippet 封箱后按原序紧随追加以保护 KV Cache。 */
  private readonly pendingAfterTurn = new Map<string, ContextSnippet>();
  /** 独立维护的工具调用轨迹（含 reason 与错误信号及历次压缩前归档快照）。 */
  private readonly trace = new ToolTrace();
  /** 当前正在执行中的推理轮次编号（beginStep/prepare 置位，model.step.completed 复位）。 */
  private inFlightStep: number | null = null;
  private detachCurrent?: Unsubscribe;
  private messageSeq = 0;

  /** 初始化上下文聚合器，将核心系统指令写入基础 InstructionSnippet。 */
  constructor(options: SnippetContextOptions) {
    this.tools = options.tools;
    this.snippets.set('instruction:base', {
      id: 'instruction:base',
      kind: 'instruction',
      slot: 'instruction',
      content: options.instructions,
      createdAt: Date.now(),
      source: 'context',
    });
  }

  /** 主动订阅事件源并绑定全部核心领域事件聚合器；重复挂载时自动解绑旧订阅。 */
  attach(source: EventSource): Unsubscribe {
    this.detachCurrent?.();

    const unsubscribers: Unsubscribe[] = [
      source.on('user.message', (e) => this.onUserMessage(e)),
      source.on('tool.completed', (e) => this.onToolCompleted(e)),
      source.on('model.step.completed', (e) => this.onModelStepCompleted(e)),
      source.on('snippet.upserted', (e) => this.onSnippetUpserted(e)),
      source.on('snippet.removed', (e) => this.onSnippetRemoved(e)),
      source.on('context.compacted', (e) => this.onContextCompacted(e)),
      source.on('run.completed', () => this.onRunCompleted()),
    ];

    const detach: Unsubscribe = () => {
      for (const unsub of unsubscribers) unsub();
      if (this.detachCurrent === detach) {
        this.detachCurrent = undefined;
      }
    };
    this.detachCurrent = detach;

    return detach;
  }

  /** 标记上下文进入第 step 轮推理态，使步内动态 timeline 片段延后至本步封箱后追加。 */
  beginStep(step: number): void {
    this.inFlightStep = step;
  }

  /** 在不改变推理态的前提下投影当前 Snippet 集合，供 Cache-Safe Fork 压缩读取完整快照。 */
  snapshotMaterial(): StepMaterial {
    const { instructions, messages } = renderSnippets(this.snippets.values());
    return {
      instructions,
      messages,
      tools: this.tools,
    };
  }

  /** 为第 step 轮将当前 Snippet 集合投影渲染为不可变的 StepMaterial 快照。 */
  prepare(step: number): StepMaterial {
    this.beginStep(step);
    return this.snapshotMaterial();
  }

  /** 返回当前上下文层维护的独立 `toolTrace` 只读快照（等同于 `getToolTrace()`）。 */
  get toolTrace(): ToolTraceSnapshot {
    return this.trace.snapshot();
  }

  /** 返回当前已聚合的全部 Snippet 浅拷贝快照，便于外部审计与持久化。 */
  getSnippets(): readonly ContextSnippet[] {
    return [...this.snippets.values()];
  }

  /** 返回当前上下文层维护的独立 `toolTrace` 只读快照（含活跃窗口与历次压缩前归档快照）。 */
  getToolTrace(): ToolTraceSnapshot {
    return this.trace.snapshot();
  }

  /** 返回当前 timeline 槽位投影后的 ModelMessage 数组快照，便于测试与续聊读取。 */
  getMessages(): ModelMessage[] {
    return renderSnippets(this.snippets.values()).messages;
  }

  /** 处理 user.message 事件：拷贝消息数组封装为 MessageSnippet，若正处步内则暂存待本步封箱后追加。 */
  private onUserMessage(event: UserMessageEvent): void {
    const snippet: ContextSnippet = {
      id: `message:${++this.messageSeq}`,
      kind: 'message',
      slot: 'timeline',
      messages: [...event.payload.messages],
      createdAt: event.timestamp,
      source: event.source,
    };

    if (this.inFlightStep !== null) {
      this.pendingAfterTurn.set(snippet.id, snippet);
      return;
    }
    this.snippets.set(snippet.id, snippet);
  }

  /** 处理 tool.completed 事件：按轮次暂存工具结果分片并记录独立 `toolTrace` 条目。 */
  private onToolCompleted(event: ToolCompletedEvent): void {
    const bucket = this.pendingToolResults.get(event.step) ?? [];
    bucket.push(event.payload.record.resultPart);
    this.pendingToolResults.set(event.step, bucket);
    this.trace.recordToolCompleted(event);
  }

  /** 处理 model.step.completed 事件：取出同轮工具结果封箱为原子 TurnSnippet，提交 `toolTrace` 并冲刷步内延迟块。 */
  private onModelStepCompleted(event: ModelStepCompletedEvent): void {
    const toolResults = this.pendingToolResults.get(event.step) ?? [];
    this.pendingToolResults.delete(event.step);
    this.trace.commitStep(event.step);

    const turn: TurnSnippet = {
      id: `turn:${event.step}`,
      kind: 'turn',
      slot: 'timeline',
      step: event.step,
      assistantMessages: [...event.payload.responseMessages],
      toolResults,
      createdAt: event.timestamp,
      source: event.source,
    };
    this.snippets.set(turn.id, turn);

    // 将本步执行期间动态注入的 timeline 片段紧随 TurnSnippet 之后写入，保持时间线有序且不破坏前缀缓存
    for (const pending of this.pendingAfterTurn.values()) {
      this.snippets.set(pending.id, pending);
    }
    this.pendingAfterTurn.clear();
    this.inFlightStep = null;
  }

  /**
   * 处理 snippet.upserted 事件：
   * - 当 `slot === 'instruction'` 且省略 `tag` 时，直接原地更新裸文本 `InstructionSnippet`（如回放恢复 `instruction:base`）；
   * - 其余情况构造带 XML 标签边界的通用 `BlockSnippet`，步内动态 timeline 块先暂存待本步封箱后追加。
   */
  private onSnippetUpserted(event: SnippetUpsertedEvent): void {
    const slot = event.payload.slot ?? 'timeline';
    if (slot === 'instruction' && event.payload.tag === undefined) {
      const instruction: InstructionSnippet = {
        id: event.payload.id,
        kind: 'instruction',
        slot: 'instruction',
        content: event.payload.content,
        createdAt: event.timestamp,
        source: event.source,
      };
      this.snippets.set(instruction.id, instruction);
      return;
    }

    const snippet: BlockSnippet = {
      id: event.payload.id,
      kind: 'block',
      slot,
      tag: event.payload.tag ?? 'block',
      ...(event.payload.attrs ? { attrs: { ...event.payload.attrs } } : {}),
      content: event.payload.content,
      createdAt: event.timestamp,
      source: event.source,
    };

    if (slot === 'timeline' && this.inFlightStep !== null) {
      this.pendingAfterTurn.set(snippet.id, snippet);
      return;
    }
    this.snippets.set(snippet.id, snippet);
  }

  /** 处理 snippet.removed 事件：从已聚合集合与步内暂存区中同步 O(1) 移除指定 ID 的 Snippet。 */
  private onSnippetRemoved(event: SnippetRemovedEvent): void {
    this.snippets.delete(event.payload.id);
    this.pendingAfterTurn.delete(event.payload.id);
  }

  /**
   * 处理 context.compacted 事件：
   * 精确移除被折叠的旧时间线片段并在首个被移除位置原地插入 `<summary>` / `<pair_tip>` / `<explore_summary>` 块；
   * 若全量压缩附带独立留存的 `tips`，则紧随 `<summary>` 后写入 `<tips>` 经验块，
   * 同时完整保留系统指令、所有活跃扩展 BlockSnippet 及受保护的未闭合尾部轮次。
   */
  private onContextCompacted(event: ContextCompactedEvent): void {
    // 压缩折叠旧轮次前，先将对应轮次的 toolTrace 独立归档保存，避免随 TurnSnippet 一并丢失
    this.trace.archiveCompacted(event);

    const { summaryId, summary, tipsId, tips, reason, strategy, removedSnippetIds } = event.payload;
    const removedSet = new Set(removedSnippetIds);
    const isPair = reason === 'pair';
    const isExplore = reason === 'explore';
    const isLocal = isPair || isExplore;
    const localSteps = isPair
      ? extractRangeFromId(summaryId, 'context:pair:')
      : isExplore
        ? extractRangeFromId(summaryId, 'context:explore:')
        : undefined;
    const summaryHeader = isPair
      ? PAIR_COMPACTION_HANDOFF_HEADER
      : isExplore
        ? EXPLORE_COMPACTION_HANDOFF_HEADER
        : COMPACTION_HANDOFF_HEADER;
    const summaryTag = isPair ? 'pair_tip' : isExplore ? 'explore_summary' : 'summary';

    const summarySnippet: BlockSnippet = {
      id: summaryId,
      kind: 'block',
      slot: 'timeline',
      tag: summaryTag,
      attrs: {
        reason,
        strategy,
        ...(localSteps ? { steps: localSteps } : {}),
      },
      content: `${summaryHeader}\n\n${summary}`,
      createdAt: event.timestamp,
      source: event.source,
    };

    const resolvedTipsId = tipsId ?? DEFAULT_TIPS_SNIPPET_ID;
    const trimmedTips = !isLocal && tips ? tips.trim() : '';
    const tipsSnippet: BlockSnippet | undefined = trimmedTips
      ? {
          id: resolvedTipsId,
          kind: 'block',
          slot: 'timeline',
          tag: 'tips',
          attrs: { reason, strategy },
          content: `${TIPS_HANDOFF_HEADER}\n\n${trimmedTips}`,
          createdAt: event.timestamp,
          source: event.source,
        }
      : undefined;

    const previousEntries = [...this.snippets.entries()];
    this.snippets.clear();

    const insertReplacementBlocks = () => {
      this.snippets.set(summaryId, summarySnippet);
      if (tipsSnippet) this.snippets.set(tipsSnippet.id, tipsSnippet);
    };

    // 在首个被折叠片段的原位置写入新摘要块（及紧随其后的独立 tips 块），其余保留片段维持原有顺序
    let inserted = false;
    for (const [id, snippet] of previousEntries) {
      if (
        removedSet.has(id) ||
        id === summaryId ||
        (tipsSnippet !== undefined && id === tipsSnippet.id)
      ) {
        if (!inserted) {
          insertReplacementBlocks();
          inserted = true;
        }
        continue;
      }
      this.snippets.set(id, snippet);
    }

    if (!inserted) {
      insertReplacementBlocks();
    }
    for (const id of removedSet) {
      this.pendingAfterTurn.delete(id);
    }
  }

  /**
   * 处理 run.completed 事件：
   * 若本轮执行因急停或异常在步内提前退出（尚未发射 model.step.completed），
   * 原子回滚该半截步的未封箱工具缓存、复位 inFlightStep 并保住期间合法注入的外部片段。
   */
  private onRunCompleted(): void {
    if (this.inFlightStep === null) return;

    this.pendingToolResults.delete(this.inFlightStep);
    this.trace.rollbackStep(this.inFlightStep);
    for (const pending of this.pendingAfterTurn.values()) {
      this.snippets.set(pending.id, pending);
    }
    this.pendingAfterTurn.clear();
    this.inFlightStep = null;
  }
}

const DEFAULT_TIPS_SNIPPET_ID = 'context:tips';

const COMPACTION_HANDOFF_HEADER =
  'Earlier conversation history was compacted into the checkpoint summary below. Continue seamlessly from this state without repeating already completed work.';

const PAIR_COMPACTION_HANDOFF_HEADER =
  'A resolved error-fix loop was compacted into the concise tip below. Follow the tip to avoid repeating the mistake and keep the persisted workspace changes in mind.';

const EXPLORE_COMPACTION_HANDOFF_HEADER =
  'An exploration phase was compacted into the timeline-indexed codebase and environment map below. Newer step ranges and subsequent build edits supersede earlier findings if they conflict.';

const TIPS_HANDOFF_HEADER =
  'Distilled reusable tips preserved from earlier resolved error-fix loops. Follow these rules strictly to avoid repeating past mistakes.';

/** 从 `<prefix><start>-<end>` 形式的局部压缩块 ID 中提取步数区间标签。 */
function extractRangeFromId(summaryId: string, prefix: string): string | undefined {
  if (!summaryId.startsWith(prefix)) return undefined;
  const range = summaryId.slice(prefix.length).trim();
  return /^\d+-\d+$/.test(range) ? range : undefined;
}

/** 将二选一的 prompt 或 messages 归一化为独立的 ModelMessage 数组副本，供发射 user.message 事件使用。 */
export function normalizePromptInput(input: AgentPromptInput): ModelMessage[] {
  if (input.messages !== undefined) {
    return [...input.messages];
  }
  return [{ role: 'user', content: input.prompt }];
}

/** 将 Snippet 集合按 instruction / timeline 两个槽位投影渲染为系统指令文本与消息序列。 */
function renderSnippets(snippets: Iterable<ContextSnippet>): {
  instructions: string;
  messages: ModelMessage[];
} {
  const instructionParts: string[] = [];
  const messages: ModelMessage[] = [];

  // 按槽位分别投影：instruction 拼成稳定前缀，timeline 按序展开为标准 ModelMessage
  for (const snippet of snippets) {
    if (snippet.slot === 'instruction') {
      if (snippet.kind === 'instruction') {
        instructionParts.push(snippet.content);
      } else if (snippet.kind === 'block') {
        instructionParts.push(formatBlockSnippet(snippet));
      }
      continue;
    }
    messages.push(...renderTimelineSnippet(snippet));
  }

  return {
    instructions: instructionParts.join('\n\n'),
    messages,
  };
}

/** 将单个 timeline 槽位的 Snippet 展开为对应的 ModelMessage 数组片段（供逻辑与冻结双视图共享）。 */
export function renderTimelineSnippet(snippet: ContextSnippet): ModelMessage[] {
  switch (snippet.kind) {
    case 'message':
      return [...snippet.messages];
    case 'turn': {
      const out: ModelMessage[] = [...snippet.assistantMessages];
      if (snippet.toolResults.length > 0) {
        out.push({ role: 'tool', content: [...snippet.toolResults] });
      }
      return out;
    }
    case 'block':
      return [{ role: 'user', content: formatBlockSnippet(snippet) }];
    default:
      return [];
  }
}

/** 将通用 BlockSnippet 格式化为带 XML 边界标签与可选属性的结构化文本块。 */
export function formatBlockSnippet(block: BlockSnippet): string {
  const attrPairs = Object.entries(block.attrs ?? {}).map(([k, v]) => `${k}="${escapeAttr(v)}"`);
  const openTag = attrPairs.length > 0 ? `<${block.tag} ${attrPairs.join(' ')}>` : `<${block.tag}>`;
  return `${openTag}\n${block.content}\n</${block.tag}>`;
}

/** 转义 XML 属性值中的双引号与换行，防止破坏标签边界结构。 */
function escapeAttr(value: string): string {
  return value.replace(/"/g, '&quot;').replace(/\r?\n/g, ' ');
}
