import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent, CoreAgentEvent } from '../../core/contract/index.ts';
import { isCoreEventType } from '../../core/event/schema.ts';
import { getDefaultLogsDir } from '../../core/shared/paths.ts';
import type {
  ForkSessionLogOptions,
  ListSavedSessionsOptions,
  LoadedSessionLog,
  ResolveSessionLogOptions,
  SessionLogSummary,
  TranscriptReplayEntry,
} from './type/logger.ts';

const KNOWN_EVENT_TYPES = new Set<string>([
  'session.started',
  'user.message',
  'model.step.completed',
  'tool.completed',
  'snippet.upserted',
  'snippet.removed',
  'context.compacted',
  'run.completed',
  'session.ended',
]);

const FIRST_MESSAGE_PREVIEW_MAX_CHARS = 80;

/**
 * 读取并解析磁盘上的单个 `.jsonl` 会话日志：
 * 自动跳过空白行及因进程崩溃截断产生的损坏残行，返回有序 `AgentEvent[]` 与完整会话摘要。
 */
export async function loadSessionEvents(filePath: string): Promise<LoadedSessionLog> {
  const absPath = path.resolve(filePath);
  const [raw, fileStat] = await Promise.all([readFile(absPath, 'utf8'), stat(absPath)]);
  const { events, corruptedLines } = parseJsonlEvents(raw);
  const id = sessionIdFromPath(absPath);
  const summary = summarizeSessionEvents(id, absPath, events, corruptedLines, fileStat.mtimeMs);

  return {
    id,
    filePath: absPath,
    events,
    summary,
    corruptedLines,
  };
}

/**
 * 扫描日志目录（默认 `~/.myhelper/logs`）并返回按最近活跃时间倒序排列的历史会话摘要列表。
 * 支持按 `cwd` 精确筛选与 `limit` 截断，目录不存在时安全返回空数组。
 */
export async function listSavedSessions(
  options: ListSavedSessionsOptions = {}
): Promise<SessionLogSummary[]> {
  const logDir = options.logDir ? path.resolve(options.logDir) : getDefaultLogsDir();
  let entries: string[];
  try {
    entries = await readdir(logDir);
  } catch {
    return [];
  }

  const jsonlFiles = entries.filter((name) => name.endsWith('.jsonl'));
  const targetCwd = options.cwd ? path.resolve(options.cwd) : undefined;
  const excludedPath = options.excludeFilePath ? path.resolve(options.excludeFilePath) : undefined;
  const includeEmpty = options.includeEmpty === true;

  const loaded = await Promise.all(
    jsonlFiles.map(async (fileName) => {
      const fullPath = path.join(logDir, fileName);
      if (excludedPath && path.resolve(fullPath) === excludedPath) return null;
      try {
        const res = await loadSessionEvents(fullPath);
        if (res.events.length === 0) return null;
        return res.summary;
      } catch {
        return null;
      }
    })
  );

  const filtered = loaded.filter((item): item is SessionLogSummary => {
    if (!item) return false;
    if (!includeEmpty && item.turns === 0 && item.steps === 0) return false;
    if (targetCwd && item.cwd && path.resolve(item.cwd) !== targetCwd) return false;
    if (targetCwd && !item.cwd) return false;
    return true;
  });

  filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  return options.limit !== undefined && options.limit > 0
    ? filtered.slice(0, options.limit)
    : filtered;
}

/**
 * 解析恢复目标引用到具体 `.jsonl` 绝对路径：
 * - 支持直接传入 `.jsonl` 文件路径；
 * - 支持 `'last'` 或空串（优先匹配当前 `cwd` 最新会话，无则回退全局最新会话）；
 * - 支持完整会话 ID、时间戳前缀或末尾 8 位短 ID 唯一匹配。
 */
