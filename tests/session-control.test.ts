import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentSession } from '../src/session/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { localModel } from '../src/models/index.ts';
import { createChecklistFeature, type ChecklistChangeEvent } from '../src/features/checklist/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** 将数组形式的模型流分片包装为 ReadableStream，供 mock localModel.doStream 使用。 */
function makeModelStream(parts: StreamPart[]): DoStreamResult {
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

/** 提取发给模型的非 system 消息纯文本，便于断言上下文可见内容。 */
function extractPromptText(request: Parameters<typeof localModel.doStream>[0]): string {
  return request.prompt
    .slice(1)
    .map((msg) =>
      Array.isArray(msg.content)
        ? msg.content.map((p) => ('text' in p ? p.text : JSON.stringify(p))).join('')
        : String(msg.content)
    )
    .join('\n');
}

test('mid-step error rolls back inFlightStep atomically, preserves earlier turns, closes checklist, and keeps next turn healthy', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-rollback-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const checklistEvents: ChecklistChangeEvent[] = [];
  const checklist = createChecklistFeature({
    onChange: (event) => checklistEvents.push(event),
  });

  const step0Code = `
    await tools.call('checklist__update', {
      items: [
        { title: 'Step 0 work', status: 'in_progress' },
        { title: 'Step 1 work', status: 'pending' },
      ],
    });
    return 'step0-ok';
  `;

  let call = 0;
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = call++;
    if (idx === 0) {
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ reason: 'explore', code: step0Code }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

    // Step 1 模拟网络/上游 502 故障（在 context.prepare(1) 已经将 inFlightStep 置为 1 之后抛出）
    if (idx === 1) {
      throw new Error('upstream 502 bad gateway');
    }

    // 重试轮（Step 2）：必须能完整看到之前的 step0-ok 且立即看到刚发的 retry prompt（证明 inFlightStep 未卡死）
    const text = extractPromptText(request);
    assert.match(text, /step0-ok/);
    assert.match(text, /retry after error/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't2' },
      { type: 'text-delta', id: 't2', delta: 'recovered cleanly' },
      { type: 'text-end', id: 't2' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 60, noCache: 20, cacheRead: 40, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
      },
    ]);
  });

  const bus = new InMemoryEventBus();
  const session = await createAgentSession({
    cwd,
    eventBus: bus,
    compaction: { enabled: false },
    features: [checklist],
  });
  t.after(() => session.close());

  await assert.rejects(session.send({ prompt: 'start risky task' }), /upstream 502 bad gateway/);

  // 故障后会话干净回到 idle，Step 0 已保存，崩掉的 Step 1 未写入残缺 turn，Checklist 自动标失败并停表
  assert.equal(session.state, 'idle');
  assert.deepEqual(
    session.context.getSnippets().map((s) => s.id),
    ['instruction:base', 'checklist:guide', 'message:1', 'turn:0']
  );
  const lastChecklist = checklistEvents.at(-1);
  assert.equal(lastChecklist?.closed, true);
  assert.equal(lastChecklist?.items[0]?.status, 'failed');
  assert.equal(lastChecklist?.items[1]?.status, 'skipped');

  // 紧接着续聊必须能正常看到新消息并收敛
  const retryRun = await session.send({ prompt: 'retry after error' });
  assert.equal(retryRun.finalText, 'recovered cleanly');
  assert.equal(session.state, 'idle');
});

test('session.abort() kills in-flight run_js bash sandbox immediately and keeps session usable for next turn', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-abort-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let call = 0;
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = call++;
    if (idx === 0) {
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolName: 'run_js',
          toolCallId: 'c-sleep',
          input: JSON.stringify({ reason: 'explore', code: 'return await tools.bash({ command: "sleep 5", timeout: 10 })' }),
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

    assert.match(extractPromptText(request), /continue after abort/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't-next' },
      { type: 'text-delta', id: 't-next', delta: 'alive and well' },
      { type: 'text-end', id: 't-next' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
      },
    ]);
  });

  const session = await createAgentSession({
    cwd,
    compaction: { enabled: false },
  });
  t.after(() => session.close());

  const startMs = performance.now();
  const pendingRun = session.send({ prompt: 'run slow shell' });

  // 等到会话进入 running 并启动沙箱命令后触发急停
  await delay(80);
  assert.equal(session.state, 'running');
  session.abort?.('Esc pressed');

  const abortedRun = await pendingRun;
  const elapsedMs = performance.now() - startMs;
  assert.equal(abortedRun.finalFinishReason, 'aborted');
  assert.ok(elapsedMs < 2000, `expected quick abort (<2000ms), took ${elapsedMs}ms`);
  assert.equal(session.state, 'idle');

  // 被中断的半截 turn:0 未写入上下文，下一轮可无缝续聊
  assert.equal(
    session.context.getSnippets().some((s) => s.id === 'turn:0'),
    false
  );
  const nextRun = await session.send({ prompt: 'continue after abort' });
  assert.equal(nextRun.finalText, 'alive and well');
});

