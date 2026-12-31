import type { ModelMessage, ToolSet } from 'ai';
import type {
  AgentContext,
  BlockSnippet,
  ContextCompactedEvent,
  ContextSnippet,
  EventSource,
  InstructionSnippet,
  StepMaterial,
  ToolTraceSnapshot,
  Unsubscribe,
} from '../contract/index.ts';
import { formatBlockSnippet, renderTimelineSnippet } from './snippet-context.ts';

/** 冻结物理时间线中的单个消息段（可选绑定来源 `snippetId`，便于 Pair 局部压缩精准原地挖除替换而不动前置缓存）。 */
interface FrozenMessageSegment {
  snippetId?: string;
  messages: ModelMessage[];
}

/**
 * 冻结前缀上下文装饰器（物理缓存视图）：
 * 包装任意逻辑态 AgentContext（如 SnippetContext），在第 0 轮拍板冻结系统前缀与工具声明，
 * 后续每轮仅同步轮次态（免去全量重渲染），对比第 n 轮与第 n+1 轮逻辑快照的 Snippet 级语义差异，
 * 将破坏前缀的变更转为 `<context_update>` 用户消息追加到队尾，严格保持前缀 Append-Only 以保 KV Cache；
 * 当发生 Pair 局部压缩时直接在分段列表中原地挖除被折叠轮次并替换为 `<pair_tip>`，绝不重排前置已冻结片段。
 */
export class FrozenPrefixContext implements AgentContext {
  private readonly logical: AgentContext;
  /** 首轮拍板冻结的顶层系统提示词（在全量 rebaseline() 前永不修改）。 */
  private frozenInstructions: string | null = null;
  /** 首轮拍板冻结的工具 Schema 声明（跨轮复用，避免重复调用里层全量渲染）。 */
  private frozenTools: ToolSet | null = null;
  /** 按来源 Snippet 分段维护的物理消息时间线，支持前缀零击穿与 Pair 局部原地替换。 */
  private frozenSegments: FrozenMessageSegment[] = [];
  /** 上一轮（第 n 轮）已同步的逻辑 Snippet 快照，用于与第 n+1 轮做 O(N) 语义对比。 */
  private lastLogicalById = new Map<string, ContextSnippet>();

  /** 绑定底层负责维护“逻辑上应有状态”的 AgentContext 实例。 */
  constructor(logical: AgentContext) {
    this.logical = logical;
  }

  /** 透传底层事件订阅：Pair 局部压缩仅在冻结段内原地挖除替换以保前置 KV Cache，全量压缩则触发 rebaseline()。 */
  attach(source: EventSource): Unsubscribe {
    const detachLogical = this.logical.attach(source);
    const detachCompacted = source.on('context.compacted', (event) => {
      if (event.payload.reason === 'pair') {
        this.applyPairCompaction(event);
        return;
      }
      this.rebaseline();
    });

    return () => {
      detachCompacted();
      detachLogical();
    };
  }

  /** 将轮次开始信号透传给底层逻辑视图，支持装饰器多层嵌套组合。 */
  beginStep(step: number): void {
    this.logical.beginStep?.(step);
  }

  /** 在不切换推理态的前提下对齐增量并返回与当前热 KV Cache 字节一致的 StepMaterial（供 Cache-Safe Fork 使用）。 */
  async snapshotMaterial(): Promise<StepMaterial> {
    if (this.frozenInstructions === null) {
      const baseline = this.logical.snapshotMaterial
        ? await this.logical.snapshotMaterial()
        : await this.logical.prepare(0);
      this.captureBaseline(baseline, this.logical.getSnippets());
    } else {
      this.appendRoundDelta(this.logical.getSnippets());
    }

    return {
      instructions: this.frozenInstructions!,
      messages: this.flattenFrozenMessages(),
      tools: this.frozenTools!,
    };
  }

  /**
   * 为第 step 轮生成 KV Cache 友好的不可变 StepMaterial：
   * 首轮拍板建立冻结前缀；后续轮次直接通过 beginStep 同步轮次态并仅追加增量差异（零全量重渲染）。
   */
  async prepare(step: number): Promise<StepMaterial> {
    if (this.frozenInstructions === null) {
      const baseline = await this.logical.prepare(step);
      this.captureBaseline(baseline, this.logical.getSnippets());
    } else {
      const tools = await this.syncStepAndGetTools(step);
      this.frozenTools = tools;
      this.appendRoundDelta(this.logical.getSnippets());
    }

    return {
      instructions: this.frozenInstructions!,
      messages: this.flattenFrozenMessages(),
      tools: this.frozenTools!,
    };
  }

  /** 返回底层逻辑视图维护的独立 `toolTrace` 只读快照（等同于 `getToolTrace()`）。 */
  get toolTrace(): ToolTraceSnapshot {
    return this.logical.getToolTrace();
  }