export async function resolveSessionLogPath(
  target: string,
  options: ResolveSessionLogOptions = {}
): Promise<string> {
  const trimmed = target.trim();

  // 1. 直接匹配本地已存在的显式文件路径
  if (trimmed && (trimmed.endsWith('.jsonl') || trimmed.includes(path.sep) || trimmed.includes('/'))) {
    const candidate = path.resolve(trimmed);
    if (existsSync(candidate)) {
      return candidate;
    }
    throw new Error(`Session log file not found: ${candidate}`);
  }

  // 2. 处理 'last' / 空目标：优先当前工作区最新非空会话，未命中时回退全局最新非空会话
  if (!trimmed || trimmed === 'last') {
    if (options.cwd) {
      const scoped = await listSavedSessions({
        logDir: options.logDir,
        cwd: options.cwd,
        excludeFilePath: options.excludeFilePath,
        limit: 1,
      });
      if (scoped[0]) return scoped[0].filePath;
    }
    const globalLatest = await listSavedSessions({
      logDir: options.logDir,
      excludeFilePath: options.excludeFilePath,
      limit: 1,
    });
    if (globalLatest[0]) return globalLatest[0].filePath;
    throw new Error('No saved sessions found on disk.');
  }

  // 3. 按完整 ID、前缀或尾部短 ID 匹配（允许显式 ID 命中含 0 轮的日志，但仍排除当前自身文件）
  const all = await listSavedSessions({
    logDir: options.logDir,
    excludeFilePath: options.excludeFilePath,
    includeEmpty: true,
  });
  const exact = all.find((s) => s.id === trimmed);
  if (exact) return exact.filePath;

  const matches = all.filter(
    (s) => s.id.startsWith(trimmed) || s.id.endsWith(trimmed) || s.id.includes(trimmed)
  );
  if (matches.length === 1) {
    return matches[0]!.filePath;
  }
  if (matches.length > 1) {
    const ids = matches.slice(0, 5).map((m) => m.id).join(', ');
    throw new Error(`Ambiguous session id "${trimmed}" matched ${matches.length} sessions: ${ids}`);
  }

  throw new Error(`Saved session not found: "${trimmed}". Run with --list-sessions to see available IDs.`);
}

/**
 * 基于已有事件流分叉创建一份全新的 `.jsonl` 日志文件（过滤 `session.ended`），
 * 使后续续聊写入新文件且完全不修改原历史日志。
 */
export async function forkSessionLogFile(
  events: readonly AgentEvent[],
  options: ForkSessionLogOptions = {}
): Promise<string> {
  const logDir = options.logDir ? path.resolve(options.logDir) : getDefaultLogsDir();
  await mkdir(logDir, { recursive: true });
  const stamp = formatFileTimestamp(new Date());
  const shortId = randomUUID().slice(0, 8);
  const filePath = path.join(logDir, `${stamp}-${shortId}.jsonl`);

  const lines = events
    .filter((event) => event.type !== 'session.ended')
    .map((event) =>
      JSON.stringify(event, (_key, value) => (typeof value === 'bigint' ? value.toString() : value))
    );
  const body = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  await writeFile(filePath, body, 'utf8');
  return filePath;
}

/**
 * 从历史领域事件流提取精简对话回放条目（用户提问、压缩摘要与最终助手回复），
 * 供 TUI `/resume` 简洁重绘历史对话流。
 */
export function extractTranscriptReplayEntries(
  events: readonly AgentEvent[]
): TranscriptReplayEntry[] {
  const entries: TranscriptReplayEntry[] = [];
  for (const event of events) {
    if (event.type === 'user.message') {
      const text = extractMessageText(event.payload.messages);
      if (text) {
        entries.push({ kind: 'user', text, timestamp: event.timestamp });
      }
    } else if (event.type === 'context.compacted') {
      entries.push({
        kind: 'compaction',
        text: `Context compacted (${event.payload.strategy} · ${event.payload.reason} · ${event.payload.removedSnippetIds.length} snippets → summary)`,
        timestamp: event.timestamp,
      });
    } else if (event.type === 'model.step.completed') {
      const text = event.payload.text.trim();
      if (text && event.payload.toolCallNames.length === 0) {
        entries.push({ kind: 'assistant', text, timestamp: event.timestamp });
      }
    }
  }
  return entries;
}

