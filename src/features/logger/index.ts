import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent, EventBus, Unsubscribe } from '../../core/contract/index.ts';
import { getDefaultLogsDir } from '../../core/shared/paths.ts';
import type { JsonlLoggerFeature, JsonlLoggerOptions } from './type/logger.ts';

export type { JsonlLoggerFeature, JsonlLoggerOptions } from './type/logger.ts';

/**
 * 创建完全独立于 Core 的 JSONL 会话日志可插拔特性：
 * 订阅 EventBus 全部领域事件并按行实时落盘到 `.jsonl` 文件，
 * 覆盖 Skill 注入、用户消息、模型思考与生成代码、工具结果、Token 用量与会话收尾全链路。
 */
export function createJsonlLoggerFeature(options: JsonlLoggerOptions = {}): JsonlLoggerFeature {
  const filePath = resolveLogFilePath(options);

  return {
    name: 'jsonl-logger',
    filePath,
    async attach(bus: EventBus): Promise<Unsubscribe> {
      await mkdir(path.dirname(filePath), { recursive: true });
      return bus.subscribe(async (event) => {
        await appendFile(filePath, `${serializeEventLine(event)}\n`, 'utf8');
      });
    },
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