  /** 返回底层逻辑视图的真实 Snippet[] 快照（供审计、持久化与压缩使用）。 */
  getSnippets(): readonly ContextSnippet[] {
    return this.logical.getSnippets();
  }

  /** 返回底层逻辑视图维护的独立 `toolTrace` 只读快照（含活跃窗口与历次压缩前归档快照）。 */
  getToolTrace(): ToolTraceSnapshot {
    return this.logical.getToolTrace();
  }

  /** 清空冻结缓存态，使下一轮 prepare() 基于最新逻辑视图重新拍板生成干净前缀（用于全量上下文压缩/重置）。 */
  rebaseline(): void {
    this.frozenInstructions = null;
    this.frozenTools = null;
    this.frozenSegments = [];
    this.lastLogicalById.clear();
  }

  /** 首轮拍板：冻结系统指令、工具声明与分段消息基线，并记录第 0 轮逻辑快照。 */
  private captureBaseline(material: StepMaterial, snippets: readonly ContextSnippet[]): void {
    this.frozenInstructions = material.instructions;
    this.frozenTools = material.tools;
    this.frozenSegments = buildBaselineSegments(material.messages, snippets);
    this.lastLogicalById = new Map(snippets.map((snippet) => [snippet.id, snippet]));
  }

  /**
   * 响应 Pair 局部压缩：绝不触发整本重排，仅在 `frozenSegments` 中精准挖除 `removedSnippetIds` 对应轮次，
   * 并在首个被移除轮次的原位插入 `<pair_tip>` 段，保证前置所有已冻结页（含旧版 checklist 与既有 diff）逐字节不变。
   */
  private applyPairCompaction(event: ContextCompactedEvent): void {
    if (this.frozenInstructions === null) return;

    const { summaryId, removedSnippetIds } = event.payload;
    if (removedSnippetIds.length === 0) return;

    const summarySnippet = this.logical.getSnippets().find((snippet) => snippet.id === summaryId);
    if (!summarySnippet || summarySnippet.slot !== 'timeline') {
      this.rebaseline();
      return;
    }

    const removedSet = new Set(removedSnippetIds);
    const removedFound = new Set<string>();
    const nextSegments: FrozenMessageSegment[] = [];
    let inserted = false;

    for (const segment of this.frozenSegments) {
      const segId = segment.snippetId;
      if (segId !== undefined && (removedSet.has(segId) || segId === summaryId)) {
        if (removedSet.has(segId)) removedFound.add(segId);
        if (!inserted) {
          nextSegments.push({
            snippetId: summaryId,
            messages: renderTimelineSnippet(summarySnippet),
          });
          inserted = true;
        }
        continue;
      }
      nextSegments.push(segment);
    }

    // 仅当全部待移除片段均在当前冻结段中精确命中时执行原地替换，否则安全回退全量 rebaseline()
    if (!inserted || removedFound.size !== removedSet.size) {
      this.rebaseline();
      return;
    }

    this.frozenSegments = nextSegments;
    for (const id of removedSet) {
      this.lastLogicalById.delete(id);
    }
    this.lastLogicalById.set(summaryId, summarySnippet);
  }

  /** 将当前全部分段展平为不可变 ModelMessage 数组副本供生产层直接发送。 */
  private flattenFrozenMessages(): ModelMessage[] {
    const out: ModelMessage[] = [];
    for (const segment of this.frozenSegments) {
      out.push(...segment.messages);
    }
    return out;
  }

  /** 后续轮次优先调用轻量 beginStep(step) 跳过里层全量渲染；若自定义里层未实现则回退 prepare()。 */
  private async syncStepAndGetTools(step: number): Promise<ToolSet> {
    if (this.logical.beginStep) {
      this.logical.beginStep(step);
      return this.frozenTools!;
    }
    const fallback = await this.logical.prepare(step);
    return fallback.tools;
  }

  /**
   * 对比第 n 轮与第 n+1 轮逻辑快照，按三阶段严格顺序追加到冻结队尾：
   * 1) 本轮新封箱的 TurnSnippet（保证 [assistant, tool] 成对落地）；
   * 2) 已冻结前缀或旧块的变更/删除以及新增 instruction 块（打包为单条 <context_update> 用户消息）；
   * 3) 正常新增的 timeline BlockSnippet 与 MessageSnippet。
   */
  private appendRoundDelta(currentSnippets: readonly ContextSnippet[]): void {
    const currentById = new Map(currentSnippets.map((snippet) => [snippet.id, snippet]));

    // 阶段 1：先追加新封箱的 TurnSnippet，确保工具回复严格紧随对应 assistant 之后
    for (const snippet of currentSnippets) {
      if (snippet.kind !== 'turn' || this.lastLogicalById.has(snippet.id)) continue;
      this.frozenSegments.push({
        snippetId: snippet.id,
        messages: renderTimelineSnippet(snippet),
      });
    }

    // 阶段 2：收集全部会破坏前缀的语义 diff（旧项更新/删除 + 冻结后新增的 instruction 项）
    const diffBlocks = collectPrefixDiffs(this.lastLogicalById, currentSnippets, currentById);
    if (diffBlocks.length > 0) {
      this.frozenSegments.push({
        messages: [{ role: 'user', content: diffBlocks.join('\n\n') }],
      });
    }

    // 阶段 3：追加新产生的 timeline 语义块与新用户消息（天然位于队尾，无需外包 diff 标签）
    for (const snippet of currentSnippets) {
      if (this.lastLogicalById.has(snippet.id) || snippet.slot !== 'timeline') continue;
      if (snippet.kind === 'block' || snippet.kind === 'message') {
        this.frozenSegments.push({
          snippetId: snippet.id,
          messages: renderTimelineSnippet(snippet),
        });
      }
    }

    this.lastLogicalById = currentById;
  }
}

