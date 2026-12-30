import { generateText, type LanguageModel } from 'ai';
import type {
  AgentContext,
  BlockSnippet,
  CompactionProducer,
  CompactionResult,
  CompactOptions,
  ContextSnippet,
  EventBus,
  ModelProviderOptions,
  ToolTraceEntry,
  ToolTraceExploreRun,
  ToolTracePair,
  ToolTraceSnapshot,
} from '../contract/index.ts';
import { estimateTokenCount, truncateToTokenBudget } from '../shared/tokens.ts';
import type {
  AiSdkCompactionProducerOptions,
  SummaryGenerationResult,
} from './type/compaction.ts';
import { stripReasoningPartsFromMessages } from './agent-loop.ts';

export { estimateTokenCount };

/** 默认写入上下文的全量压缩摘要块 ID（跨多次压缩幂等覆盖更新）。 */
export const DEFAULT_SUMMARY_SNIPPET_ID = 'context:summary';
/** 默认写入上下文的独立纯避坑经验块 ID（跨多次全量压缩独立留存，受 10K token 上限保护）。 */
export const DEFAULT_TIPS_SNIPPET_ID = 'context:tips';
/** 突变 Pair 局部压缩生成的原位 Tip 块 ID 前缀（格式 `context:pair:<start>-<end>`）。 */
export const PAIR_SUMMARY_SNIPPET_PREFIX = 'context:pair:';
/** Explore 局部压缩生成的原位时间线探索块 ID 前缀（格式 `context:explore:<start>-<end>`）。 */
export const EXPLORE_SUMMARY_SNIPPET_PREFIX = 'context:explore:';

/** 全量压缩独立保留的纯 Tip 经验块默认 Token 上限（10K tokens）。 */
export const DEFAULT_MAX_TIPS_TOKENS = 10_000;
/** Explore 局部压缩产出的时间线事实块默认 Token 上限（10K tokens）。 */
export const DEFAULT_MAX_EXPLORE_TOKENS = 10_000;
/** 全量压缩主线交接摘要（`context:summary`）的默认 Token 上限（20K tokens）。 */
export const DEFAULT_MAX_SUMMARY_TOKENS = 20_000;

const DEFAULT_MAX_FALLBACK_CHARS = 120_000;
/** 单条助手消息（剥离 reasoning 后）在独立/局部压缩序列化时的字符上限。 */
const MAX_ASSISTANT_PART_CHARS = 12_000;
/** 单条工具输出或上下文块在独立/局部压缩序列化时的字符上限（超长时留头留尾保留报错栈）。 */
const MAX_TOOL_RESULT_CHARS = 12_000;

/**
 * 独立上下文压缩生产器（基于 Vercel AI SDK `generateText`）：
 * - 全量压缩：主摘要 `context:summary`（≤20K，聚焦用户输入/需求/背景/强烈反馈、`build` 主线上下文与综合核验后的时间线探索事实）
 *   + 独立 `context:tips`（≤10K，纯避坑经验无损穿透不二次压缩），
 *   优先走 Cache-Safe Fork 复用热前缀，显式告知模型哪些内容已独立保留不得重复，并保护尾部未闭合排错现场；
 * - Pair 局部压缩使用高思考模型（`pairModel` / `high`），提炼结构化 `<tip>` 与可选 `<workspace_changes>`；
 * - Explore 局部压缩使用高思考模型，将重度连续 `explore(ok)` 浓缩为带 `[steps A..B]` 时间线索引的事实地图（≤10K）。
 */
export class AiSdkCompactionProducer implements CompactionProducer {
  private readonly model: LanguageModel;
  private readonly providerOptions?: ModelProviderOptions;
  private readonly pairModel: LanguageModel;
  private readonly pairProviderOptions?: ModelProviderOptions;
  private readonly preserveReasoning: boolean;
  private readonly summaryId: string;
  private readonly tipsId: string;
  private readonly maxTipsTokens: number;
  private readonly maxExploreTokens: number;
  private readonly maxSummaryTokens: number;
  private readonly maxFallbackChars: number;

  /** 初始化压缩生产器，绑定全量压缩模型、高思考局部/蒸馏模型与 Token 预算上限。 */
  constructor(options: AiSdkCompactionProducerOptions) {
    this.model = options.model;
    this.providerOptions = options.providerOptions;
    this.pairModel = options.pairModel ?? options.model;
    this.pairProviderOptions = options.pairProviderOptions ?? options.providerOptions;
    this.preserveReasoning = options.preserveReasoning !== false;
    this.summaryId = options.summaryId ?? DEFAULT_SUMMARY_SNIPPET_ID;
    this.tipsId = options.tipsId ?? DEFAULT_TIPS_SNIPPET_ID;
    this.maxTipsTokens = options.maxTipsTokens ?? DEFAULT_MAX_TIPS_TOKENS;
    this.maxExploreTokens = options.maxExploreTokens ?? DEFAULT_MAX_EXPLORE_TOKENS;
    this.maxSummaryTokens = options.maxSummaryTokens ?? DEFAULT_MAX_SUMMARY_TOKENS;
    this.maxFallbackChars = options.maxFallbackChars ?? DEFAULT_MAX_FALLBACK_CHARS;
  }

