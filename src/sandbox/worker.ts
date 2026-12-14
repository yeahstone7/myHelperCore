import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import {
  getQuickJS,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from 'quickjs-emscripten';
import type { CallMessage, DoneMessage, ReplyMessage, RunMessage } from './protocol.ts';

if (!parentPort) {
  throw new Error('sandbox/worker.ts must run inside a Worker thread');
}

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_STACK_BYTES = 1024 * 1024;

// Load and compile the QuickJS WASM module once per Worker thread.
const QuickJS = await getQuickJS();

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

interface ActiveRun {
  runId: number;
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  pending: Map<number, QuickJSDeferredPromise>;
  parseJsonFn: QuickJSHandle;
  deadline: number;
}

let active: ActiveRun | undefined;

/** 向主线程发送工具调用请求或脚本执行完成消息。 */
function post(msg: CallMessage | DoneMessage) {
  parentPort!.postMessage(msg);
}

/** 将 QuickJS 导出的异常对象格式化为可读错误文本，并附带 agent.js 行列号（限 2000 字符）。 */
function formatError(dumped: unknown): string {
  if (dumped && typeof dumped === 'object') {
    const err = dumped as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof err.name === 'string' && err.name ? err.name : 'Error';
    const message = typeof err.message === 'string' ? err.message : '';
    const head = message ? `${name}: ${message}` : name;
    const stack = typeof err.stack === 'string' ? err.stack : '';
    const loc = stack.match(/agent\.js:\d+(?::\d+)?/)?.[0];
    return (loc ? `${head} (${loc})` : head).slice(0, 2000);
  }
  return String(dumped).slice(0, 2000);
}

/** 判断 QuickJS 异常是否由超时中断处理器（interrupted）触发。 */
function isInterrupted(dumped: unknown): boolean {
  if (dumped && typeof dumped === 'object') {
    const msg = (dumped as { message?: unknown }).message;
    return typeof msg === 'string' && msg.includes('interrupted');
  }
  return typeof dumped === 'string' && dumped.includes('interrupted');
}

/** 排空 QuickJS 运行时内所有待执行的微任务队列（Promise 回调），防止异步链停滞。 */
function drainJobs(runtime: QuickJSRuntime) {
  const res = runtime.executePendingJobs();
  if (res.error) {
    res.error.dispose();
  }
}

/**
 * 在全新 QuickJS Runtime + Context 中执行单段异步脚本：
 * 设置内存/栈/超时中断限制、注入 tools/console/sha256 绑定、检查未 await 的调用并在 finally 彻底释放句柄。
 */
async function runScript(msg: RunMessage) {
  const { runId, code, maxBytes, maxLines, timeoutMs } = msg;
  const lines: string[] = [];
  let bytes = 0;
  let truncated = false;

  const emit = (value: string) => {
    if (truncated) return;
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

  const runtime = QuickJS.newRuntime();
  const deadline = Date.now() + timeoutMs;
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));

  const vm = runtime.newContext();
  const pending = new Map<number, QuickJSDeferredPromise>();
  let serial = 0;

  let parseJsonFn: QuickJSHandle | undefined;
  let finishFn: QuickJSHandle | undefined;
  let exitCode = 0;
  let failure = '';

  try {
    const callHostFn = vm.newFunction('__callHost', (nameH, argsJsonH) => {
      if (active?.runId !== runId) {
        throw new Error('Script already finished');
      }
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

    const factoryRes = vm.evalCode(BOOTSTRAP_JS, 'myhelper-api.js');
    const factory = vm.unwrapResult(factoryRes);
    const apiRes = vm.callFunction(factory, vm.undefined, callHostFn, emitFn, digestFn);
    factory.dispose();
    callHostFn.dispose();
    emitFn.dispose();
    digestFn.dispose();

    const api = vm.unwrapResult(apiRes);
    parseJsonFn = vm.getProp(api, 'parseJson');
    finishFn = vm.getProp(api, 'finish');
    api.dispose();

    active = { runId, runtime, vm, pending, parseJsonFn, deadline };

    const wrapped = `(async () => {\n${code}\n})()`;
    const evalRes = vm.evalCode(wrapped, 'agent.js');
    if (evalRes.error) {
      const dumped = vm.dump(evalRes.error);
      evalRes.error.dispose();
      if (Date.now() >= deadline && isInterrupted(dumped)) {
        exitCode = 124;
        failure = `Script timed out after ${timeoutMs / 1000}s.`;
      } else {
        exitCode = 1;
        failure = formatError(dumped);
      }
    } else {
      const settledPromise = vm.resolvePromise(evalRes.value);
      evalRes.value.dispose();
      drainJobs(runtime);

      const settled = await settledPromise;
      if (settled.error) {
        const dumped = vm.dump(settled.error);
        settled.error.dispose();
        if (Date.now() >= deadline && isInterrupted(dumped)) {
          exitCode = 124;
          failure = `Script timed out after ${timeoutMs / 1000}s.`;
        } else {
          exitCode = 1;
          failure = formatError(dumped);
        }
      } else {
        try {
          if (pending.size > 0) {
            exitCode = 1;
            failure = 'Error: Await all tool calls before returning';
          } else {
            const finRes = vm.callFunction(finishFn, vm.undefined, settled.value);
            if (finRes.error) {
              const dumped = vm.dump(finRes.error);
              finRes.error.dispose();
              exitCode = 1;
              failure = formatError(dumped);
            } else {
              finRes.value.dispose();
            }
          }
        } finally {
          settled.value.dispose();
        }
      }
    }
  } catch (error) {
    exitCode = 1;
    failure = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  } finally {
    active = undefined;
    for (const deferred of pending.values()) {
      deferred.dispose();
    }
    pending.clear();
    parseJsonFn?.dispose();
    finishFn?.dispose();
    vm.dispose();
    runtime.dispose();
  }

  const output = lines.length ? lines.join('\n').split('\n') : [];
  if (output.length > maxLines) truncated = true;
  output.length = Math.min(maxLines, output.length);
  if (truncated) output.push('[Output truncated. Filter the data or request fewer lines.]');
  if (failure) output.push(failure);

  post({ type: 'done', runId, exitCode, output: output.join('\n').trimEnd() || '(no output)' });
}

/** 接收主线程返回的工具结果，反序列化后 resolve/reject 对应 QuickJS Promise 并推进微任务队列。 */
function handleReply(msg: ReplyMessage) {
  if (!active || active.runId !== msg.runId) return;
  const deferred = active.pending.get(msg.id);
  if (!deferred) return;
  active.pending.delete(msg.id);

  const { vm, runtime, parseJsonFn } = active;
  if (msg.ok) {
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
    const errH = vm.newError(msg.payload);
    deferred.reject(errH);
    errH.dispose();
  }
  deferred.dispose();
  drainJobs(runtime);
}

parentPort.on('message', (msg: RunMessage | ReplyMessage) => {
  if (msg.type === 'run') {
    if (active) {
      post({ type: 'done', runId: msg.runId, exitCode: 1, output: 'Error: Overlapping scripts' });
      return;
    }
    void runScript(msg);
  } else if (msg.type === 'reply') {
    handleReply(msg);
  }
});