test('followUp mode delays message emission until active run finishes without leaking into in-flight steps', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-followup-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let call = 0;
  let notifyStep0Started!: () => void;
  const step0Started = new Promise<void>((resolve) => {
    notifyStep0Started = resolve;
  });

  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = call++;
    const text = extractPromptText(request);

    if (idx === 0) {
      notifyStep0Started();
      await delay(50);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ reason: 'build', code: 'return 1' }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 4, text: 0, reasoning: 4 },
          },
        },
      ]);
    }

    if (idx === 1) {
      // Run #1 的第 2 步绝不能提前看到排队的 followUp 消息
      assert.doesNotMatch(text, /queued follow up/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'run1 done' },
        { type: 'text-end', id: 't1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 30, noCache: 10, cacheRead: 20, cacheWrite: 0 },
            outputTokens: { total: 3, text: 3, reasoning: 0 },
          },
        },
      ]);
    }

    // Run #2 启动后才看到 followUp 消息
    assert.match(text, /queued follow up/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't2' },
      { type: 'text-delta', id: 't2', delta: 'run2 done' },
      { type: 'text-end', id: 't2' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 40, noCache: 10, cacheRead: 30, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
      },
    ]);
  });

  const session = await createAgentSession({ cwd, compaction: { enabled: false } });
  t.after(() => session.close());

  const run1Promise = session.send({ prompt: 'first task' });
  await step0Started;
  const run2Promise = session.send({ prompt: 'queued follow up' }, { mode: 'followUp' });

  const [run1, run2] = await Promise.all([run1Promise, run2Promise]);
  assert.equal(run1.finalText, 'run1 done');
  assert.equal(run2.finalText, 'run2 done');
  assert.equal(session.state, 'idle');
});

test('steer mode injects mid-run message into next step (even on final step) without spawning duplicate run', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-steer-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let call = 0;
  let notifyStep0InFlight!: () => void;
  const step0InFlight = new Promise<void>((resolve) => {
    notifyStep0InFlight = resolve;
  });

  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = call++;
    if (idx === 0) {
      notifyStep0InFlight();
      await delay(50);
      // 模拟原本无工具调用准备直接收敛的最后一步；期间收到了 steer 插话，应自动续跑 Step 1
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'initial draft' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 3, text: 3, reasoning: 0 },
          },
        },
      ]);
    }

    assert.match(extractPromptText(request), /switch to option B/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'switched to option B' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 35, noCache: 15, cacheRead: 20, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
      },
    ]);
  });

  const bus = new InMemoryEventBus();
  const session = await createAgentSession({
    cwd,
    eventBus: bus,
    compaction: { enabled: false },
  });
  t.after(() => session.close());

  const run1Promise = session.send({ prompt: 'do option A' });
  await step0InFlight;
  const steerPromise = session.send({ prompt: 'switch to option B' }, { mode: 'steer' });

  const [r1, rSteer] = await Promise.all([run1Promise, steerPromise]);
  assert.equal(r1.finalText, 'switched to option B');
  assert.equal(rSteer.finalText, 'switched to option B');
  assert.equal(r1.stepCount, 2);

  // 严格只完成 1 次大循环，绝不多跑冗余 Run #2
  const completedRuns = bus.getHistory().filter((e) => e.type === 'run.completed');
  assert.equal(completedRuns.length, 1);
  assert.equal(session.state, 'idle');
});

test('interrupt mode aborts active run immediately and runs the overriding message next', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-interrupt-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let call = 0;
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });

  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = call++;
    if (idx === 0) {
      notifyStarted();
      // 模拟被 abortSignal 秒断的长挂起流式请求
      await new Promise<void>((_, reject) => {
        const onAbort = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (request.abortSignal?.aborted) onAbort();
        else request.abortSignal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    assert.match(extractPromptText(request), /urgent override/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'handled override' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 25, noCache: 25, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
      },
    ]);
  });

  const session = await createAgentSession({ cwd, compaction: { enabled: false } });
  t.after(() => session.close());

  const firstPromise = session.send({ prompt: 'long slow task' });
  await started;
  const overridePromise = session.send({ prompt: 'urgent override' }, { mode: 'interrupt' });

  const [first, override] = await Promise.all([firstPromise, overridePromise]);
  assert.equal(first.finalFinishReason, 'aborted');
  assert.equal(override.finalFinishReason, 'stop');
  assert.equal(override.finalText, 'handled override');
  assert.equal(session.state, 'idle');
});