/** 将首轮拍板产出的基线消息按 `timeline` Snippet 归属切分为可追踪分段（不匹配自定义上下文时降级为单段）。 */
function buildBaselineSegments(
  baselineMessages: readonly ModelMessage[],
  snippets: readonly ContextSnippet[]
): FrozenMessageSegment[] {
  const segments: FrozenMessageSegment[] = [];
  let renderedCount = 0;

  for (const snippet of snippets) {
    if (snippet.slot !== 'timeline') continue;
    const rendered = renderTimelineSnippet(snippet);
    if (rendered.length === 0) continue;
    segments.push({ snippetId: snippet.id, messages: rendered });
    renderedCount += rendered.length;
  }

  if (renderedCount === baselineMessages.length) {
    return segments;
  }
  return baselineMessages.length > 0 ? [{ messages: [...baselineMessages] }] : [];
}

/** 对比第 n 轮与第 n+1 轮逻辑视图，生成全部前缀变更对应的 `<context_update>` 文本块列表。 */
function collectPrefixDiffs(
  previousById: ReadonlyMap<string, ContextSnippet>,
  currentSnippets: readonly ContextSnippet[],
  currentById: ReadonlyMap<string, ContextSnippet>
): string[] {
  const diffs: string[] = [];

  // 检查上一轮已存在的 Snippet 是否被删除或原地修改
  for (const [id, prev] of previousById) {
    const next = currentById.get(id);
    if (!next) {
      if (prev.kind === 'instruction' || prev.kind === 'block') {
        diffs.push(formatRemovedDiff(prev));
      }
      continue;
    }

    if ((next.kind === 'instruction' || next.kind === 'block') && !isSameContextBlock(prev, next)) {
      diffs.push(formatUpsertDiff('updated', next));
    }
  }

  // 检查冻结之后才新增到 instruction 槽位的 Snippet（不能改写 system 前缀，转为队尾增量追加）
  for (const snippet of currentSnippets) {
    if (previousById.has(snippet.id) || snippet.slot !== 'instruction') continue;
    if (snippet.kind === 'instruction' || snippet.kind === 'block') {
      diffs.push(formatUpsertDiff('added', snippet));
    }
  }

  return diffs;
}

/** 判断两个同 ID 的指令或语义块在渲染语义上是否完全一致（一致时跳过 diff 避免冗余 Token）。 */
function isSameContextBlock(prev: ContextSnippet, next: InstructionSnippet | BlockSnippet): boolean {
  if (prev.kind !== next.kind || prev.slot !== next.slot) return false;
  if (prev.kind === 'instruction' && next.kind === 'instruction') {
    return prev.content === next.content;
  }
  if (prev.kind === 'block' && next.kind === 'block') {
    if (prev.tag !== next.tag || prev.content !== next.content) return false;
    return isSameRecord(prev.attrs, next.attrs);
  }
  return false;
}

/** 比较两个可选字符串键值对映射是否逐项相等。 */
function isSameRecord(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined
): boolean {
  const keysA = Object.keys(a ?? {});
  const keysB = Object.keys(b ?? {});
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => a?.[key] === b?.[key]);
}

/** 格式化新增或原地更新的语义块 diff 文本。 */
function formatUpsertDiff(
  action: 'added' | 'updated',
  snippet: InstructionSnippet | BlockSnippet
): string {
  const tag = snippet.kind === 'instruction' ? 'instruction' : snippet.tag;
  const body = snippet.kind === 'instruction' ? snippet.content : formatBlockSnippet(snippet);
  return `<context_update action="${action}" id="${snippet.id}" tag="${tag}">\n${body}\n</context_update>`;
}

/** 格式化已卸载/删除的语义块 diff 文本，明确提示模型忽略先前对应 ID 的旧指令。 */
function formatRemovedDiff(snippet: InstructionSnippet | BlockSnippet): string {
  const tag = snippet.kind === 'instruction' ? 'instruction' : snippet.tag;
  return `<context_update action="removed" id="${snippet.id}" tag="${tag}">\nThe earlier block "${snippet.id}" has been removed and is no longer active. Ignore it from now on.\n</context_update>`;
}