/**
 * 将磁盘加载的历史事件流翻译为 Core 水合所需的纯核心事件流：
 * - 将旧日志中的 `session.started.instructions` 映射为无标签 `snippet.upserted(instruction:base)`，幂等还原系统提示词；
 * - 过滤掉 `session.ended` 及其他非核心扩展事件，确保 Core 上下文水合器零感知任何上层编排概念。
 */
export function toCoreHydrationEvents(events: readonly AgentEvent[]): CoreAgentEvent[] {
  const hydrated: CoreAgentEvent[] = [];
  for (const event of events) {
    if (isSessionStartedRecord(event)) {
      hydrated.push({
        type: 'snippet.upserted',
        source: event.source,
        timestamp: event.timestamp,
        payload: {
          id: 'instruction:base',
          slot: 'instruction',
          content: event.payload.instructions,
        },
      });
      continue;
    }
    if (isCoreEventType(event.type)) {
      hydrated.push(event as CoreAgentEvent);
    }
  }
  return hydrated;
}

/** 逐行解析 `.jsonl` 文本并做严格事件信封与核心负载校验，容错跳过 BOM、截断或损坏行。 */
function parseJsonlEvents(raw: string): { events: AgentEvent[]; corruptedLines: number } {
  const events: AgentEvent[] = [];
  let corruptedLines = 0;
  const normalized = raw.replace(/^\uFEFF/, '');

  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidEventEnvelope(parsed)) {
        events.push(parsed);
      } else {
        corruptedLines += 1;
      }
    } catch {
      corruptedLines += 1;
    }
  }

  return { events, corruptedLines };
}

/** 校验解析后的 JSON 对象是否具备合法的 `AgentEvent` 顶层信封与按类型必填负载字段。 */
function isValidEventEnvelope(value: unknown): value is AgentEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.type !== 'string' ||
    !KNOWN_EVENT_TYPES.has(record.type) ||
    typeof record.source !== 'string' ||
    typeof record.timestamp !== 'number' ||
    !Number.isFinite(record.timestamp) ||
    !record.payload ||
    typeof record.payload !== 'object' ||
    Array.isArray(record.payload)
  ) {
    return false;
  }

  const p = record.payload as Record<string, unknown>;
  switch (record.type) {
    case 'session.started':
      return typeof p.model === 'string' && typeof p.cwd === 'string' && typeof p.instructions === 'string';
    case 'user.message':
      return Array.isArray(p.messages);
    case 'model.step.completed':
      return (
        typeof record.step === 'number' &&
        Number.isInteger(record.step) &&
        record.step >= 0 &&
        Array.isArray(p.responseMessages) &&
        typeof p.finishReason === 'string' &&
        typeof p.text === 'string' &&
        Boolean(p.usage) &&
        typeof p.usage === 'object' &&
        Array.isArray(p.toolCallNames)
      );
    case 'tool.completed':
      return (
        typeof record.step === 'number' &&
        Number.isInteger(record.step) &&
        record.step >= 0 &&
        Boolean(p.record) &&
        typeof p.record === 'object' &&
        Boolean((p.record as Record<string, unknown>).resultPart)
      );
    case 'snippet.upserted': {
      const slot = p.slot ?? 'timeline';
      const validTag =
        typeof p.tag === 'string' || (slot === 'instruction' && p.tag === undefined);
      return typeof p.id === 'string' && validTag && typeof p.content === 'string';
    }
    case 'snippet.removed':
      return typeof p.id === 'string';
    case 'context.compacted':
      return (
        typeof p.summaryId === 'string' &&
        typeof p.summary === 'string' &&
        Array.isArray(p.removedSnippetIds)
      );
    case 'run.completed':
      return (
        typeof p.runIndex === 'number' &&
        Number.isInteger(p.runIndex) &&
        p.runIndex >= 0 &&
        typeof p.finishReason === 'string'
      );
    case 'session.ended':
      return typeof p.finishReason === 'string';
    default:
      return false;
  }
}

