import { generateText, type LanguageModel } from 'ai';
import type {
  AgentContext,
  CompactionProducer,
  CompactionResult,
  CompactOptions,
  ContextSnippet,
  EventBus,
  ModelProviderOptions,
  ToolTracePair,
} from '../contract/index.ts';
import type {
  AiSdkCompactionProducerOptions,
  SummaryGenerationResult,
} from './type/compaction.ts';
import { stripReasoningPartsFromMessages } from './agent-loop.ts';

/** 默认写入上下文的全量压缩摘要块 ID（跨多次压缩幂等覆盖更新）。 */
export const DEFAULT_SUMMARY_SNIPPET_ID = 'context:summary';
/** 突变 Pair 局部压缩生成的原位 Tip 块 ID 前缀（格式 `context:pair:<start>-<end>`）。 */
export const PAIR_SUMMARY_SNIPPET_PREFIX = 'context:pair:';
const DEFAULT_MAX_FALLBACK_CHARS = 120_000;
/** 单条助手消息（剥离 reasoning 后）在独立/Pair 序列化时的字符上限。 */
const MAX_ASSISTANT_PART_CHARS = 12_000;
/** 单条工具输出或上下文块在独立/Pair 序列化时的字符上限（超长时留头留尾保留报错栈）。 */
const MAX_TOOL_RESULT_CHARS = 12_000;

/**
 * 独立上下文压缩生产器（基于 Vercel AI SDK `generateText`）：
 * - 全量压缩优先走 Cache-Safe Fork（复用热前缀吃满 KV Cache），失败时自动降级独立摘要；
 * - 突变 Pair 局部压缩使用专属高思考强度模型（`pairModel` / `high`），仅针对负向→正向闭环轮次生成结构化避坑 Tip 并原位替换，
 *   最终统一发射 `context.compacted` 领域事件。
 */
export class AiSdkCompactionProducer implements CompactionProducer {
  private readonly model: LanguageModel;
  private readonly providerOptions?: ModelProviderOptions;
  private readonly pairModel: LanguageModel;
  private readonly pairProviderOptions?: ModelProviderOptions;
  private readonly preserveReasoning: boolean;
  private readonly summaryId: string;
  private readonly maxFallbackChars: number;

  /** 初始化压缩生产器，绑定全量压缩模型与可选的 Pair 专属高思考强度模型。 */
  constructor(options: AiSdkCompactionProducerOptions) {
    this.model = options.model;
    this.providerOptions = options.providerOptions;
    this.pairModel = options.pairModel ?? options.model;
    this.pairProviderOptions = options.pairProviderOptions ?? options.providerOptions;
    this.preserveReasoning = options.preserveReasoning !== false;
    this.summaryId = options.summaryId ?? DEFAULT_SUMMARY_SNIPPET_ID;
    this.maxFallbackChars = options.maxFallbackChars ?? DEFAULT_MAX_FALLBACK_CHARS;
  }

