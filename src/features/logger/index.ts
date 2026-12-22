import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentEvent,
  CoreAgentEvent,
  EventBus,
  Unsubscribe,
} from '../../core/contract/index.ts';
import { getDefaultLogsDir } from '../../core/shared/paths.ts';
import {
  forkSessionLogFile,
  loadSessionEvents,
  resolveSessionLogPath,
  toCoreHydrationEvents,
} from './store.ts';
import type {
  JsonlLoggerFeature,
  JsonlLoggerOptions,
  ResumedSessionFeature,
  SessionResumeFeatureOptions,
} from './type/logger.ts';

export {
  extractTranscriptReplayEntries,
  forkSessionLogFile,
  listSavedSessions,
  loadSessionEvents,
  resolveSessionLogPath,
  toCoreHydrationEvents,
} from './store.ts';
export type {
  ForkSessionLogOptions,
  JsonlLoggerFeature,
  JsonlLoggerOptions,
  ListSavedSessionsOptions,
  LoadedSessionLog,
  ResolveSessionLogOptions,
  ResumedSessionFeature,
  SessionLogSummary,
  SessionResumeFeatureOptions,
  TranscriptReplayEntry,
} from './type/logger.ts';

/**
 * 创建完全独立于 Core 的 JSONL 会话日志与恢复可插拔特性：
 * - 若传入 `initialEvents`，通过 `getInitialEvents()` 在活跃总线挂载前向 Core 提供历史事件以静默水合上下文；
 * - 在 `attach(bus)` 时自动补齐受损文件尾换行符，订阅 EventBus 全部领域事件并按行实时追加落盘。
 */
export function createJsonlLoggerFeature(options: JsonlLoggerOptions = {}): JsonlLoggerFeature {
  const filePath = resolveLogFilePath(options);
  const initialEvents = options.initialEvents;

  return {
    name: 'jsonl-logger',
    filePath,
    ...(initialEvents && initialEvents.length > 0
      ? {
          getInitialEvents(): readonly CoreAgentEvent[] {
            return toCoreHydrationEvents(initialEvents);
          },
        }
      : {}),
    async attach(bus: EventBus): Promise<Unsubscribe> {
      await mkdir(path.dirname(filePath), { recursive: true });
      await ensureTrailingNewlineIfNeeded(filePath);
      return bus.subscribe(async (event) => {
        await appendFile(filePath, `${serializeEventLine(event)}\n`, 'utf8');
      });
    },
  };
}

/**
 * 一步构建“从磁盘 `.jsonl` 恢复会话并继续落盘”的可插拔特性：
 * 负责解析 `last`/短 ID/路径、加载历史事件流、校验非空、按需 `--fork` 分叉新文件，
 * 返回的 `ResumedSessionFeature` 可直接塞入 `createAgentSession({ features })`，使 Core 对磁盘恢复零感知。
 */
export async function createSessionResumeFeature(
  options: SessionResumeFeatureOptions
): Promise<ResumedSessionFeature> {
  const targetPath = await resolveSessionLogPath(options.target, {
    logDir: options.logDir,
    cwd: options.cwd,
    excludeFilePath: options.excludeFilePath,
  });
  const loaded = await loadSessionEvents(targetPath);
  if (loaded.events.length === 0) {
    throw new Error(
      `Session log contains no valid events (${targetPath}, corruptedLines=${loaded.corruptedLines}).`
    );
  }

  const forked = Boolean(options.fork);
  const filePath = forked
    ? await forkSessionLogFile(loaded.events, { logDir: options.logDir })
    : loaded.filePath;
  const baseFeature = createJsonlLoggerFeature({
    filePath,
    initialEvents: loaded.events,
  });

  return {
    ...baseFeature,
    loaded,
    forked,
    ...(loaded.summary.model ? { savedModel: loaded.summary.model } : {}),
    ...(loaded.summary.cwd ? { savedCwd: loaded.summary.cwd } : {}),
  };
}

/** 推导本次会话的 JSONL 日志绝对路径（默认全局 `~/.myhelper/logs/<时间戳>-<短id>.jsonl`）。 */
function resolveLogFilePath(options: JsonlLoggerOptions): string {
  if (options.filePath) {
    return path.resolve(options.filePath);
  }
  const logDir = options.logDir ? path.resolve(options.logDir) : getDefaultLogsDir();
  const stamp = formatFileTimestamp(new Date());
  const shortId = randomUUID().slice(0, 8);
  return path.join(logDir, `${stamp}-${shortId}.jsonl`);
}

/** 生成适合作为文件名的紧凑本地时间前缀（YYYYMMDD-HHmmss）。 */
function formatFileTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  ].join('-');
}

/** 将单条领域事件安全序列化为单行 JSON（兼容 BigInt，避免日志写入异常打断主会话）。 */
function serializeEventLine(event: AgentEvent): string {
  return JSON.stringify(event, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value
  );
}

/**
 * 若目标 `.jsonl` 已存在且非空但末尾缺少换行符（例如上次进程写到半行时被强杀），
 * 先补写一个 `\n`，避免恢复续写的新事件直接拼接到损坏残行尾部导致二次损坏。
 */
async function ensureTrailingNewlineIfNeeded(filePath: string): Promise<void> {
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return;
  }
  if (size <= 0) return;

  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(1);
    const { bytesRead } = await fh.read(buf, 0, 1, size - 1);
    if (bytesRead === 1 && buf[0] !== 0x0a) {
      await appendFile(filePath, '\n', 'utf8');
    }
  } finally {
    await fh.close();
  }
}