/** 聚合单份会话事件流生成轻量摘要。 */
function summarizeSessionEvents(
  id: string,
  filePath: string,
  events: readonly AgentEvent[],
  corruptedLines: number,
  fallbackMtimeMs: number
): SessionLogSummary {
  let cwd = '';
  let model = '';
  let startedAt = fallbackMtimeMs;
  let updatedAt = fallbackMtimeMs;
  let turns = 0;
  let steps = 0;
  let totalTokens = 0;
  let firstUserMessage = '';
  let lastFinishReason = 'unknown';

  if (events.length > 0) {
    startedAt = events[0]!.timestamp;
    updatedAt = events.at(-1)!.timestamp;
  }

  for (const event of events) {
    if (isSessionStartedRecord(event)) {
      cwd = event.payload.cwd;
      model = event.payload.model;
    } else if (event.type === 'user.message') {
      turns += 1;
      if (!firstUserMessage) {
        const preview = extractMessageText(event.payload.messages).replace(/\s+/g, ' ').trim();
        firstUserMessage =
          preview.length > FIRST_MESSAGE_PREVIEW_MAX_CHARS
            ? `${preview.slice(0, FIRST_MESSAGE_PREVIEW_MAX_CHARS - 1)}…`
            : preview;
      }
    } else if (event.type === 'model.step.completed') {
      steps += 1;
      const inTok = event.payload.usage.inputTokens ?? 0;
      const outTok = event.payload.usage.outputTokens ?? 0;
      totalTokens += inTok + outTok;
      lastFinishReason = event.payload.finishReason;
    } else if (event.type === 'context.compacted') {
      const inTok = event.payload.usage?.inputTokens ?? 0;
      const outTok = event.payload.usage?.outputTokens ?? 0;
      totalTokens += inTok + outTok;
    } else if (event.type === 'run.completed') {
      lastFinishReason = event.payload.finishReason;
    }
  }

  return {
    id,
    filePath,
    cwd,
    model,
    startedAt,
    updatedAt,
    turns,
    steps,
    totalTokens,
    firstUserMessage: firstUserMessage || '(empty)',
    lastFinishReason,
    corruptedLines,
  };
}

/** 从 `ModelMessage[]` 中提取可读纯文本用于会话首句预览或 TUI 重绘。 */
function extractMessageText(messages: readonly { content?: unknown }[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const item of msg.content) {
        if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
          parts.push(item.text);
        }
      }
    }
  }
  return parts.join('\n').trim();
}

/** 从日志路径提取规范会话 ID（去除 `.jsonl` 后缀）。 */
function sessionIdFromPath(filePath: string): string {
  const base = path.basename(filePath);
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
}

/** 类型守卫：识别磁盘日志中的 `session.started` 历史记录（零耦合 `src/session/` 实现）。 */
function isSessionStartedRecord(
  event: AgentEvent
): event is AgentEvent & {
  type: 'session.started';
  payload: { model: string; cwd: string; instructions: string };
} {
  if (event.type !== 'session.started') return false;
  const payload = (event as { payload?: unknown }).payload as Record<string, unknown> | undefined;
  return (
    Boolean(payload) &&
    typeof payload?.model === 'string' &&
    typeof payload?.cwd === 'string' &&
    typeof payload?.instructions === 'string'
  );
}

/** 生成紧凑本地时间戳前缀（YYYYMMDD-HHmmss）。 */
function formatFileTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  ].join('-');
}
