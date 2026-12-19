import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import {
  getQuickJS,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSRuntime,
} from 'quickjs-emscripten';
import type { CallMessage, DoneMessage, ReplyMessage, RunMessage } from './type/protocol.ts';
import type {
  ActiveRun,
  EvalOutcome,
  OutputBuffer,
  SandboxBindings,
  SandboxHandles,
} from './type/runtime.ts';

if (!parentPort) {
  throw new Error('sandbox/worker.ts must run inside a Worker thread');
}

// 单次脚本隔离资源上限：64 MiB 堆内存、1 MiB 调用栈
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_STACK_BYTES = 1024 * 1024;

// 每个 Worker 线程仅加载并编译一次 QuickJS WASM 模块。
const QuickJS = await getQuickJS();
let active: ActiveRun | undefined;

parentPort.on('message', handleWorkerMessage);

/** 主入口函数：分发主线程下发的脚本执行（run）与工具回包（reply）消息。 */
function handleWorkerMessage(msg: RunMessage | ReplyMessage) {
  if (msg.type === 'run') {
    if (active) {
      post({ type: 'done', runId: msg.runId, exitCode: 1, output: 'Error: Overlapping scripts' });
      return;
    }
    void runScript(msg);
  } else if (msg.type === 'reply') {
    handleReply(msg);
  }
}

/**
 * 核心流程：在全新 QuickJS Runtime + Context 中执行单段异步脚本。
 * 主流程：createOutputBuffer -> createSandbox -> installBindings -> evaluateAndFinish -> disposeSandbox -> post(done)。
 */
async function runScript(msg: RunMessage) {
  const { runId, code, maxBytes, maxLines, timeoutMs } = msg;
  const buffer = createOutputBuffer(maxBytes, maxLines);
  const sandbox = createSandbox(timeoutMs);
  const pending = new Map<number, QuickJSDeferredPromise>();

  let bindings: SandboxBindings | undefined;
  let exitCode = 0;
  let failure = '';

  try {
    bindings = installBindings(sandbox.vm, runId, buffer.emit, pending);
    active = { runId, runtime: sandbox.runtime, vm: sandbox.vm, pending, parseJsonFn: bindings.parseJsonFn };

    const outcome = await evaluateAndFinish(sandbox, bindings, pending, code, timeoutMs);
    exitCode = outcome.exitCode;
    failure = outcome.failure;
  } catch (error) {
    exitCode = 1;
    failure = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  } finally {
    active = undefined;
    disposeSandbox(sandbox, bindings, pending);
  }

  post({ type: 'done', runId, exitCode, output: buffer.build(failure) });
}

/** 接收主线程返回的工具结果，反序列化后 resolve/reject 对应 QuickJS Promise 并推进微任务队列。 */
function handleReply(msg: ReplyMessage) {
  if (!active || active.runId !== msg.runId) return;
  const deferred = active.pending.get(msg.id);
  if (!deferred) return;
  active.pending.delete(msg.id);

  const { vm, runtime, parseJsonFn } = active;
  if (msg.ok) {
    // 成功回包：用缓存的原始 JSON.parse 在沙箱内反序列化后 resolve，避免受用户篡改影响
    const strH = vm.newString(msg.payload);
    const parsedRes = vm.callFunction(parseJsonFn, vm.undefined, strH);
    strH.dispose();

    if (parsedRes.error) {
      const dumped = vm.dump(parsedRes.error);
      parsedRes.error.dispose();
      const errH = vm.newError(formatError(dumped));
      deferred.reject(errH);
      errH.dispose();
    } else {
      deferred.resolve(parsedRes.value);
      parsedRes.value.dispose();
    }
  } else {
    // 失败回包：将宿主错误文本封装为沙箱内 Error 对象并 reject
    const errH = vm.newError(msg.payload);
    deferred.reject(errH);
    errH.dispose();
  }

  // 释放 deferred 句柄并排空微任务队列，驱动 await 后的脚本继续执行
  deferred.dispose();
  drainJobs(runtime);
}

