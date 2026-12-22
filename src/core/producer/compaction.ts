import { generateText, type LanguageModel } from 'ai';
import type {
  AgentContext,
  CompactionProducer,
  CompactionResult,
  CompactOptions,
  ContextSnippet,
  EventBus,
  ModelProviderOptions,
} from '../contract/index.ts';
import type {
  AiSdkCompactionProducerOptions,
  SummaryGenerationResult,
} from './type/compaction.ts';
import { stripReasoningPartsFromMessages } from './agent-loop.ts';

/** 默认写入上下文的压缩摘要块 ID（跨多次压缩幂等覆盖更新）。 */
export const DEFAULT_SUMMARY_SNIPPET_ID = 'context:summary';
const DEFAULT_MAX_FALLBACK_CHARS = 60_000;
const MAX_SERIALIZED_ITEM_CHARS = 6_000;

/**
 * 独立上下文压缩生产器（基于 Vercel AI SDK `generateText`）：
 * 优先走 Cache-Safe Fork（原封不动复用当前冻结热前缀 `instructions + tools + messages`，
 * 仅在尾部追加 `<compact_request>` 并设 `toolChoice: 'none'`，让压缩调用自身直接吃满 KV Cache）；
 * 若 Fork 因已超窗或后端不兼容失败，自动降级为独立摘要请求兜底，最终发射 `context.compacted` 领域事件。
 */
export class AiSdkCompactionProducer implements CompactionProducer {
  private readonly model: LanguageModel;
  private readonly providerOptions?: ModelProviderOptions;
  private readonly preserveReasoning: boolean;
  private readonly summaryId: string;
  private readonly maxFallbackChars: number;

  /** 初始化压缩生产器，绑定底层模型与摘要块配置。 */
  constructor(options: AiSdkCompactionProducerOptions) {
    this.model = options.model;
    this.providerOptions = options.providerOptions;
    this.preserveReasoning = options.preserveReasoning !== false;
    this.summaryId = options.summaryId ?? DEFAULT_SUMMARY_SNIPPET_ID;
    this.maxFallbackChars = options.maxFallbackChars ?? DEFAULT_MAX_FALLBACK_CHARS;
  }

  /**
   * 公开主入口：对当前上下文执行一次压缩并在完成后发射 `context.compacted` 领域事件。
   * 主流程：collectCollapsibleSnippets -> generateSummary (fork -> fallback standalone) -> emit(context.compacted)。
   */
  async compact(
    context: AgentContext,
    eventBus: EventBus,
    options: CompactOptions = {}
  ): Promise<CompactionResult> {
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

/** 筛选本次可被折叠的历史时间线片段（仅含 message、turn 与旧 summary，严禁误删指令与活跃扩展块）。 */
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

/** 将待折叠片段序列化为受字符预算保护的纯文本记录，供超窗降级独立摘要使用。 */
function serializeSnippetsForFallback(
  snippets: readonly ContextSnippet[],
  maxChars: number
): string {
  const chunks: string[] = [];
  let usedChars = 0;

  for (const snippet of snippets) {
    const raw = formatSnippetText(snippet);
    const bounded =
      raw.length > MAX_SERIALIZED_ITEM_CHARS
        ? `${raw.slice(0, MAX_SERIALIZED_ITEM_CHARS)}\n... [truncated]`
        : raw;

    if (usedChars + bounded.length > maxChars) {
      const remaining = maxChars - usedChars;
      if (remaining > 120) {
        chunks.push(`${bounded.slice(0, remaining)}\n... [history truncated for fallback compaction]`);
      }
      break;
    }

    chunks.push(bounded);
    usedChars += bounded.length + 2;
  }

  return chunks.join('\n\n');
}

/** 将单条可折叠 Snippet 转为简洁文本片段。 */
function formatSnippetText(snippet: ContextSnippet): string {
  if (snippet.kind === 'block') {
    return `[prior_summary]\n${snippet.content}`;
  }
  if (snippet.kind === 'message') {
    return snippet.messages
      .map((msg) => `[${msg.role}]\n${stringifyContent(msg.content)}`)
      .join('\n');
  }
  if (snippet.kind === 'turn') {
    const parts = snippet.assistantMessages.map(
      (msg) => `[assistant step=${snippet.step}]\n${stringifyContent(msg.content)}`
    );
    for (const toolRes of snippet.toolResults) {
      parts.push(`[tool ${toolRes.toolName}]\n${stringifyContent(toolRes.output)}`);
    }
    return parts.join('\n');
  }
  return '';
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

const STANDALONE_COMPACT_SYSTEM =
  'You are a precise coding-session compaction engine. Output ONLY a concise, factual handoff summary that preserves exact file paths, symbol names, verified facts, constraints, and pending next steps.';
