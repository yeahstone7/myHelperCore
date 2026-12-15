import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  execBash,
  execEdit,
  execRead,
  execWrite,
} from '../../shared/tools.ts';
import type { DomainToolSpec } from '../../contract/tools.ts';
import type { CallMessage, DoneMessage, ReplyMessage, RunMessage } from './type/protocol.ts';
import type { QuickJsRunnerOptions, ScriptResult } from './type/runtime.ts';

/**
 * 基于单 Worker 线程 + QuickJS (WASM) 的脚本沙箱运行器：
 * 顶层脚本按 FIFO 串行执行，单段脚本内支持 Promise.all 并发调用宿主工具；
 * 每次执行在全新 QuickJS Runtime/Context 中隔离运行，超时或异常时自动回收并重建 Worker。
 */
export class QuickJsRunner {
  private worker?: Worker;
  private readonly cwd: string;
  /** 按工具名索引的外部/领域工具注册表。 */
  private readonly catalog: Map<string, DomainToolSpec>;
  /** 单次脚本从 Worker 捕获回传的最大 UTF-8 字节数与最大行数。 */
  private readonly maxOutputBytes: number;
  private readonly maxOutputLines: number;
  /** 递增脚本执行序号（runId），用于丢弃过期 Worker 回包。 */
  private sequence = 0;
  /** FIFO 串行队列尾节点，保证顶层脚本严格按提交顺序执行。 */
  private tail = Promise.resolve();
  /** 取消当前在途脚本的钩子，供 close() 或 Worker 异常退出时立即止损。 */
  private cancel?: (reason: string) => void;
  private closed = false;

  /** 初始化运行器，绑定工作区根目录、可选外部/领域工具索引表及输出捕获上限。 */
  constructor(
    cwd: string,
    extraTools: DomainToolSpec[] = [],
    options: QuickJsRunnerOptions = {}
  ) {
    this.cwd = cwd;
    this.catalog = new Map(extraTools.map((t) => [t.name, t]));
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_BYTES;
    this.maxOutputLines = options.maxOutputLines ?? DEFAULT_MAX_LINES;
  }

  /** 返回当前存活 Worker 线程的 ID；未启动或已关闭时为 undefined。 */
  get threadId(): number | undefined {
    return this.worker?.threadId;
  }