  /**
   * 公开主入口：分发执行 Pair 局部压缩、Explore 局部压缩或全量压缩，完成后发射 `context.compacted` 领域事件。
   * 主流程：dispatch(pair | explore | full) -> collectScope -> consolidateTips -> generateSummary -> emit(context.compacted)。
   */
  async compact(
    context: AgentContext,
    eventBus: EventBus,
    options: CompactOptions = {}
  ): Promise<CompactionResult> {
    if (options.reason === 'pair') {
      return this.compactPair(context, eventBus, options);
    }
    if (options.reason === 'explore') {
      return this.compactExplore(context, eventBus, options);
    }

    const reason = options.reason ?? 'manual';
    const beforeInputTokens = options.beforeInputTokens ?? 0;
    const allSnippets = context.getSnippets();
    const trace = context.getToolTrace();
    const scope = collectFullCompactionScope(allSnippets, trace, this.summaryId, this.tipsId);

    // 仅当存在至少一条未折叠的对话消息、轮次或待吸收局部压缩块时才发起全量压缩，避免空会话或重复空转
    const hasNewDialogue = scope.collapsible.some(
      (s) =>
        s.kind === 'message' ||
        s.kind === 'turn' ||
        (s.kind === 'block' &&
          (s.id.startsWith(PAIR_SUMMARY_SNIPPET_PREFIX) ||
            s.id.startsWith(EXPLORE_SUMMARY_SNIPPET_PREFIX)))
    );
    if (!hasNewDialogue) {
      return {
        compacted: false,
        removedCount: 0,
        beforeInputTokens,
        skippedReason: 'nothing_to_compact',
      };
    }

    // 1. 独立抽取并保鲜纯 Tip 经验块（≤10K），绝不交给全量主摘要二次概括；Explore 局部压缩块纳入全量压缩综合核验与时间线整合
    const consolidatedTips = await this.consolidateTips(scope.collapsible, options.signal);

    // 2. 收集已独立保鲜的 Tip 区间清单与 toolTrace 轨迹地图，明确告知全量压缩模型哪些内容不用重复、探索结论保留时间线索引
    const preservedTipRanges = collectPreservedRanges(
      scope.collapsible,
      PAIR_SUMMARY_SNIPPET_PREFIX,
      this.tipsId
    );
    const trajectoryMap = buildTrajectoryMap(
      trace,
      allSnippets,
      new Set(scope.collapsible.map((s) => s.id)),
      scope.keptTailSteps
    );

    const generated = await this.generateSummary(context, scope.collapsible, {
      focus: options.focus,
      trajectoryMap,
      keptTailSteps: scope.keptTailSteps,
      preservedTipRanges,
      hasExtractedTips: consolidatedTips !== undefined,
      signal: options.signal,
    });
    const boundedSummary = await this.enforceSummaryTokenBudget(generated.summary, options.signal);
    const removedSnippetIds = scope.collapsible.map((s) => s.id);

    await eventBus.emit({
      type: 'context.compacted',
      source: 'producer',
      ...(options.step !== undefined ? { step: options.step } : {}),
      timestamp: Date.now(),
      payload: {
        summaryId: this.summaryId,
        summary: boundedSummary,
        ...(consolidatedTips !== undefined
          ? { tipsId: this.tipsId, tips: consolidatedTips }
          : {}),
        reason,
        strategy: generated.strategy,
        removedSnippetIds,
        beforeInputTokens,
        ...(generated.usage ? { usage: generated.usage } : {}),
        ...(options.focus ? { focus: options.focus } : {}),
      },
    });

    return {
      compacted: true,
      strategy: generated.strategy,
      summaryId: this.summaryId,
      summary: boundedSummary,
      ...(consolidatedTips !== undefined
        ? { tipsId: this.tipsId, tips: consolidatedTips }
        : {}),
      removedCount: removedSnippetIds.length,
      beforeInputTokens,
      ...(generated.usage ? { usage: generated.usage } : {}),
    };
  }