/** 创建带字节与行数上限（且不截断多字节 UTF-8 字符）的脚本输出收集器。 */
function createOutputBuffer(maxBytes: number, maxLines: number): OutputBuffer {
  const lines: string[] = [];
  let bytes = 0;
  let truncated = false;

  /** 追加一条文本日志，超出字节或行数预算时安全截断并标记。 */
  const emit = (value: string) => {
    if (truncated) return;

    // 超出剩余字节预算时按 UTF-8 字符边界回退截断，防止切碎多字节字符
    const chunk = Buffer.from(value, 'utf8');
    const remaining = maxBytes - bytes;
    if (chunk.length > remaining) {
      truncated = true;
      let end = Math.max(0, remaining);
      while (end > 0 && (chunk[end]! & 0xc0) === 0x80) end--;
      lines.push(chunk.subarray(0, end).toString('utf8'));
    } else {
      lines.push(value);
    }

    bytes += chunk.length + 1;
    if (lines.length > maxLines) truncated = true;
  };

  /** 汇总最终输出文本，按需追加截断提示与错误信息。 */
  const build = (failure: string): string => {
    const output = lines.length ? lines.join('\n').split('\n') : [];
    if (output.length > maxLines) truncated = true;
    output.length = Math.min(maxLines, output.length);

    if (truncated) output.push('[Output truncated. Filter the data or request fewer lines.]');
    if (failure) output.push(failure);

    return output.join('\n').trimEnd() || '(no output)';
  };

  return { emit, build };
}

/** 新建独立的 QuickJS Runtime 与 Context，并配置堆内存、调用栈及超时中断上限。 */
function createSandbox(timeoutMs: number): SandboxHandles {
  const runtime = QuickJS.newRuntime();
  const deadline = Date.now() + timeoutMs;

  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));

  return { runtime, vm: runtime.newContext(), deadline };
}

/** 向 QuickJS Context 注入底层宿主桥接函数，并在全局挂载冻结的 tools / console / text / sha256 接口。 */
function installBindings(
  vm: QuickJSContext,
  runId: number,
  emit: (value: string) => void,
  pending: Map<number, QuickJSDeferredPromise>
): SandboxBindings {
  let serial = 0;

  // 注册宿主工具桥接：在沙箱内返回挂起 Promise，发消息让主线程异步代办
  const callHostFn = vm.newFunction('__callHost', (nameH, argsJsonH) => {
    if (active?.runId !== runId) throw new Error('Script already finished');

    const name = vm.getString(nameH);
    const argsJson = argsJsonH ? vm.getString(argsJsonH) : '{}';
    const args = JSON.parse(argsJson) as Record<string, unknown>;

    const id = ++serial;
    const deferred = vm.newPromise();
    pending.set(id, deferred);
    post({ type: 'call', runId, id, name, args });

    return deferred.handle;
  });

  const emitFn = vm.newFunction('__emit', (strH) => {
    emit(vm.getString(strH));
    return vm.undefined;
  });

  const digestFn = vm.newFunction('__digest', (strH) => {
    const hex = createHash('sha256').update(vm.getString(strH)).digest('hex');
    return vm.newString(hex);
  });

  // 执行引导脚本绑定冻结的全局工具，并立即释放临时句柄
  const factory = vm.unwrapResult(vm.evalCode(BOOTSTRAP_JS, 'myhelper-api.js'));
  const apiRes = vm.callFunction(factory, vm.undefined, callHostFn, emitFn, digestFn);
  factory.dispose();
  callHostFn.dispose();
  emitFn.dispose();
  digestFn.dispose();

  // 提取引导脚本保留的原始 JSON.parse 与收尾输出句柄，供宿主安全调用
  const api = vm.unwrapResult(apiRes);
  const parseJsonFn = vm.getProp(api, 'parseJson');
  const finishFn = vm.getProp(api, 'finish');
  api.dispose();

  return { parseJsonFn, finishFn };
}

/** 将用户脚本包装为异步 IIFE 在 QuickJS 中求值、等待其 Promise 落定并格式化返回值。 */
async function evaluateAndFinish(
  sandbox: SandboxHandles,
  bindings: SandboxBindings,
  pending: Map<number, QuickJSDeferredPromise>,
  code: string,
  timeoutMs: number
): Promise<EvalOutcome> {
  // 包装为异步 IIFE 在沙箱中求值，同步语法错误或立即抛错直接分类返回
  const { vm, runtime, deadline } = sandbox;
  const evalRes = vm.evalCode(`(async () => {\n${code}\n})()`, 'agent.js');
  if (evalRes.error) {
    const dumped = vm.dump(evalRes.error);
    evalRes.error.dispose();
    return classifyError(dumped, deadline, timeoutMs, code);
  }

  // 将 QuickJS Promise 桥接为宿主 Promise 并排空微任务队列
  const settledPromise = vm.resolvePromise(evalRes.value);
  evalRes.value.dispose();
  drainJobs(runtime);

  const settled = await settledPromise;
  if (settled.error) {
    const dumped = vm.dump(settled.error);
    settled.error.dispose();
    return classifyError(dumped, deadline, timeoutMs, code);
  }

  // 拦截漏写 await 的挂起工具调用，并格式化脚本返回值
  try {
    if (pending.size > 0) {
      return { exitCode: 1, failure: 'Error: Await all tool calls before returning' };
    }

    const finRes = vm.callFunction(bindings.finishFn, vm.undefined, settled.value);
    if (finRes.error) {
      const dumped = vm.dump(finRes.error);
      finRes.error.dispose();
      return { exitCode: 1, failure: formatError(dumped, code) };
    }
    finRes.value.dispose();

    return { exitCode: 0, failure: '' };
  } finally {
    settled.value.dispose();
  }
}