  /** 公开主入口：按 FIFO 队列提交一段 JS 脚本到沙箱执行，支持超时与外部 AbortSignal 取消。 */
  run(code: string, timeoutSeconds = 60, signal?: AbortSignal): Promise<ScriptResult> {
    const result = this.tail.then(() => this.execute(code, timeoutSeconds, signal));
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  /** 关闭运行器：取消在途脚本、终止 Worker 线程并等待队列尾部清理完成。 */
  async close() {
    this.closed = true;
    this.cancel?.('Runner closed');
    const w = this.worker;
    this.worker = undefined;
    if (w) await w.terminate();
    await this.tail;
  }

  /** 执行单次脚本：管理主线程超时定时器、AbortSignal 取消、消息桥接与超时后 Worker 回收。 */
  private execute(code: string, timeoutSeconds: number, signal?: AbortSignal): Promise<ScriptResult> {
    if (this.closed) throw new Error('Runner is closed');
    signal?.throwIfAborted();

    const start = performance.now();
    const worker = this.worker ?? this.start();
    const runId = ++this.sequence;
    const timeoutMs = Math.min(2 ** 31 - 1, Math.max(10, Math.round(timeoutSeconds * 1000)));
    const innerCalls: Record<string, number> = Object.create(null);
    const controller = new AbortController();

    return new Promise((resolve) => {
      // 统一收口：确保单次执行只结算一次，并在异常/超时时回收 Worker
      const finish = (exitCode: number, output: string, recycle = false) => {
        if (controller.signal.aborted) return;

        clearTimeout(timer);
        worker.off('message', onMessage);
        signal?.removeEventListener('abort', abort);
        this.cancel = undefined;
        controller.abort();
        if (recycle) this.stop(worker);

        resolve({ exitCode, output, durationMs: Math.round(performance.now() - start), innerCalls });
      };

      const fail = (reason: string) => finish(1, reason, true);
      const abort = () => fail('Script cancelled');
      const send = (msg: RunMessage | ReplyMessage) => {
        if (controller.signal.aborted) return;
        worker.postMessage(msg);
      };

      // 监听 Worker 消息：结算完成回包或异步分发宿主工具调用
      const onMessage = async (msg: CallMessage | DoneMessage) => {
        if (msg.runId !== runId || controller.signal.aborted) return;

        if (msg.type === 'done') {
          finish(msg.exitCode, msg.output, msg.exitCode === 124);
          return;
        }
        if (msg.type !== 'call') return;

        const { name, id } = msg;
        innerCalls[name] = (innerCalls[name] ?? 0) + 1;

        try {
          const value = await this.dispatch(msg, controller.signal);
          const payload = JSON.stringify(value ?? null);
          if (payload === undefined) throw new Error('Expected a JSON-compatible tool result');
          send({ type: 'reply', runId, id, ok: true, payload });
        } catch (error) {
          const payload = error instanceof Error ? error.message : String(error);
          send({ type: 'reply', runId, id, ok: false, payload });
        }
      };

      // 挂载超时定时器与取消信号后正式向 Worker 下发脚本
      this.cancel = fail;
      const timer = setTimeout(() => {
        finish(124, `Script timed out after ${timeoutSeconds}s. Sandbox recycled.`, true);
      }, timeoutMs);

      signal?.addEventListener('abort', abort, { once: true });
      worker.on('message', onMessage);
      send({
        type: 'run',
        runId,
        code,
        maxBytes: this.maxOutputBytes,
        maxLines: this.maxOutputLines,
        timeoutMs,
      });
    });
  }

  /** 校验 Worker 发来的工具参数并分发到对应宿主内置原语或外部领域工具执行。 */
  private async dispatch({ name, args }: CallMessage, signal: AbortSignal) {
    switch (name) {
      case 'read':
        return execRead(this.cwd, readSchema.parse(args));
      case 'write':
        return execWrite(this.cwd, writeSchema.parse(args));
      case 'edit':
        return execEdit(this.cwd, editSchema.parse(args));
      case 'bash':
        return execBash(this.cwd, bashSchema.parse(args), { signal, cleanEnv: true });
      case 'list_tools': {
        // 按命名空间精确筛选并按关键词模糊检索，仅向沙箱暴露工具元数据
        const { query, namespace } = listSchema.parse(args);
        return [...this.catalog.values()]
          .filter((t) => !namespace || t.namespace?.toLowerCase() === namespace.toLowerCase())
          .filter(
            (t) =>
              !query ||
              [t.namespace, t.name, t.description].join(' ').toLowerCase().includes(query.toLowerCase())
          )
          .map(({ name, namespace, description, inputSchema }) => ({
            name,
            namespace,
            description,
            inputSchema,
          }));
      }
      case 'call_tool': {
        const { name: target, args: input } = callSchema.parse(args);
        const tool = this.catalog.get(target);
        if (!tool) throw new Error('Unknown tool: ' + target);
        return tool.execute(input);
      }
      default:
        throw new Error('Unknown helper: ' + name);
    }
  }

  /** 懒启动运行 QuickJS WASM 的 Worker 线程，仅透传最小环境变量并监听异常退出。 */
  private start(): Worker {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      env: { LANG: process.env.LANG ?? '', TZ: process.env.TZ ?? '' },
    });

    // 监听 Worker 崩溃或意外退出，立即结算在途脚本并回收句柄
    const lost = (reason: string) => {
      if (this.worker !== worker) return;
      this.cancel?.(reason);
      this.stop(worker);
    };

    worker.on('error', (err) =>
      lost(`Sandbox error: ${err instanceof Error ? err.message : String(err)}`)
    );
    worker.on('exit', (code) => lost(`Sandbox exited (code=${code})`));

    this.worker = worker;
    return worker;
  }

  /** 终止指定 Worker 线程并清空引用，确保下次调用自动重建干净线程。 */
  private stop(worker: Worker) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    void worker.terminate();
  }
}

// 宿主侧工具入参校验 Schema：拦截沙箱传入的非法类型、空路径或越界参数
const fileSchema = z.object({ path: z.string().min(1) });
const readSchema = fileSchema.extend({ offset: z.number().optional(), limit: z.number().optional() });
const writeSchema = fileSchema.extend({ content: z.string() });
const editSchema = fileSchema.extend({
  edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() })).min(1),
});
const bashSchema = z.object({ command: z.string().min(1), timeout: z.number().positive().optional() });
const listSchema = z.object({ query: z.string().optional(), namespace: z.string().optional() });
const callSchema = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) });
