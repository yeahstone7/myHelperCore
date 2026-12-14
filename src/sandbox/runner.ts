import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  execBash,
  execEdit,
  execRead,
  execWrite,
  type DomainToolSpec,
} from '../tools.ts';
import type { CallMessage, DoneMessage, ReplyMessage, RunMessage } from './protocol.ts';

export interface ScriptResult {
  exitCode: number;
  output: string;
  durationMs: number;
  innerCalls: Record<string, number>;
}

const file = z.object({ path: z.string().min(1) });
const read = file.extend({ offset: z.number().optional(), limit: z.number().optional() });
const write = file.extend({ content: z.string() });
const edit = file.extend({
  edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() })).min(1),
});
const bash = z.object({ command: z.string().min(1), timeout: z.number().positive().optional() });
const list = z.object({ query: z.string().optional(), namespace: z.string().optional() });
const call = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) });

/**
 * One lazy Worker thread per agent session running QuickJS (WASM).
 * Top-level scripts execute FIFO; tool calls inside a script may run concurrently via Promise.all.
 * Each script runs inside a fresh QuickJS Runtime + Context (64 MiB memory limit, zero state leakage).
 */
export class QuickJsRunner {
  private worker?: Worker;
  private readonly cwd: string;
  private readonly catalog: Map<string, DomainToolSpec>;
  private sequence = 0;
  private tail = Promise.resolve();
  private cancel?: (reason: string) => void;
  private closed = false;

  constructor(cwd: string, extraTools: DomainToolSpec[] = []) {
    this.cwd = cwd;
    this.catalog = new Map(extraTools.map((t) => [t.name, t]));
  }

  get threadId(): number | undefined {
    return this.worker?.threadId;
  }

  private async dispatch({ name, args }: CallMessage, signal: AbortSignal) {
    switch (name) {
      case 'read':
        return execRead(this.cwd, read.parse(args));
      case 'write':
        return execWrite(this.cwd, write.parse(args));
      case 'edit':
        return execEdit(this.cwd, edit.parse(args));
      case 'bash':
        return execBash(this.cwd, bash.parse(args), { signal, cleanEnv: true });
      case 'list_tools': {
        const { query, namespace } = list.parse(args);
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
        const { name: target, args: input } = call.parse(args);
        const tool = this.catalog.get(target);
        if (!tool) throw new Error('Unknown tool: ' + target);
        return tool.execute(input);
      }
      default:
        throw new Error('Unknown helper: ' + name);
    }
  }

  private start(): Worker {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      env: { LANG: process.env.LANG ?? '', TZ: process.env.TZ ?? '' },
    });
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

  private stop(worker: Worker) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    void worker.terminate();
  }

  run(code: string, timeoutSeconds = 60, signal?: AbortSignal): Promise<ScriptResult> {
    const result = this.tail.then(() => this.execute(code, timeoutSeconds, signal));
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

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
        maxBytes: DEFAULT_MAX_BYTES,
        maxLines: DEFAULT_MAX_LINES,
        timeoutMs,
      });
    });
  }

  async close() {
    this.closed = true;
    this.cancel?.('Runner closed');
    const w = this.worker;
    this.worker = undefined;
    if (w) await w.terminate();
    await this.tail;
  }
}