/** 释放所有未决 Promise、引导函数句柄以及 QuickJS Context/Runtime，确保零句柄泄漏。 */
function disposeSandbox(
  sandbox: SandboxHandles,
  bindings: SandboxBindings | undefined,
  pending: Map<number, QuickJSDeferredPromise>
) {
  for (const deferred of pending.values()) {
    deferred.dispose();
  }
  pending.clear();

  bindings?.parseJsonFn.dispose();
  bindings?.finishFn.dispose();
  sandbox.vm.dispose();
  sandbox.runtime.dispose();
}

/** 区分超时中断（退出码 124）与普通语法/运行错误（退出码 1），并将错误格式化为可读文本。 */
function classifyError(
  dumped: unknown,
  deadline: number,
  timeoutMs: number,
  code?: string
): EvalOutcome {
  const rawMsg =
    dumped && typeof dumped === 'object' ? (dumped as { message?: unknown }).message : dumped;
  const interrupted = typeof rawMsg === 'string' && rawMsg.includes('interrupted');
  if (Date.now() >= deadline && interrupted) {
    return { exitCode: 124, failure: `Script timed out after ${timeoutMs / 1000}s.` };
  }
  return { exitCode: 1, failure: formatError(dumped, code) };
}

const MAX_ERROR_CHARS = 2000;
const SYNTAX_CONTEXT_LINES = 2;
const SYNTAX_MAX_LINE_WIDTH = 160;

/** 将 QuickJS 导出的异常对象格式化为可读错误文本，为 SyntaxError 修正行号并附带源码片段与 ^ 指示符。 */
function formatError(dumped: unknown, code?: string): string {
  if (dumped && typeof dumped === 'object') {
    const err = dumped as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
      lineNumber?: unknown;
    };
    const name = typeof err.name === 'string' && err.name ? err.name : 'Error';
    const message = typeof err.message === 'string' ? err.message : '';
    const head = message ? `${name}: ${message}` : name;
    const stack = typeof err.stack === 'string' ? err.stack : '';
    const locMatch = stack.match(/agent\.js:(\d+)(?::(\d+))?/);

    // 针对 SyntaxError 扣除异步 IIFE 包装的 1 行偏移，并附带上下源码片段、列指示符与高频修复提示
    if (name === 'SyntaxError' && code !== undefined) {
      const rawLine = locMatch
        ? Number(locMatch[1])
        : typeof err.lineNumber === 'number'
          ? err.lineNumber
          : undefined;
      const col = locMatch?.[2] ? Number(locMatch[2]) : undefined;
      if (rawLine !== undefined && Number.isFinite(rawLine) && rawLine >= 1) {
        return formatSyntaxErrorWithContext(head, message, code, rawLine, col).slice(
          0,
          MAX_ERROR_CHARS
        );
      }
    }

    const base = locMatch ? `${head} (${locMatch[0]})` : head;

    // 针对模型高频误将局部变量命名为 tools 触发 TDZ 的场景，附加明确修复提示
    if (name === 'ReferenceError' && /\btools\b.*not initialized/i.test(message)) {
      return `${base}\nHint: Do not declare a local variable named "tools" (it shadows the global tools object). Rename your local variable (e.g. "domainTools").`.slice(
        0,
        MAX_ERROR_CHARS
      );
    }
    return base.slice(0, MAX_ERROR_CHARS);
  }
  return String(dumped).slice(0, MAX_ERROR_CHARS);
}