  /**
   * 公开主入口：对当前上下文执行全量压缩或突变 Pair 局部压缩，并在完成后发射 `context.compacted` 领域事件。
   * 主流程：dispatch(pair | full) -> collectSnippets -> generateSummary -> emit(context.compacted)。
   */
  async compact(
    context: AgentContext,
    eventBus: EventBus,
    options: CompactOptions = {}
  ): Promise<CompactionResult> {
    if (options.reason === 'pair') {
      return this.compactPair(context, eventBus, options);
    }

    const reason = options.reason ?? 'manual';
    const beforeInputTokens = options.beforeInputTokens ?? 0;
    const collapsible = collectCollapsibleSnippets(context.getSnippets(), this.summaryId);

    // 仅当存在至少一条未折叠的对话消息或模型轮次时才发起压缩，避免空会话或重复空转
    const hasNewDialogue = collapsible.some((s) => s.kind === 'message' || s.kind === 'turn');
    if (!hasNewDialogue) {
      return {
        compacted: false,
        removedCount: 0,
        beforeInputTokens,
        skippedReason: 'nothing_to_compact',
      };
    }

    const generated = await this.generateSummary(
      context,
      collapsible,
      options.focus,
      options.signal
    );
    const removedSnippetIds = collapsible.map((s) => s.id);

    await eventBus.emit({
      type: 'context.compacted',
      source: 'producer',
      ...(options.step !== undefined ? { step: options.step } : {}),
      timestamp: Date.now(),
      payload: {
        summaryId: this.summaryId,
        summary: generated.summary,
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
      summary: generated.summary,
      removedCount: removedSnippetIds.length,
      beforeInputTokens,
      ...(generated.usage ? { usage: generated.usage } : {}),
    };
  }

  /** 对单个已闭合的“负向→正向”突变 Pair 执行局部高思考压缩，原位替换为精炼避坑 Tip 块。 */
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
    const pairSnippets = collectPairSnippets(allSnippets, pair);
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
      ? serializeSnippetsForFallback([precedingSnippet], MAX_ASSISTANT_PART_CHARS + MAX_TOOL_RESULT_CHARS)
      : undefined;
    const recoveryTranscript = recoverySnippet
      ? serializeSnippetsForFallback([recoverySnippet], MAX_ASSISTANT_PART_CHARS + MAX_TOOL_RESULT_CHARS)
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

  /** 生成结构化交接摘要：优先复用热前缀执行 Cache-Safe Fork，失败或返回空正文时降级为独立摘要调用。 */
  private async generateSummary(
    context: AgentContext,
    collapsible: readonly ContextSnippet[],
    focus?: string,
    signal?: AbortSignal
  ): Promise<SummaryGenerationResult> {
    signal?.throwIfAborted();

    // 路径 1：Cache-Safe Fork（复用完全一致的 instructions + tools + 历史前缀，尾部追加摘要指令）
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
        messages: [...prefixMessages, { role: 'user', content: buildForkCompactPrompt(focus) }],
        tools: material.tools,
        toolChoice: 'none',
        ...(this.providerOptions ? { providerOptions: this.providerOptions } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
      const summary = result.text.trim();
      if (summary) {
        return { summary, strategy: 'fork', usage: result.usage };
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      // Fork 可能因上下文已超硬上限或后端不支持 toolChoice=none 失败，交由下方独立路径兜底
    }

    signal?.throwIfAborted();

    // 路径 2：独立摘要兜底（仅序列化待折叠旧片段并做长度封顶，不带工具定义）
    const transcript = serializeSnippetsForFallback(collapsible, this.maxFallbackChars);
    const fallback = await generateText({
      model: this.model,
      system: STANDALONE_COMPACT_SYSTEM,
      prompt: buildStandaloneCompactPrompt(transcript, focus),
      ...(this.providerOptions ? { providerOptions: this.providerOptions } : {}),
      ...(signal ? { abortSignal: signal } : {}),
    });
    const summary = fallback.text.trim();
    if (!summary) {
      throw new Error('Compaction model returned an empty summary');
    }

    return { summary, strategy: 'standalone', usage: fallback.usage };
  }
}

/** 筛选本次全量压缩可被折叠的历史时间线片段（含 message、turn 与旧 summary，保留指令、活跃扩展块及所有 `<pair_tip>` 防二次摘要遗忘）。 */
function collectCollapsibleSnippets(
  snippets: readonly ContextSnippet[],
  summaryId: string
): ContextSnippet[] {
  return snippets.filter(
    (snippet) =>
      snippet.slot === 'timeline' &&
      (snippet.kind === 'message' ||
        snippet.kind === 'turn' ||
        (snippet.kind === 'block' && snippet.id === summaryId))
  );
}

/** 筛选归属某个已闭合突变 Pair `[startStep, endStep]` 区间的原子 TurnSnippet 列表。 */
function collectPairSnippets(
  snippets: readonly ContextSnippet[],
  pair: ToolTracePair
): ContextSnippet[] {
  return snippets.filter(
    (snippet) =>
      snippet.kind === 'turn' && snippet.step >= pair.startStep && snippet.step <= pair.endStep
  );
}

/** 按轮次编号查找对应的单个 TurnSnippet（供 Pair 压缩读取只读前文或正向恢复参考轮次）。 */
function findTurnSnippet(
  snippets: readonly ContextSnippet[],
  step: number
): ContextSnippet | undefined {
  return snippets.find((snippet) => snippet.kind === 'turn' && snippet.step === step);
}

/** 构造追加到热前缀尾部的 Cache-Safe Fork 交接摘要指令。 */
function buildForkCompactPrompt(focus?: string): string {
  const lines = [
    '<compact_request>',
    'CONTEXT CHECKPOINT COMPACTION: Pause task execution and do NOT call any tools.',
    'Write a concise, high-signal handoff summary of the conversation so far so you can seamlessly resume after older history is replaced.',
    '',
    'Use these sections (omit any empty section):',
    '1. **Goal & User Constraints**: Original request, explicit requirements, preferences, and hard constraints.',
    '2. **Progress & Key Decisions**: Completed work, verified facts, and technical decisions.',
    '3. **Files & Workspace State**: Exact file paths read, created, or modified, plus any important offloaded output paths under `~/.myhelper/tool-outputs/`.',
    '4. **Errors & Pitfalls**: Failures encountered, root causes, and fixes applied.',
    '5. **Next Steps**: Immediate pending actions required to finish the current task.',
    '',
    'Preserve exact identifiers, file paths, line numbers, and still-valid facts from any prior summary. Output ONLY the summary.',
  ];
  if (focus?.trim()) {
    lines.push('', `Additional user focus to prioritize: ${focus.trim()}`);
  }
  lines.push('</compact_request>');
  return lines.join('\n');
}

/** 构造超窗降级路径使用的独立摘要用户提示词。 */
function buildStandaloneCompactPrompt(transcript: string, focus?: string): string {
  const parts = [
    'Produce a structured handoff summary (Goal & Constraints, Progress & Key Decisions, Files & Workspace State, Errors & Pitfalls, Next Steps) for the following conversation history.',
  ];
  if (focus?.trim()) {
    parts.push(`Prioritize this user focus: ${focus.trim()}`);
  }
  parts.push('', '<conversation_history>', transcript, '</conversation_history>');
  return parts.join('\n');
}

/** 将待折叠片段序列化为受字符预算保护的纯文本记录：剥离旧 reasoning 并对助手调用与工具结果分部件限长，防止长思考挤掉报错栈。 */
function serializeSnippetsForFallback(
  snippets: readonly ContextSnippet[],
  maxChars: number
): string {
  const chunks: string[] = [];
  let usedChars = 0;

  for (const snippet of snippets) {
    const formatted = formatSnippetText(snippet);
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

/** 将单条 Snippet 转为分部件限长的简洁文本：Turn 剥离 reasoning 分片并独立保护 tool-call 代码与 toolResult 报错输出。 */
function formatSnippetText(snippet: ContextSnippet): string {
  if (snippet.kind === 'block') {
    const label = snippet.tag === 'pair_tip' ? 'pair_tip' : 'prior_summary';
    return `[${label}]\n${truncateHeadTail(snippet.content, MAX_TOOL_RESULT_CHARS)}`;
  }
  if (snippet.kind === 'message') {
    return snippet.messages
      .map((msg) => `[${msg.role}]\n${truncateHeadTail(stringifyContent(msg.content), MAX_TOOL_RESULT_CHARS)}`)
      .join('\n');
  }
  if (snippet.kind === 'turn') {
    // 压缩器仅需实际工具调用代码、助手正文与工具返回结果，剥离旧 reasoning 避免长思考挤掉报错现场
    const visibleAssistant = stripReasoningPartsFromMessages(snippet.assistantMessages);
    const parts = visibleAssistant.map(
      (msg) =>
        `[assistant step=${snippet.step}]\n${truncateHeadTail(
          stringifyContent(msg.content),
          MAX_ASSISTANT_PART_CHARS
        )}`
    );
    for (const toolRes of snippet.toolResults) {
      parts.push(
        `[tool ${toolRes.toolName}]\n${truncateHeadTail(
          stringifyContent(toolRes.output),
          MAX_TOOL_RESULT_CHARS
        )}`
      );
    }
    return parts.join('\n');
  }
  return '';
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
    '',
    'Output ONLY these 3 concise sections (no preamble, preserve exact file paths, commands, and identifiers):',
    '1. **What failed**: The concrete mistake, failing command, or error encountered.',
    '2. **Tip / Fix**: The root cause and reusable rule (Don\'t X -> Do Y) grounded in the actual fix that worked.',
    '3. **Persisted changes**: Any file edits, created files, or workspace state changes made inside steps ' +
      `${pair.startStep}..${pair.endStep} that still remain in effect (write "None" if none survived).`,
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

const STANDALONE_COMPACT_SYSTEM =
  'You are a precise coding-session compaction engine. Output ONLY a concise, factual handoff summary that preserves exact file paths, symbol names, verified facts, constraints, and pending next steps.';

const PAIR_COMPACT_SYSTEM =
  'You are a surgical context-compaction engine for coding agents. Collapse a resolved error-fix loop into a minimal, high-signal tip while strictly preserving any surviving file edits or workspace changes.';
