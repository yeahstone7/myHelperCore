import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getDefaultToolOutputsDir } from '../shared/paths.ts';
import type { OutputOffloadOptions, OutputOffloadResult } from './type/consumer.ts';

/** 触发 `run_js` 输出落盘与索引卡片的默认 UTF-8 字节阈值（10 KiB）。 */
export const DEFAULT_OFFLOAD_THRESHOLD_BYTES = 10 * 1024;
/** `run_js` 从沙箱 Worker 捕获原始输出的最大字节与行数安全上限（512 KiB / 20000 行）。 */
export const RUN_JS_CAPTURE_MAX_BYTES = 512 * 1024;
export const RUN_JS_CAPTURE_MAX_LINES = 20_000;

const DEFAULT_PREVIEW_LINES = 25;
const DEFAULT_PREVIEW_SIDE_BYTES = 2 * 1024;

/** 生成当前会话的短落盘目录标签（如 `20261215-193500-a1b2c3d4`），避免并发会话文件名碰撞。 */
export function createOutputSessionTag(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}-${randomBytes(4).toString('hex')}`;
}

/**
 * 检查 `run_js` 原始输出是否超过 10 KiB 阈值：
 * - 未超过时原样透传，零额外开销；
 * - 超过时将完整原文无损落盘至全局目录（默认 `~/.myhelper/tool-outputs/`），并返回含头尾预览、元信息与克制按需读取提示的索引卡片。
 */
export async function offloadLargeOutput(
  options: OutputOffloadOptions
): Promise<OutputOffloadResult> {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_OFFLOAD_THRESHOLD_BYTES;
  const totalBytes = Buffer.byteLength(options.output, 'utf8');
  const lines = options.output.split('\n');
  const totalLines = lines.length;

  if (totalBytes <= thresholdBytes) {
    return { offloaded: false, text: options.output, totalBytes, totalLines };
  }

  // 将完整原始输出写入全局目录（或显式指定的 baseDir），失败时保留头尾预览并附加降级提示而不中断主循环
  const baseDir = options.baseDir ?? getDefaultToolOutputsDir();
  const fileName = `step-${options.step}-call-${options.callSeq}.txt`;
  const absPath = path.resolve(options.cwd, baseDir, options.sessionTag, fileName);
  const cwdRoot = path.resolve(options.cwd);
  const insideCwd = absPath === cwdRoot || absPath.startsWith(cwdRoot + path.sep);
  const displayPath = insideCwd
    ? path.relative(cwdRoot, absPath).split(path.sep).join('/')
    : absPath;

  let writeError: string | undefined;
  try {
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, options.output, 'utf8');
  } catch (error) {
    writeError = error instanceof Error ? error.message : String(error);
  }

  const previewLines = options.previewLines ?? DEFAULT_PREVIEW_LINES;
  const previewSideBytes = options.previewSideBytes ?? DEFAULT_PREVIEW_SIDE_BYTES;
  const previewSection = buildHeadTailPreview(
    options.output,
    lines,
    totalBytes,
    previewLines,
    previewSideBytes
  );

  const card = formatIndexCard({
    totalBytes,
    totalLines,
    thresholdBytes,
    filePath: writeError ? undefined : displayPath,
    writeError,
    previewSection,
  });

  return {
    offloaded: true,
    text: card,
    ...(writeError ? {} : { filePath: absPath }),
    totalBytes,
    totalLines,
  };
}

/** 构造头尾预览片段：多行文本按行+字节双预算留头留尾，超长单行/少行则按 UTF-8 字符边界截取首尾。 */
function buildHeadTailPreview(
  raw: string,
  lines: string[],
  totalBytes: number,
  maxSideLines: number,
  maxSideBytes: number
): string {
  // 多行场景优先按行截取头尾，避免在单行代码或日志中间截断
  if (lines.length > 2) {
    const head = collectHeadLines(lines, maxSideLines, maxSideBytes);
    const tail = collectTailLines(lines, head.count, maxSideLines, maxSideBytes);
    if (head.count > 0 && tail.count > 0 && head.count + tail.count < lines.length) {
      const omittedLines = lines.length - head.count - tail.count;
      const omittedBytes = Math.max(
        0,
        totalBytes - Buffer.byteLength(head.text, 'utf8') - Buffer.byteLength(tail.text, 'utf8')
      );
      const tailStartLine = lines.length - tail.count + 1;
      return [
        `--- HEAD (lines 1-${head.count} of ${lines.length}) ---`,
        head.text,
        `--- ... omitted ${omittedLines} lines (${formatKiB(omittedBytes)}) ... ---`,
        `--- TAIL (lines ${tailStartLine}-${lines.length} of ${lines.length}) ---`,
        tail.text,
      ].join('\n');
    }
  }

  // 单行或极长行场景按 UTF-8 字节边界安全切取首尾，保证绝不切碎中文/Emoji
  const headText = sliceUtf8Head(raw, maxSideBytes);
  const tailText = sliceUtf8Tail(raw, maxSideBytes);
  const omittedBytes = Math.max(
    0,
    totalBytes - Buffer.byteLength(headText, 'utf8') - Buffer.byteLength(tailText, 'utf8')
  );
  return [
    `--- HEAD (first ${formatKiB(Buffer.byteLength(headText, 'utf8'))}) ---`,
    headText,
    `--- ... omitted ${formatKiB(omittedBytes)} ---`,
    `--- TAIL (last ${formatKiB(Buffer.byteLength(tailText, 'utf8'))}) ---`,
    tailText,
  ].join('\n');
}

/** 从首行向后按行数与字节双上限收集头部预览行。 */
function collectHeadLines(
  lines: string[],
  maxLines: number,
  maxBytes: number
): { text: string; count: number } {
  const kept: string[] = [];
  let bytes = 0;

  for (let i = 0; i < lines.length && kept.length < maxLines; i++) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }

  return { text: kept.join('\n'), count: kept.length };
}

/** 从末行向前按行数与字节双上限收集尾部预览行，且不与已选头部行重叠。 */
function collectTailLines(
  lines: string[],
  headCount: number,
  maxLines: number,
  maxBytes: number
): { text: string; count: number } {
  const kept: string[] = [];
  let bytes = 0;

  for (let i = lines.length - 1; i >= headCount && kept.length < maxLines; i--) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }

  kept.reverse();
  return { text: kept.join('\n'), count: kept.length };
}

/** 按最大字节数安全截取 UTF-8 字符串头部，回退跳过续字节避免乱码。 */
function sliceUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** 按最大字节数安全截取 UTF-8 字符串尾部，前移跳过续字节避免乱码。 */
function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

/** 拼装外置输出的索引卡片头信息、落盘路径、克制按需读取引导与头尾预览正文。 */
function formatIndexCard(params: {
  totalBytes: number;
  totalLines: number;
  thresholdBytes: number;
  filePath?: string;
  writeError?: string;
  previewSection: string;
}): string {
  const header = [
    `[Output Index Card: ${formatKiB(params.totalBytes)} (${params.totalBytes} bytes), ${params.totalLines} lines > ${formatKiB(params.thresholdBytes)} threshold]`,
  ];

  if (params.filePath) {
    header.push(`Full output saved to: ${params.filePath}`);
    header.push(
      'Guidance: Read this file with restraint and strictly on demand — do NOT dump the entire file back into context. Use `tools.read({ path, offset, limit })` for small targeted slices, or filter/search it inside `run_js` and return only concise evidence.'
    );
  } else {
    header.push(`[Disk offload skipped: ${params.writeError ?? 'unknown error'}]`);
  }

  return `${header.join('\n')}\n\n${params.previewSection}`;
}

/** 将字节数格式化为易读的 KiB 文本（保留 1 位小数）。 */
function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}