  /**
   * 突变 Pair 局部在线压缩：仅对已闭合的 `[startStep, endStep]` 负向→正向轮次使用 `pairModel`（high）
   * 提炼结构化 `<tip>` 与可选 `<workspace_changes>`，并发射 `reason='pair'` 的原位替换事件。
   */
  private async compactPair(
    context: AgentContext,
    eventBus: EventBus,
    options: CompactOptions
  ): Promise<CompactionResult> {
    const beforeInputTokens = options.beforeInputTokens ?? 0;
    const pair = options.pair;
    if (!pair) {
      return {
        compacted: false,
        removedCount: 0,
        beforeInputTokens,
        skippedReason: 'missing_pair',
      };
    }

    const allSnippets = context.getSnippets();
    const pairSnippets = collectStepRangeSnippets(allSnippets, pair.startStep, pair.endStep);
    if (pairSnippets.length === 0) {
      return {
        compacted: false,
        removedCount: 0,
        beforeInputTokens,
        skippedReason: 'nothing_to_compact',
      };
    }

    options.signal?.throwIfAborted();
    const precedingSnippet =
      pair.precedingStep !== undefined && pair.precedingStep < pair.startStep
        ? findTurnSnippet(allSnippets, pair.precedingStep)
        : undefined;
    const recoverySnippet = findTurnSnippet(allSnippets, pair.positiveStep);
    const transcript = serializeSnippetsForFallback(pairSnippets, this.maxFallbackChars);
    const precedingTranscript = precedingSnippet
      ? serializeSnippetsForFallback(
          [precedingSnippet],
          MAX_ASSISTANT_PART_CHARS + MAX_TOOL_RESULT_CHARS
        )
      : undefined;
    const recoveryTranscript = recoverySnippet
      ? serializeSnippetsForFallback(
          [recoverySnippet],
          MAX_ASSISTANT_PART_CHARS + MAX_TOOL_RESULT_CHARS
        )
      : undefined;

    const result = await generateText({
      model: this.pairModel,
      system: PAIR_COMPACT_SYSTEM,
      prompt: buildPairCompactPrompt(pair, transcript, precedingTranscript, recoveryTranscript),
      ...(this.pairProviderOptions ? { providerOptions: this.pairProviderOptions } : {}),
      ...(options.signal ? { abortSignal: options.signal } : {}),
    });

    const summary = result.text.trim();
    if (!summary) {
      throw new Error('Pair compaction model returned an empty summary');
    }

    const summaryId = `${PAIR_SUMMARY_SNIPPET_PREFIX}${pair.startStep}-${pair.endStep}`;
    const removedSnippetIds = pairSnippets.map((snippet) => snippet.id);

    await eventBus.emit({
      type: 'context.compacted',
      source: 'producer',
      ...(options.step !== undefined ? { step: options.step } : {}),
      timestamp: Date.now(),
      payload: {
        summaryId,
        summary,
        reason: 'pair',
        strategy: 'standalone',
        removedSnippetIds,
        beforeInputTokens,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    });

    return {
      compacted: true,
      strategy: 'standalone',
      summaryId,
      summary,
      removedCount: removedSnippetIds.length,
      beforeInputTokens,
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }

  /**
   * 重度 Explore 局部在线压缩：仅对连续纯成功 `explore(ok)` 区间 `[startStep, endStep]` 使用 `pairModel`（high）
   * 提炼带 `[steps A..B]` 时间线索引的精确代码/环境事实地图（受 `maxExploreTokens` 10K 上限约束），并保留出口步作只读参考。
   */
  private async compactExplore(
    context: AgentContext,
    eventBus: EventBus,
    options: CompactOptions
  ): Promise<CompactionResult> {
    const beforeInputTokens = options.beforeInputTokens ?? 0;
    const exploreRun = options.exploreRun;
    if (!exploreRun) {
      return {
        compacted: false,
        removedCount: 0,
        beforeInputTokens,
        skippedReason: 'missing_explore_run',
      };
    }

    const allSnippets = context.getSnippets();
    const exploreSnippets = collectStepRangeSnippets(
      allSnippets,
      exploreRun.startStep,
      exploreRun.endStep
    );
    if (exploreSnippets.length === 0) {
      return {
        compacted: false,
        removedCount: 0,
        beforeInputTokens,
        skippedReason: 'nothing_to_compact',
      };
    }

    options.signal?.throwIfAborted();
    const followingSnippet =
      exploreRun.nextStep !== undefined
        ? findTurnSnippet(allSnippets, exploreRun.nextStep)
        : undefined;
    const transcript = serializeSnippetsForFallback(exploreSnippets, this.maxFallbackChars);
    const followingTranscript = followingSnippet
      ? serializeSnippetsForFallback(
          [followingSnippet],
          MAX_ASSISTANT_PART_CHARS + MAX_TOOL_RESULT_CHARS
        )
      : undefined;

    const result = await generateText({
      model: this.pairModel,
      system: EXPLORE_COMPACT_SYSTEM,
      prompt: buildExploreCompactPrompt(
        exploreRun,
        transcript,
        followingTranscript,
        options.exploreTrigger ?? 'transition',
        this.maxExploreTokens
      ),
      ...(this.pairProviderOptions ? { providerOptions: this.pairProviderOptions } : {}),
      ...(options.signal ? { abortSignal: options.signal } : {}),
    });

    const rawSummary = result.text.trim();
    if (!rawSummary) {
      throw new Error('Explore compaction model returned an empty summary');
    }

    // 强制带上 `[steps A..B]` 时间线索引标题，让主模型与后续全量压缩一眼辨识探索发现的新旧时效
    const timelineHeading = formatExploreTimelineHeading(exploreRun.startStep, exploreRun.endStep);
    const indexedSummary = rawSummary.startsWith(timelineHeading)
      ? rawSummary
      : `${timelineHeading}\n${rawSummary}`;
    const summary = truncateToTokenBudget(indexedSummary, this.maxExploreTokens);
    const summaryId = `${EXPLORE_SUMMARY_SNIPPET_PREFIX}${exploreRun.startStep}-${exploreRun.endStep}`;
    const removedSnippetIds = exploreSnippets.map((snippet) => snippet.id);

    await eventBus.emit({
      type: 'context.compacted',
      source: 'producer',
      ...(options.step !== undefined ? { step: options.step } : {}),
      timestamp: Date.now(),
      payload: {
        summaryId,
        summary,
        reason: 'explore',
        strategy: 'standalone',
        removedSnippetIds,
        beforeInputTokens,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    });

    return {
      compacted: true,
      strategy: 'standalone',
      summaryId,
      summary,
      removedCount: removedSnippetIds.length,
      beforeInputTokens,
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }

  /**
   * 汇总待折叠区间内既有的 `context:tips` 与所有 `context:pair:*` 中的纯 Tip 经验：
   * - 总估算 Token 不超过 `maxTipsTokens`（默认 10K）时零损直留，不做二次转述；
   * - 超出上限时调用 `pairModel`（high）去重合并、淘汰过期项并压缩回预算内，失败或仍超限时按保新汰旧硬截断兜底。
   */
  private async consolidateTips(
    collapsible: readonly ContextSnippet[],
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const rawEntries: string[] = [];

    for (const snippet of collapsible) {
      if (snippet.kind !== 'block') continue;
      if (snippet.id === this.tipsId) {
        rawEntries.push(...parseStoredTipsEntries(snippet.content));
      } else if (snippet.id.startsWith(PAIR_SUMMARY_SNIPPET_PREFIX)) {
        const extracted = extractPureTipFromPairContent(snippet.content);
        if (extracted) rawEntries.push(extracted);
      }
    }

    const uniqueEntries = deduplicateEntries(rawEntries);
    if (uniqueEntries.length === 0) return undefined;

    const merged = formatTipBulletList(uniqueEntries);
    if (estimateTokenCount(merged) <= this.maxTipsTokens) {
      return merged;
    }

    // 超出 10K token 上限时，用高思考模型合并同类坑并淘汰过时条目，严格压回预算内
    signal?.throwIfAborted();
    try {
      const distilledRes = await generateText({
        model: this.pairModel,
        system: TIPS_DISTILL_SYSTEM,
        prompt: buildTipsDistillPrompt(merged, this.maxTipsTokens),
        ...(this.pairProviderOptions ? { providerOptions: this.pairProviderOptions } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
      const distilled = distilledRes.text.trim();
      if (distilled) {
        if (estimateTokenCount(distilled) <= this.maxTipsTokens) {
          return distilled;
        }
        const parsedDistilled = parseStoredTipsEntries(distilled);
        return trimTipsToTokenBudget(
          parsedDistilled.length > 0 ? parsedDistilled : [distilled],
          this.maxTipsTokens
        );
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      // 蒸馏调用异常时安全降级为按预算保新汰旧硬截断，不阻断主全量压缩流程
    }

    return trimTipsToTokenBudget(uniqueEntries, this.maxTipsTokens);
  }

  /** 确保全量压缩主摘要（`context:summary`）严格落入 `maxSummaryTokens`（默认 20K）预算内。 */
  private async enforceSummaryTokenBudget(
    summary: string,
    signal?: AbortSignal
  ): Promise<string> {
    if (estimateTokenCount(summary) <= this.maxSummaryTokens) {
      return summary;
    }

    signal?.throwIfAborted();
    try {
      const tightened = await generateText({
        model: this.pairModel,
        system: STANDALONE_COMPACT_SYSTEM,
        prompt: [
          `Tighten the handoff summary below so it fits strictly within ${this.maxSummaryTokens} tokens.`,
          'Preserve user requirements/feedback/red lines, build milestones, exact modified file paths, timeline-indexed `[steps A..B]` exploration facts, and immediate next steps; remove verbosity.',
          '',
          '<summary_to_tighten>',
          summary,
          '</summary_to_tighten>',
        ].join('\n'),
        ...(this.pairProviderOptions ? { providerOptions: this.pairProviderOptions } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
      const trimmed = tightened.text.trim();
      if (trimmed) {
        return truncateToTokenBudget(trimmed, this.maxSummaryTokens);
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
    }

    return truncateToTokenBudget(summary, this.maxSummaryTokens);
  }

  /** 生成结构化交接摘要：优先复用热前缀执行 Cache-Safe Fork，失败或返回空正文时降级为独立摘要调用。 */
  private async generateSummary(
    context: AgentContext,
    collapsible: readonly ContextSnippet[],
    options: {
      focus?: string;
      trajectoryMap?: string;
      keptTailSteps: readonly number[];
      preservedTipRanges: readonly string[];
      hasExtractedTips: boolean;
      signal?: AbortSignal;
    }
  ): Promise<SummaryGenerationResult> {
    options.signal?.throwIfAborted();

    // 路径 1：Cache-Safe Fork（复用完全一致的 instructions + tools + 历史前缀，尾部追加防重复指令与轨迹地图）
    try {
      const material = context.snapshotMaterial
        ? await context.snapshotMaterial()
        : await context.prepare(0);
      const prefixMessages = this.preserveReasoning
        ? material.messages
        : stripReasoningPartsFromMessages(material.messages);
      const result = await generateText({
        model: this.model,
        instructions: material.instructions,
        messages: [
          ...prefixMessages,
          {
            role: 'user',
            content: buildForkCompactPrompt({
              focus: options.focus,
              trajectoryMap: options.trajectoryMap,
              keptTailSteps: options.keptTailSteps,
              preservedTipRanges: options.preservedTipRanges,
              hasExtractedTips: options.hasExtractedTips,
              maxSummaryTokens: this.maxSummaryTokens,
            }),
          },
        ],
        tools: material.tools,
        toolChoice: 'none',
        ...(this.providerOptions ? { providerOptions: this.providerOptions } : {}),
        ...(options.signal ? { abortSignal: options.signal } : {}),
      });
      const summary = result.text.trim();
      if (summary) {
        return { summary, strategy: 'fork', usage: result.usage };
      }
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw error;
      }
      // Fork 可能因上下文已超硬上限或后端不支持 toolChoice=none 失败，交由下方独立路径兜底
    }

    options.signal?.throwIfAborted();

    // 路径 2：独立摘要兜底（物理省略已独立保鲜的 <tips> 正文防重复，保留带时间线索引的 <explore_summary> 供全量核验整合）
    const transcript = serializeSnippetsForFallback(collapsible, this.maxFallbackChars, {
      omitPreservedTipBodies: true,
    });
    const fallback = await generateText({
      model: this.model,
      system: STANDALONE_COMPACT_SYSTEM,
      prompt: buildStandaloneCompactPrompt({
        transcript,
        focus: options.focus,
        trajectoryMap: options.trajectoryMap,
        keptTailSteps: options.keptTailSteps,
        preservedTipRanges: options.preservedTipRanges,
        hasExtractedTips: options.hasExtractedTips,
        maxSummaryTokens: this.maxSummaryTokens,
      }),
      ...(this.providerOptions ? { providerOptions: this.providerOptions } : {}),
      ...(options.signal ? { abortSignal: options.signal } : {}),
    });
    const summary = fallback.text.trim();
    if (!summary) {
      throw new Error('Compaction model returned an empty summary');
    }

    return { summary, strategy: 'standalone', usage: fallback.usage };
  }
}

/**
 * 计算本次全量压缩的可折叠片段范围与受保护的尾部未闭合排错步列表：
 * - 若 `toolTrace.openNegative` 存在且其前方仍有可折叠的历史轮次或局部压缩块，则保护 `step >= openNegative.startStep` 原文不删；
 * - 旧 `context:explore:*` 随对话历史一并纳入全量压缩综合核验（剔除已被后续 build 推翻的旧结论，保留有效发现的时间线索引）；
 * - 旧 `context:pair:*` 与 `context:tips` 由 `consolidateTips` 独立抽离并保鲜至 `context:tips`（≤10K）；
 * - 始终保留系统指令与活跃扩展块（如 skill / checklist）。
 */
function collectFullCompactionScope(
  snippets: readonly ContextSnippet[],
  trace: ToolTraceSnapshot,
  summaryId: string,
  tipsId: string
): { collapsible: ContextSnippet[]; keptTailSteps: number[] } {
  const openNegative = trace.openNegative;
  let protectedFromStep: number | undefined;

  if (openNegative !== undefined) {
    const hasEarlierHistory = snippets.some(
      (s) =>
        s.slot === 'timeline' &&
        ((s.kind === 'turn' && s.step < openNegative.startStep) ||
          (s.kind === 'block' &&
            (s.id.startsWith(PAIR_SUMMARY_SNIPPET_PREFIX) ||
              s.id.startsWith(EXPLORE_SUMMARY_SNIPPET_PREFIX))))
    );
    if (hasEarlierHistory) {
      protectedFromStep = openNegative.startStep;
    }
  }

  const collapsible: ContextSnippet[] = [];
  const keptTailSteps: number[] = [];

  for (const snippet of snippets) {
    if (snippet.slot !== 'timeline') continue;
    if (snippet.kind === 'turn') {
      if (protectedFromStep !== undefined && snippet.step >= protectedFromStep) {
        keptTailSteps.push(snippet.step);
        continue;
      }
      collapsible.push(snippet);
      continue;
    }
    if (snippet.kind === 'message') {
      collapsible.push(snippet);
      continue;
    }
    if (
      snippet.kind === 'block' &&
      (snippet.id === summaryId ||
        snippet.id === tipsId ||
        snippet.id.startsWith(PAIR_SUMMARY_SNIPPET_PREFIX) ||
        snippet.id.startsWith(EXPLORE_SUMMARY_SNIPPET_PREFIX))
    ) {
      collapsible.push(snippet);
    }
  }

  return { collapsible, keptTailSteps };
}

/** 筛选归属 `[startStep, endStep]` 区间的原子 TurnSnippet 列表。 */
function collectStepRangeSnippets(
  snippets: readonly ContextSnippet[],
  startStep: number,
  endStep: number
): ContextSnippet[] {
  return snippets.filter(
    (snippet) => snippet.kind === 'turn' && snippet.step >= startStep && snippet.step <= endStep
  );
}

/** 按轮次编号查找对应的单个 TurnSnippet（供局部压缩读取只读前文或出口参考轮次）。 */
function findTurnSnippet(
  snippets: readonly ContextSnippet[],
  step: number
): ContextSnippet | undefined {
  return snippets.find((snippet) => snippet.kind === 'turn' && snippet.step === step);
}

/** 格式化 Explore 局部压缩块的时间线步数索引标题（如 `### [steps 0..4]` 或 `### [step 3]`）。 */
function formatExploreTimelineHeading(startStep: number, endStep: number): string {
  return startStep === endStep ? `### [step ${startStep}]` : `### [steps ${startStep}..${endStep}]`;
}

/** 收集待独立保鲜块的区间描述标签（供全量压缩提示词明确声明“哪些内容不得重复”）。 */
function collectPreservedRanges(
  collapsible: readonly ContextSnippet[],
  prefix: string,
  consolidatedId: string
): string[] {
  const ranges: string[] = [];
  for (const snippet of collapsible) {
    if (snippet.kind !== 'block') continue;
    if (snippet.id === consolidatedId) {
      ranges.push(`prior ${consolidatedId}`);
    } else if (snippet.id.startsWith(prefix)) {
      const span = snippet.id.slice(prefix.length);
      ranges.push(`steps ${span.replace('-', '..')}`);
    }
  }
  return ranges;
}

/**
 * 从 `<pair_tip>` 文本中精准抽取纯可复用避坑经验（剥离 `What failed` 与短寿命的 `Persisted changes` / `<workspace_changes>`）：
 * 优先解析结构化 `<tip>...</tip>` 标签，兼容旧版 `2. **Tip / Fix**: ...` 格式与自由文本兜底。
 */
export function extractPureTipFromPairContent(content: string): string {
  const cleaned = stripHandoffHeader(content);
  if (!cleaned) return '';

  // 1. 优先匹配结构化 <tip>...</tip>
  const xmlMatch = cleaned.match(/<tip>([\s\S]*?)<\/tip>/i);
  if (xmlMatch?.[1]?.trim()) {
    return xmlMatch[1].trim();
  }

  // 2. 兼容旧版 3 段式（What failed / Tip / Fix / Persisted changes），仅提取 Tip / Fix 主体
  const tipHeaderMatch = cleaned.match(
    /(?:^|\n)\s*(?:\d+\.\s*)?\*{0,2}Tip\s*\/\s*Fix\*{0,2}\s*:?\s*/i
  );
  if (tipHeaderMatch && tipHeaderMatch.index !== undefined) {
    const start = tipHeaderMatch.index + tipHeaderMatch[0].length;
    const afterTip = cleaned.slice(start);
    const nextSection = afterTip.match(
      /(?:\n\s*(?:\d+\.\s*)?\*{0,2}(?:Persisted\s+changes|Workspace\s+changes)\*{0,2}\s*:?|\n\s*<workspace_changes>)/i
    );
    const body = (nextSection && nextSection.index !== undefined
      ? afterTip.slice(0, nextSection.index)
      : afterTip
    ).trim();
    if (body) return body;
  }

  // 3. 兜底：剥离 <workspace_changes> 与 Persisted changes 段后保留核心正文
  return cleaned
    .replace(/<workspace_changes>[\s\S]*?<\/workspace_changes>/gi, '')
    .replace(
      /(?:^|\n)\s*(?:\d+\.\s*)?\*{0,2}(?:Persisted\s+changes|Workspace\s+changes)\*{0,2}\s*:?[\s\S]*$/i,
      ''
    )
    .trim();
}

/** 从 `<pair_tip>` 文本中提取可选的 `<workspace_changes>`（供 Standalone 降级路径吸收工作区改动且不重复 Tip）。 */
function extractWorkspaceChangesFromPairContent(content: string): string {
  const cleaned = stripHandoffHeader(content);
  const xmlMatch = cleaned.match(/<workspace_changes>([\s\S]*?)<\/workspace_changes>/i);
  if (xmlMatch?.[1]?.trim()) {
    return xmlMatch[1].trim();
  }
  const legacyMatch = cleaned.match(
    /(?:^|\n)\s*(?:\d+\.\s*)?\*{0,2}Persisted\s+changes\*{0,2}\s*:?\s*([\s\S]*)$/i
  );
  const legacyBody = legacyMatch?.[1]?.trim() ?? '';
  if (!legacyBody || /^none\b/i.test(legacyBody)) return '';
  return legacyBody;
}

/** 将超预算的 Tip 列表按“保新汰旧”策略裁剪到不超过 `maxTokens`（单条超限时截断该条）。 */
export function trimTipsToTokenBudget(entries: readonly string[], maxTokens: number): string {
  if (maxTokens <= 0 || entries.length === 0) return '';

  const keptReversed: string[] = [];
  let usedTokens = 0;

  for (let i = entries.length - 1; i >= 0; i--) {
    const line = formatSingleTipBullet(entries[i]!);
    if (!line) continue;
    const lineTokens = estimateTokenCount(line) + (keptReversed.length > 0 ? 1 : 0);
    if (usedTokens + lineTokens <= maxTokens) {
      keptReversed.push(line);
      usedTokens += lineTokens;
      continue;
    }

    if (keptReversed.length === 0) {
      keptReversed.push(truncateToTokenBudget(line, maxTokens));
    }
    break;
  }

  return keptReversed.reverse().join('\n');
}

/** 解析已存入 `context:tips` 块中的逐条 Tip 列表（自动剥离头部引导句并兼容多行条目）。 */
function parseStoredTipsEntries(content: string): string[] {
  const cleaned = stripHandoffHeader(content);
  if (!cleaned) return [];
  return cleaned
    .split(/\n(?=-\s+)/)
    .map((chunk) => chunk.replace(/^-\s+/, '').trim())
    .filter((chunk) => chunk.length > 0);
}

/** 剥离上下文块首段系统引导头，还原真实模型产出正文。 */
function stripHandoffHeader(content: string): string {
  const trimmed = content.trim();
  const headerPrefixes = [
    'A resolved error-fix loop was compacted into the concise tip below.',
    'Distilled reusable tips preserved from earlier resolved error-fix loops.',
    'An exploration phase was compacted into the timeline-indexed codebase and environment map below.',
  ];
  for (const prefix of headerPrefixes) {
    if (trimmed.startsWith(prefix)) {
      const splitIdx = trimmed.indexOf('\n\n');
      return splitIdx >= 0 ? trimmed.slice(splitIdx + 2).trim() : '';
    }
  }
  return trimmed;
}

/** 按归一化文本精确去重字符串列表（保留较新出现顺序，避免重复条目堆积）。 */
function deduplicateEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const dedupedReversed: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]!.trim();
    if (!item) continue;
    const key = item.replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedReversed.push(item);
  }
  return dedupedReversed.reverse();
}

/** 将多条纯 Tip 格式化为紧凑的 Markdown 无序列表。 */
function formatTipBulletList(entries: readonly string[]): string {
  return entries.map((item) => formatSingleTipBullet(item)).filter(Boolean).join('\n');
}

/** 将单条 Tip 规整为以 `- ` 开头的条目，内部多余空行压平以便解析与去重。 */
function formatSingleTipBullet(entry: string): string {
  const normalized = entry.replace(/^-\s+/, '').replace(/\n{2,}/g, '\n').trim();
  return normalized ? `- ${normalized}` : '';
}

/**
 * 基于 `toolTrace`（含历史局部压缩块与当前活跃轨迹）及受保护尾部轮次生成紧凑阶段地图，
 * 清晰标明独立留存项（`<tips>` / 未闭合尾部）不得重复，并引导全量压缩结合时间线核验整合 `explore_summary`。
 */
function buildTrajectoryMap(
  trace: ToolTraceSnapshot,
  snippets: readonly ContextSnippet[],
  collapsibleIds: ReadonlySet<string>,
  keptTailSteps: readonly number[]
): string | undefined {
  const keptSet = new Set(keptTailSteps);
  const stepDescriptors = new Map<number, { label: string; guidance: string }>();

  // 1. 标注待整合的 <explore_summary>（保留时间线索引并对照后续 build 淘汰过期行号）与独立保鲜的 <pair_tip>
  for (const snippet of snippets) {
    if (snippet.kind !== 'block' || !collapsibleIds.has(snippet.id)) continue;

    const exploreRange = parsePrefixedRange(snippet.id, EXPLORE_SUMMARY_SNIPPET_PREFIX);
    if (exploreRange) {
      for (let s = exploreRange.start; s <= exploreRange.end; s++) {
        stepDescriptors.set(s, {
          label: 'explore_summary (timeline-indexed)',
          guidance:
            'reconcile with later build edits; drop superseded details and keep still-valid findings indexed by [steps A..B]',
        });
      }
      continue;
    }

    const pairRange = parsePrefixedRange(snippet.id, PAIR_SUMMARY_SNIPPET_PREFIX);
    if (pairRange) {
      for (let s = pairRange.start; s <= pairRange.end; s++) {
        stepDescriptors.set(s, {
          label: 'pair_tip (PRESERVED in <tips>)',
          guidance:
            'tip preserved separately in <tips> — DO NOT repeat tip; absorb surviving workspace edits only',
        });
      }
    }
  }

  // 2. 按当前活跃 toolTrace 按步聚合 reason 与 ok 状态，并区分待压缩步与受保护未闭合尾部
  const byStep = new Map<number, ToolTraceEntry[]>();
  for (const entry of trace.current) {
    const list = byStep.get(entry.step) ?? [];
    list.push(entry);
    byStep.set(entry.step, list);
  }

  for (const [step, entries] of byStep) {
    const hasError = entries.some((e) => !e.ok);
    const hasFix = entries.some((e) => e.reason === 'fix');
    const primaryReason = entries.at(-1)?.reason ?? 'unknown';

    if (keptSet.has(step)) {
      const stateLabel = hasError ? 'error' : hasFix ? 'fix' : primaryReason;
      stepDescriptors.set(step, {
        label: `${stateLabel} (UNCLOSED tail — kept verbatim)`,
        guidance: 'kept verbatim in context — DO NOT duplicate',
      });
      continue;
    }

    if (hasError || hasFix) {
      stepDescriptors.set(step, {
        label: hasError ? 'error/fix' : 'fix',
        guidance: 'compacting — note unresolved issues or surviving workspace edits',
      });
    } else if (primaryReason === 'explore') {
      stepDescriptors.set(step, {
        label: 'explore (ok, uncompacted)',
        guidance: 'extract still-valid findings indexed by [steps A..B] so freshness is clear',
      });
    } else if (primaryReason === 'build') {
      stepDescriptors.set(step, {
        label: 'build (ok)',
        guidance:
          'FOCUS HERE — extract completed implementation milestones, decisions, file edits & test status',
      });
    } else {
      stepDescriptors.set(step, {
        label: `${primaryReason} (ok)`,
        guidance: 'compacting',
      });
    }
  }

  for (const step of keptTailSteps) {
    if (!stepDescriptors.has(step)) {
      stepDescriptors.set(step, {
        label: 'UNCLOSED tail — kept verbatim',
        guidance: 'kept verbatim in context — DO NOT duplicate',
      });
    }
  }

  if (stepDescriptors.size === 0) return undefined;

  // 3. 合并相邻且标签一致的连续步，保持地图精简可读
  const sortedSteps = [...stepDescriptors.keys()].sort((a, b) => a - b);
  const segments: Array<{ start: number; end: number; label: string; guidance: string }> = [];
  for (const step of sortedSteps) {
    const desc = stepDescriptors.get(step)!;
    const prev = segments.at(-1);
    if (prev && prev.end + 1 === step && prev.label === desc.label) {
      prev.end = step;
    } else {
      segments.push({ start: step, end: step, label: desc.label, guidance: desc.guidance });
    }
  }

  return segments
    .map((seg) => {
      const span = seg.start === seg.end ? `step ${seg.start}` : `steps ${seg.start}..${seg.end}`;
      return `- ${span}: ${seg.label} [${seg.guidance}]`;
    })
    .join('\n');
}

/** 从 `<prefix><start>-<end>` 标识中解析起止轮次编号。 */
function parsePrefixedRange(
  id: string,
  prefix: string
): { start: number; end: number } | undefined {
  if (!id.startsWith(prefix)) return undefined;
  const match = id.slice(prefix.length).match(/^(\d+)-(\d+)$/);
  if (!match) return undefined;
  return { start: Number(match[1]), end: Number(match[2]) };
}

/** 构造防重复声明段落，明确告知全量压缩模型哪些内容已独立留存不得二次压缩或抄写。 */
function buildDoNotRepeatLines(options: {
  keptTailSteps: readonly number[];
  preservedTipRanges: readonly string[];
  hasExtractedTips: boolean;
}): string[] {
  const lines: string[] = [];

  if (options.keptTailSteps.length > 0) {
    const first = options.keptTailSteps[0];
    const last = options.keptTailSteps.at(-1);
    const span = first === last ? `step ${first}` : `steps ${first}..${last}`;
    lines.push(
      `- Unclosed troubleshooting tail (${span}) will REMAIN verbatim in context. Summarize ONLY work prior to step ${first}, and do NOT duplicate those kept tail turns.`
    );
  }
  if (options.hasExtractedTips) {
    const scopeText =
      options.preservedTipRanges.length > 0 ? ` (${options.preservedTipRanges.join(', ')})` : '';
    lines.push(
      `- Reusable pitfall tips${scopeText} are ALREADY preserved verbatim in a separate <tips> block. Do NOT repeat those rules here; only absorb any surviving file edits into build/workspace state.`
    );
  }

  return lines;
}

/** 构造追加到热前缀尾部的 Cache-Safe Fork 交接摘要指令（聚焦用户上下文、`build` 进度与时间线索引的探索事实，严防重复 `<tips>`）。 */
function buildForkCompactPrompt(options: {
  focus?: string;
  trajectoryMap?: string;
  keptTailSteps: readonly number[];
  preservedTipRanges: readonly string[];
  hasExtractedTips: boolean;
  maxSummaryTokens: number;
}): string {
  const lines = [
    '<compact_request>',
    'CONTEXT CHECKPOINT COMPACTION: Pause task execution and do NOT call any tools.',
    `Write a concise, high-signal handoff summary strictly within ${options.maxSummaryTokens} tokens so you can seamlessly resume.`,
  ];

  const doNotRepeat = buildDoNotRepeatLines(options);
  if (doNotRepeat.length > 0) {
    lines.push(
      '',
      '<preserved_elsewhere_do_not_repeat>',
      'The following content is preserved separately verbatim and MUST NOT be re-compressed or duplicated in your summary:',
      ...doNotRepeat,
      '</preserved_elsewhere_do_not_repeat>'
    );
  }

  if (options.trajectoryMap) {
    lines.push('', '<trajectory_map>', options.trajectoryMap, '</trajectory_map>');
  }

  lines.push(
    '',
    'PRIORITIZE these sections (omit any empty section):',
    '1. **User Input History, Requirements & Strong Signals**: All key user messages/requests in chronological order, explicit & implicit goals, user background/context, concrete communication preferences/style/personality signals strictly grounded in actual user text (NEVER fabricate), strong feedback, corrections, and hard red lines.',
    '2. **Build Progress, Technical Decisions & Workspace State**: Completed `build` milestones, architectural/implementation decisions, exact files created/modified/deleted, surviving disk changes, and verified test/command outcomes.',
    '3. **Timeline-Indexed Exploration & Uncovered Context**: Reconcile earlier `<explore_summary>` blocks and any uncompacted turns against later `build` edits — drop superseded/obsolete details and index still-valid findings chronologically by step range (e.g. `[steps 0..4]`, `[steps 12..15]`) so freshness is obvious; include important `~/.myhelper/tool-outputs/...` paths and open questions not covered by `<tips>`.',
    '4. **Next Steps**: Immediate pending actions required to finish the current task.',
    '',
    'Preserve exact identifiers, file paths, line numbers, and still-valid facts from any prior summary. Output ONLY the summary.'
  );

  if (options.focus?.trim()) {
    lines.push('', `Additional user focus to prioritize: ${options.focus.trim()}`);
  }
  lines.push('</compact_request>');
  return lines.join('\n');
}

/** 构造超窗降级路径使用的独立摘要用户提示词。 */
function buildStandaloneCompactPrompt(options: {
  transcript: string;
  focus?: string;
  trajectoryMap?: string;
  keptTailSteps: readonly number[];
  preservedTipRanges: readonly string[];
  hasExtractedTips: boolean;
  maxSummaryTokens: number;
}): string {
  const parts = [
    `Produce a structured handoff summary strictly within ${options.maxSummaryTokens} tokens focusing on: (1) User Input History, Requirements, Background, Preferences/Style & Strong Feedback (strictly grounded in actual messages, never fabricated), (2) Build Progress, Technical Decisions & Workspace State, (3) Timeline-Indexed Exploration & Uncovered Context (reconcile earlier <explore_summary> blocks with later build edits, keeping still-valid findings indexed by [steps A..B]), and (4) Next Steps.`,
  ];

  const doNotRepeat = buildDoNotRepeatLines(options);
  if (doNotRepeat.length > 0) {
    parts.push(
      '',
      '<preserved_elsewhere_do_not_repeat>',
      ...doNotRepeat,
      '</preserved_elsewhere_do_not_repeat>'
    );
  }
  if (options.focus?.trim()) {
    parts.push(`Prioritize this user focus: ${options.focus.trim()}`);
  }
  if (options.trajectoryMap) {
    parts.push('', '<trajectory_map>', options.trajectoryMap, '</trajectory_map>');
  }
  parts.push('', '<conversation_history>', options.transcript, '</conversation_history>');
  return parts.join('\n');
}

/** 构造超出 10K token 上限时用于合并去重、淘汰过期规则的 Tip 蒸馏提示词。 */
function buildTipsDistillPrompt(mergedTips: string, maxTipsTokens: number): string {
  return [
    `Consolidate the reusable tips below so the final list fits strictly within ${maxTipsTokens} tokens.`,
    '- Merge overlapping or duplicate pitfalls into a single crisp rule (Don\'t X -> Do Y).',
    '- Drop obsolete one-off mistakes or tips tied to deleted/superseded temporary files.',
    '- Keep all still-valid environment constraints, codebase/API pitfalls, and `run_js` usage rules with exact paths/commands/identifiers.',
    '- Output ONLY concise Markdown bullet points (`- ...`), no preamble or extra prose.',
    '',
    '<accumulated_tips>',
    mergedTips,
    '</accumulated_tips>',
  ].join('\n');
}

/** 将待折叠片段序列化为受字符预算保护的可读纯文本记录：剥离旧 reasoning 并可选省略已独立保鲜的 `<tips>` 正文。 */
function serializeSnippetsForFallback(
  snippets: readonly ContextSnippet[],
  maxChars: number,
  options: { omitPreservedTipBodies?: boolean } = {}
): string {
  const chunks: string[] = [];
  let usedChars = 0;

  for (const snippet of snippets) {
    const formatted = formatSnippetText(snippet, options);
    if (!formatted) continue;

    if (usedChars + formatted.length > maxChars) {
      const remaining = maxChars - usedChars;
      if (remaining > 120) {
        chunks.push(
          `${truncateHeadTail(formatted, remaining)}\n... [history truncated for compaction budget]`
        );
      }
      break;
    }

    chunks.push(formatted);
    usedChars += formatted.length + 2;
  }

  return chunks.join('\n\n');
}

/** 将单条 Snippet 转为人类/模型直接可读的分部件限长文本（去除冗余 JSON 转义壳并剥离旧 reasoning）。 */
function formatSnippetText(
  snippet: ContextSnippet,
  options: { omitPreservedTipBodies?: boolean } = {}
): string {
  if (snippet.kind === 'block') {
    if (options.omitPreservedTipBodies) {
      if (snippet.tag === 'tips') {
        return `[${snippet.id} — ALREADY PRESERVED SEPARATELY in <tips>; DO NOT re-summarize]`;
      }
      if (snippet.tag === 'pair_tip') {
        const changes = extractWorkspaceChangesFromPairContent(snippet.content);
        return changes
          ? `[${snippet.id} — tip ALREADY PRESERVED in <tips>; surviving workspace changes only]\n${truncateHeadTail(changes, MAX_TOOL_RESULT_CHARS)}`
          : `[${snippet.id} — tip ALREADY PRESERVED in <tips>; no surviving workspace changes]`;
      }
    }
    const label = formatBlockLabel(snippet);
    return `[${label}]\n${truncateHeadTail(snippet.content, MAX_TOOL_RESULT_CHARS)}`;
  }
  if (snippet.kind === 'message') {
    return snippet.messages
      .map(
        (msg) =>
          `[${msg.role}]\n${truncateHeadTail(formatMessageContent(msg.content), MAX_TOOL_RESULT_CHARS)}`
      )
      .join('\n');
  }
  if (snippet.kind === 'turn') {
    // 压缩器仅需实际工具调用代码、助手正文与工具返回结果，剥离旧 reasoning 避免长思考挤掉报错现场
    const visibleAssistant = stripReasoningPartsFromMessages(snippet.assistantMessages);
    const parts = visibleAssistant.map(
      (msg) =>
        `[assistant step=${snippet.step}]\n${truncateHeadTail(
          formatMessageContent(msg.content),
          MAX_ASSISTANT_PART_CHARS
        )}`
    );
    for (const toolRes of snippet.toolResults) {
      parts.push(
        `[tool ${toolRes.toolName}]\n${truncateHeadTail(
          formatToolResultOutput(toolRes.output),
          MAX_TOOL_RESULT_CHARS
        )}`
      );
    }
    return parts.join('\n');
  }
  return '';
}

/** 返回 BlockSnippet 在纯文本序列化中的清晰标签名。 */
function formatBlockLabel(snippet: BlockSnippet): string {
  if (snippet.tag === 'pair_tip') return 'pair_tip';
  if (snippet.tag === 'tips') return 'prior_tips';
  if (snippet.tag === 'explore_summary') return `explore_summary ${snippet.id}`;
  return 'prior_summary';
}

/** 将 assistant/user 消息内容格式化为直接可读文本（展开 `run_js` 代码块，避免多层 JSON 转义壳）。 */
function formatMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return stringifyContent(content);

  const lines: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      lines.push(stringifyContent(part));
      continue;
    }
    const rec = part as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      if (rec.text.trim()) lines.push(rec.text);
      continue;
    }
    if (rec.type === 'tool-call' && typeof rec.toolName === 'string') {
      const input = rec.input as Record<string, unknown> | undefined;
      if (
        rec.toolName === 'run_js' &&
        input &&
        typeof input === 'object' &&
        typeof input.code === 'string'
      ) {
        const reasonTag = typeof input.reason === 'string' ? ` reason=${input.reason}` : '';
        lines.push(`[tool-call run_js${reasonTag}]\n${input.code}`);
      } else {
        lines.push(`[tool-call ${rec.toolName}] ${stringifyContent(rec.input)}`);
      }
      continue;
    }
    lines.push(stringifyContent(part));
  }
  return lines.join('\n');
}

/** 解包 AI SDK `tool-result` 的 `{ type: 'text' | 'error-text', value }` 壳，直接输出原始工具文本。 */
function formatToolResultOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const rec = output as Record<string, unknown>;
    if (
      (rec.type === 'text' || rec.type === 'error-text') &&
      typeof rec.value === 'string'
    ) {
      return rec.value;
    }
  }
  return stringifyContent(output);
}

/** 留头留尾截断超长文本，确保脚本开头与末尾报错堆栈同时保留在预算内。 */
function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 64) return text.slice(0, maxChars);
  const marker = '\n... [truncated middle] ...\n';
  const budget = Math.max(16, maxChars - marker.length);
  const headLen = Math.ceil(budget * 0.6);
  const tailLen = budget - headLen;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

/** 将任意消息或工具输出安全序列化为字符串。 */
function stringifyContent(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 构造突变 Pair 局部压缩的用户提示词：包含待移除异常轮次及不删除的前文/正向恢复只读参考轮次。 */
function buildPairCompactPrompt(
  pair: ToolTracePair,
  transcript: string,
  precedingTranscript?: string,
  recoveryTranscript?: string
): string {
  const traceLines = pair.entries.map((entry) => {
    const status = entry.ok ? 'ok' : `error: ${entry.error ?? 'failed'}`;
    return `- step ${entry.step} (${entry.toolName}, reason=${entry.reason ?? 'unknown'}, ${status})`;
  });

  const sections = [
    `Compress ONLY the resolved error-fix steps ${pair.startStep}..${pair.endStep} (triggered by ${pair.negativeTrigger} at step ${pair.negativeStep}, recovered at step ${pair.positiveStep}).`,
    'Any <preceding_turn_reference> or <recovery_turn_reference> below will REMAIN intact in the main context and is provided read-only so you can see the exact cause and verified fix. Do NOT duplicate content already preserved in those reference turns.',
    'Remember: this agent ONLY has one registered tool `run_js` (host helpers `tools.read/write/edit/bash` are called inside JS, never as direct LLM tools).',
    '',
    'Output ONLY these XML tags (no preamble, preserve exact file paths, commands, and identifiers):',
    '<tip>',
    '1-3 concise sentences: the concrete root cause and reusable rule (Don\'t X -> Do Y) grounded in the actual fix that worked. Do NOT include ephemeral step numbers or "None" filler.',
    '</tip>',
    '<workspace_changes>',
    `OPTIONAL — OMIT this entire tag if no file edits or disk changes inside steps ${pair.startStep}..${pair.endStep} survived. If changes did survive, list ONLY the exact surviving file paths and what changed in 1-2 concise lines.`,
    '</workspace_changes>',
    '',
    '<pair_tool_trace>',
    ...traceLines,
    '</pair_tool_trace>',
  ];

  if (precedingTranscript) {
    sections.push(
      '',
      `<preceding_turn_reference step="${pair.precedingStep}" kept_in_context="true">`,
      precedingTranscript,
      '</preceding_turn_reference>'
    );
  }

  sections.push(
    '',
    `<pair_turns_to_compact steps="${pair.startStep}..${pair.endStep}">`,
    transcript,
    '</pair_turns_to_compact>'
  );

  if (recoveryTranscript) {
    sections.push(
      '',
      `<recovery_turn_reference step="${pair.positiveStep}" kept_in_context="true">`,
      recoveryTranscript,
      '</recovery_turn_reference>'
    );
  }

  return sections.join('\n');
}

/** 构造重度 Explore 局部压缩的用户提示词：包含待压缩探索轮次与不删除的出口只读参考轮次。 */
function buildExploreCompactPrompt(
  run: ToolTraceExploreRun,
  transcript: string,
  followingTranscript: string | undefined,
  trigger: 'overflow' | 'transition',
  maxExploreTokens: number
): string {
  const triggerDesc =
    trigger === 'overflow'
      ? `contiguous explore run exceeded token cap (compacting steps ${run.startStep}..${run.endStep})`
      : `contiguous explore run transitioned into ${run.nextTrigger ?? 'next phase'} at step ${run.nextStep}`;
  const traceLines = run.entries.map(
    (entry) => `- step ${entry.step} (${entry.toolName}, reason=${entry.reason ?? 'explore'}, ok)`
  );
  const heading = formatExploreTimelineHeading(run.startStep, run.endStep);

  const sections = [
    `Compress ONLY the exploration steps ${run.startStep}..${run.endStep} (${triggerDesc}) strictly within ${maxExploreTokens} tokens.`,
    'If <following_turn_reference> is provided below, it REMAINS intact in context and is given read-only so you can prioritize the exact files, symbols, and constraints relevant to what the agent is doing next. Do NOT duplicate content from that kept turn.',
    '',
    `Start with the timeline heading \`${heading}\` and output ONLY these concise factual sections (omit any empty section, no preamble, preserve exact paths/symbols/line numbers):`,
    '1. **Key Findings & Conclusions**: Verified architecture, root causes, and environment constraints discovered.',
    '2. **Relevant Files, Symbols & Line Numbers**: Exact paths, function/class names, schemas, and line numbers needed for upcoming work.',
    '3. **Ruled-Out Leads**: Files, hypotheses, or paths already checked and confirmed irrelevant (so the agent does not re-read them).',
    '4. **Offloaded Output Paths**: Any important `~/.myhelper/tool-outputs/...` paths worth referencing later.',
    '',
    '<explore_tool_trace>',
    ...traceLines,
    '</explore_tool_trace>',
    '',
    `<explore_turns_to_compact steps="${run.startStep}..${run.endStep}">`,
    transcript,
    '</explore_turns_to_compact>',
  ];

  if (followingTranscript && run.nextStep !== undefined) {
    const triggerAttr = run.nextTrigger ? ` trigger="${run.nextTrigger}"` : '';
    sections.push(
      '',
      `<following_turn_reference step="${run.nextStep}"${triggerAttr} kept_in_context="true">`,
      followingTranscript,
      '</following_turn_reference>'
    );
  }

  return sections.join('\n');
}

const STANDALONE_COMPACT_SYSTEM =
  'You are a precise coding-session compaction engine. Output ONLY a concise, factual handoff summary that focuses on user history/requirements/feedback, build milestones, exact file paths, and timeline-indexed exploration findings — NEVER repeat content explicitly marked as preserved elsewhere.';

const PAIR_COMPACT_SYSTEM =
  'You are a surgical context-compaction engine for coding agents whose ONLY registered tool is `run_js`. Collapse a resolved error-fix loop into a minimal, reusable <tip> (and an optional <workspace_changes> tag ONLY when disk edits survived).';

const EXPLORE_COMPACT_SYSTEM =
  'You are a precise codebase-exploration compaction engine. Collapse verbose exploration turns into a compact, timeline-indexed map of conclusions, exact file paths, symbols, line numbers, and ruled-out leads so the agent can judge freshness and avoid re-reading unchanged files.';

const TIPS_DISTILL_SYSTEM =
  'You are a strict engineering knowledge distiller. Deduplicate, merge overlapping pitfalls, and drop obsolete items while preserving every still-valid rule with exact paths, commands, and identifiers within the token budget.';
