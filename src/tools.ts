import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { JSONSchema7 } from 'ai';

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_BASH_TIMEOUT_SECONDS = 30;

export interface DomainToolSpec {
  /** Unique tool name, e.g. "billing__list_invoices" */
  name: string;
  /** Optional namespace/group, e.g. "billing" */
  namespace?: string;
  description: string;
  inputSchema: JSONSchema7;
  execute: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface ReadInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface WriteInput {
  path: string;
  content: string;
}

export interface TextEdit {
  oldText: string;
  newText: string;
}

export interface EditInput {
  path: string;
  edits: TextEdit[];
}

export interface BashInput {
  command: string;
  timeout?: number;
}

export interface BashResult {
  exitCode: number;
  output: string;
  truncated: boolean;
  durationMs: number;
}

/**
 * 将目标路径归一化为绝对路径并校验其位于工作区目录内，防止通过 `../` 或绝对路径越界访问。
 */
export function resolveWorkspacePath(cwd: string, targetPath: string): string {
  const root = path.resolve(cwd);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(root, targetPath);

  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Path "${targetPath}" resolves outside workspace "${root}"`);
  }
  return resolved;
}

/**
 * 按最大字节数安全截断 UTF-8 字符串，回退跳过续字节以避免将多字节字符（如中文/Emoji）切碎成乱码。
 */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * 头部截断（留头去尾）：供读文件使用，从首行向后收集内容，超出最大行数或字节数时停止。
 */
function truncateHead(lines: string[], maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES) {
  const kept: string[] = [];
  let bytes = 0;
  let truncatedBy: 'lines' | 'bytes' | 'long line' | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (kept.length >= maxLines) {
      truncatedBy = 'lines';
      break;
    }
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        kept.push(sliceUtf8Bytes(line, maxBytes));
        truncatedBy = 'long line';
        break;
      }
      truncatedBy = 'bytes';
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }

  return {
    content: kept.join('\n'),
    outputLines: kept.length,
    truncated: truncatedBy !== null,
    truncatedBy,
  };
}

/**
 * 尾部截断（留尾去头）：供 Bash 输出使用，从末行向前收集内容并还原顺序，优先保留末尾关键报错日志。
 */
function truncateTail(text: string, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES) {
  const lines = text.split('\n');
  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    if (kept.length >= maxLines) {
      truncated = true;
      break;
    }
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && bytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }

  kept.reverse();
  return {
    content: kept.join('\n'),
    truncated,
    totalLines: lines.length,
    outputLines: kept.length,
  };
}

/**
 * 读取工作区内文本文件，支持 1-indexed 的 offset/limit 分页切片，并对超长输出执行头部截断与续读提示。
 */
export async function execRead(cwd: string, input: ReadInput): Promise<string> {
  const absPath = resolveWorkspacePath(cwd, input.path);
  const raw = await readFile(absPath, 'utf8');
  const allLines = raw.split('\n');
  const totalLines = allLines.length;

  const startLine = input.offset !== undefined ? Math.max(1, Math.floor(input.offset)) : 1;
  if (startLine > totalLines) {
    throw new Error(`Offset ${startLine} is beyond end of file (${totalLines} lines total)`);
  }

  const startIdx = startLine - 1;
  const endIdx =
    input.limit !== undefined
      ? Math.min(totalLines, startIdx + Math.max(1, Math.floor(input.limit)))
      : totalLines;
  const selected = allLines.slice(startIdx, endIdx);

  const result = truncateHead(selected);
  const shownEnd = startLine + result.outputLines - 1;

  let output = result.content;
  if (result.truncatedBy === 'long line') {
    output += `\n\n[Line ${startLine} truncated at ${DEFAULT_MAX_BYTES} bytes. Use a shell command to select a smaller range.]`;
  } else if (result.truncated) {
    output += `\n\n[Showing lines ${startLine}-${shownEnd} of ${totalLines} (truncated by ${result.truncatedBy}). Use offset=${shownEnd + 1} to continue.]`;
  } else if (endIdx < totalLines) {
    output += `\n\n[${totalLines - endIdx} more lines in file. Use offset=${endIdx + 1} to continue.]`;
  }

  return output;
}

/**
 * 在工作区内创建或覆盖 UTF-8 文本文件，必要时自动递归创建父目录。
 */
export async function execWrite(cwd: string, input: WriteInput): Promise<string> {
  const absPath = resolveWorkspacePath(cwd, input.path);
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, input.content, 'utf8');
  return `Successfully wrote ${Buffer.byteLength(input.content, 'utf8')} bytes to ${input.path}`;
}

/**
 * 对工作区内文件执行批量精确替换：校验每段 oldText 唯一匹配且区间不重叠，保留原换行符并一次性原子写回。
 */
export async function execEdit(cwd: string, input: EditInput): Promise<string> {
  const absPath = resolveWorkspacePath(cwd, input.path);
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new Error('edits must be a non-empty array of { oldText, newText }');
  }

  const original = await readFile(absPath, 'utf8');
  const usesCRLF = original.includes('\r\n');
  const normalized = usesCRLF ? original.replace(/\r\n/g, '\n') : original;

  const matches: Array<{ start: number; end: number; newText: string; index: number }> = [];

  for (let i = 0; i < input.edits.length; i++) {
    const edit = input.edits[i]!;
    const oldNorm = edit.oldText.replace(/\r\n/g, '\n');
    const newNorm = edit.newText.replace(/\r\n/g, '\n');

    if (oldNorm.length === 0) {
      throw new Error(`edits[${i}].oldText must not be empty`);
    }

    const first = normalized.indexOf(oldNorm);
    if (first === -1) {
      throw new Error(
        `Could not find edits[${i}].oldText in ${input.path}. Make sure whitespace and punctuation match exactly.`
      );
    }
    const second = normalized.indexOf(oldNorm, first + 1);
    if (second !== -1) {
      throw new Error(
        `edits[${i}].oldText matched multiple locations in ${input.path}. Provide more surrounding context so it is unique.`
      );
    }

    matches.push({ start: first, end: first + oldNorm.length, newText: newNorm, index: i });
  }

  matches.sort((a, b) => a.start - b.start);
  for (let i = 1; i < matches.length; i++) {
    if (matches[i]!.start < matches[i - 1]!.end) {
      throw new Error(
        `edits[${matches[i - 1]!.index}] and edits[${matches[i]!.index}] overlap in ${input.path}. Merge nearby edits into one.`
      );
    }
  }

  let updated = '';
  let cursor = 0;
  for (const m of matches) {
    updated += normalized.slice(cursor, m.start) + m.newText;
    cursor = m.end;
  }
  updated += normalized.slice(cursor);

  if (updated === normalized) {
    throw new Error(`No changes produced for ${input.path}; replacement is identical to original.`);
  }

  const finalText = usesCRLF ? updated.replace(/\n/g, '\r\n') : updated;
  await writeFile(absPath, finalText, 'utf8');

  return `Successfully applied ${matches.length} edit(s) to ${input.path}`;
}

/**
 * 在工作区目录内执行 Bash 命令，支持环境变量白名单隔离、超时与 AbortSignal 进程组级联强杀，以及流式尾部截断。
 */
export async function execBash(
  cwd: string,
  input: BashInput,
  options: { signal?: AbortSignal; cleanEnv?: boolean } = {}
): Promise<BashResult> {
  options.signal?.throwIfAborted();
  const timeoutSec =
    input.timeout !== undefined && Number.isFinite(input.timeout) && input.timeout > 0
      ? input.timeout
      : DEFAULT_BASH_TIMEOUT_SECONDS;
  const start = performance.now();

  return new Promise<BashResult>((resolve) => {
    const { PATH, HOME, TMPDIR, LANG, LC_ALL, TZ } = process.env;
    const group = !!options.signal && process.platform !== 'win32';
    const child = spawn('/bin/bash', [options.cleanEnv ? '-c' : '-lc', input.command], {
      cwd,
      env: options.cleanEnv ? { PATH, HOME, TMPDIR, LANG, LC_ALL, TZ } : process.env,
      detached: group,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let timedOut = false;
    const kill = () => {
      if (group && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          /* Process group already gone; try the direct child. */
        }
      }
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutSec * 1000);
    options.signal?.addEventListener('abort', kill, { once: true });

    const chunks: Buffer[] = [];
    let buffered = 0;
    let dropped = false;
    const append = (chunk: Buffer) => {
      chunks.push(chunk);
      buffered += chunk.length;
      while (buffered > DEFAULT_MAX_BYTES) {
        dropped = true;
        const first = chunks[0]!;
        const n = Math.min(first.length, buffered - DEFAULT_MAX_BYTES);
        if (n === first.length) chunks.shift();
        else chunks[0] = first.subarray(n);
        buffered -= n;
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
      const durationMs = Math.round(performance.now() - start);
      const rawOutput = Buffer.concat(chunks).toString('utf8');
      const { content, truncated, totalLines, outputLines } = truncateTail(rawOutput);

      let output = content;
      if (dropped) {
        output = `[Output truncated to last ${DEFAULT_MAX_BYTES} bytes and ${DEFAULT_MAX_LINES} lines]\n${output}`;
      } else if (truncated) {
        output = `[Showing last ${outputLines} of ${totalLines} lines]\n${output}`;
      }
      if (timedOut) {
        output += `\n[Command timed out after ${timeoutSec}s]`;
      }

      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        output: output || '(no output)',
        truncated: dropped || truncated,
        durationMs,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
      resolve({
        exitCode: 1,
        output: `Failed to execute bash: ${err.message}`,
        truncated: false,
        durationMs: Math.round(performance.now() - start),
      });
    });
  });
}