/** 构造带修正行号、上下源码片段、^ 列定位与常见语法提示的 SyntaxError 错误文本。 */
function formatSyntaxErrorWithContext(
  head: string,
  message: string,
  code: string,
  rawLine: number,
  col?: number
): string {
  const lines = code.split('\n');
  // 包装模板为 `(async () => {\n${code}\n})()`，故用户代码第 1 行对应 agent.js 第 2 行
  const userLine = rawLine - 1;
  const output: string[] = [];

  if (userLine > lines.length) {
    output.push(`${head} (end of script, after line ${lines.length})`);
    const start = Math.max(1, lines.length - 1);
    const width = String(lines.length).length;
    for (let ln = start; ln <= lines.length; ln++) {
      const marker = ln === lines.length ? '>' : ' ';
      const text = clipContextLine(lines[ln - 1]!.replace(/\t/g, '  '), SYNTAX_MAX_LINE_WIDTH);
      output.push(`${marker} ${String(ln).padStart(width)} | ${text}`);
    }
    output.push(
      'Hint: Reached end of script — check for an unclosed "(", "{", "[", string, or template literal.'
    );
    return output.join('\n');
  }

  const targetLine = Math.max(1, userLine);
  const locationLabel =
    col !== undefined ? `line ${targetLine}, col ${col}` : `line ${targetLine}`;
  output.push(`${head} (${locationLabel})`);

  const start = Math.max(1, targetLine - SYNTAX_CONTEXT_LINES);
  const end = Math.min(lines.length, targetLine + SYNTAX_CONTEXT_LINES);
  const width = String(end).length;

  for (let ln = start; ln <= end; ln++) {
    const rawText = lines[ln - 1] ?? '';
    const isTarget = ln === targetLine;
    const prefix = `${isTarget ? '>' : ' '} ${String(ln).padStart(width)} | `;

    if (isTarget && col !== undefined) {
      const windowed = windowLineAroundCol(rawText, col, SYNTAX_MAX_LINE_WIDTH);
      output.push(`${prefix}${windowed.text}`);
      output.push(`${' '.repeat(width + 3)}| ${' '.repeat(windowed.caretCol)}^`);
    } else {
      output.push(`${prefix}${clipContextLine(rawText.replace(/\t/g, '  '), SYNTAX_MAX_LINE_WIDTH)}`);
    }
  }

  if (/unexpected end of string/i.test(message)) {
    output.push(
      'Hint: Check for unescaped quotes, backticks, backslashes, or a literal newline inside a string (use template literals or escape with \\).'
    );
  }
  return output.join('\n');
}

/** 对非出错的上下文行做定宽尾部截断，防止超长单行字符串挤爆报错输出。 */
function clipContextLine(expanded: string, maxWidth: number): string {
  if (expanded.length <= maxWidth) return expanded;
  return `${expanded.slice(0, maxWidth - 3)}...`;
}

/** 围绕指定 1-based 列号截取定宽窗口并换算制表符展开后的 ^ 指示符偏移量。 */
function windowLineAroundCol(
  rawLine: string,
  col: number,
  maxWidth: number
): { text: string; caretCol: number } {
  const safeCol = Math.max(1, Math.min(col, rawLine.length + 1));
  const visualCol = rawLine.slice(0, safeCol - 1).replace(/\t/g, '  ').length;
  const expanded = rawLine.replace(/\t/g, '  ');
  if (expanded.length <= maxWidth) {
    return { text: expanded, caretCol: visualCol };
  }

  const half = Math.floor(maxWidth / 2);
  let sliceStart = Math.max(0, visualCol - half);
  let sliceEnd = sliceStart + maxWidth;
  if (sliceEnd > expanded.length) {
    sliceEnd = expanded.length;
    sliceStart = Math.max(0, sliceEnd - maxWidth);
  }
  const hasLeft = sliceStart > 0;
  const hasRight = sliceEnd < expanded.length;
  const body = expanded.slice(sliceStart, sliceEnd);
  const text = `${hasLeft ? '...' : ''}${body}${hasRight ? '...' : ''}`;
  const caretCol = (hasLeft ? 3 : 0) + (visualCol - sliceStart);
  return { text, caretCol: Math.max(0, caretCol) };
}

/** 排空 QuickJS 运行时内所有待执行的微任务队列（Promise 回调），防止异步链停滞。 */
function drainJobs(runtime: QuickJSRuntime) {
  const res = runtime.executePendingJobs();
  if (res.error) {
    res.error.dispose();
  }
}

/** 向主线程发送工具调用请求或脚本执行完成消息。 */
function post(msg: CallMessage | DoneMessage) {
  parentPort!.postMessage(msg);
}

/** 注入沙箱内部的引导脚本：封装隔离后的全局工具对象并缓存原始 JSON.parse。 */
const BOOTSTRAP_JS = `
(callHost, emit, digest) => {
  const show = (x) => {
    if (typeof x === 'string') return x;
    try {
      return JSON.stringify(x, (_, v) => typeof v === 'bigint' ? String(v) : v) ?? String(x);
    } catch {
      return String(x);
    }
  };
  const log = (...args) => emit(args.map(show).join(' '));
  const call = (name, args = {}) => callHost(name, JSON.stringify(args));

  globalThis.tools = Object.freeze({
    read: (args) => call('read', args),
    write: (args) => call('write', args),
    edit: (args) => call('edit', args),
    bash: (args) => call('bash', args),
    list: (args) => call('list_tools', args),
    call: (name, args = {}) => call('call_tool', { name, args }),
  });
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log });
  globalThis.text = log;
  globalThis.sha256 = (s) => digest(String(s));

  const parseJson = JSON.parse;
  return {
    parseJson: (s) => parseJson(s),
    finish: (value) => { if (value !== undefined) log(value); },
  };
}
`;
