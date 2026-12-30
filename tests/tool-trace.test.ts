import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConsoleStreamConsumer } from '../src/core/consumer/console.ts';
import { FrozenPrefixContext } from '../src/core/context/frozen-prefix-context.ts';
import { SnippetContext } from '../src/core/context/snippet-context.ts';
import type {
  AgentContext,
  CompactionProducer,
  CompactionResult,
  CompactOptions,
  EventBus,
  StreamConsumer,
  ToolTraceSnapshot,
} from '../src/core/contract/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { createJsonlLoggerFeature, createSessionResumeFeature } from '../src/features/logger/index.ts';
import { localModel } from '../src/models/index.ts';
import { createAgentSession } from '../src/session/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** 将数组形式的模型流分片包装为 ReadableStream。 */
function makeStream(parts: StreamPart[]): DoStreamResult {
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

/** 构造单轮 `run_js` 工具调用流响应。 */
function makeRunJsTurn(
  callId: string,
  reason: 'explore' | 'fix' | 'build',
  code: string,
  inputTokens = 30
): DoStreamResult {
  return makeStream([
    { type: 'stream-start', warnings: [] },
    {
      type: 'tool-call',
      toolName: 'run_js',
      toolCallId: callId,
      input: JSON.stringify({ reason, code }),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: {
        inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 4, text: 0, reasoning: 4 },
      },
    },
  ]);
}

/** 构造单轮纯文本收敛流响应。 */
function makeTextTurn(text: string, inputTokens = 40): DoStreamResult {
  return makeStream([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 3, text: 3, reasoning: 0 },
      },
    },
  ]);
}

test('SnippetContext and FrozenPrefixContext maintain standalone toolTrace with rollback and pre-compaction archiving', async () => {
  const bus = new InMemoryEventBus();
  const logical = new SnippetContext({ instructions: 'sys', tools: {} });
  const context = new FrozenPrefixContext(logical);
  const detach = context.attach(bus);

  // Step 0：记录失败的 explore 工具调用并封箱
  await context.prepare(0);
  await bus.emit({
    type: 'tool.completed',
    source: 'consumer',
    step: 0,
    timestamp: 100,
    payload: {
      record: {
        resultPart: {
          type: 'tool-result',
          toolCallId: 'c0',
          toolName: 'run_js',
          output: { type: 'text', value: 'Exit code: 1\n\nboom' },
        },
        toolName: 'run_js',
        durationMs: 12,
        ok: false,
        error: 'JavaScript exited with code 1',
        reason: 'explore',
      },
    },
  });
  // 步内未封箱前即可通过 toolTrace 实时观测
  assert.equal(context.toolTrace.current.length, 1);
  assert.equal(context.toolTrace.current[0]?.ok, false);
  assert.equal(context.toolTrace.current[0]?.error, 'JavaScript exited with code 1');

  await bus.emit({
    type: 'model.step.completed',
    source: 'producer',
    step: 0,
    timestamp: 101,
    payload: {
      responseMessages: [{ role: 'assistant', content: 'step0' }],
      finishReason: 'tool-calls',
      text: '',
      usage: { inputTokens: 10, outputTokens: 2 },
      toolCallNames: ['run_js'],
    },
  });

  // Step 1：模拟步内中断回滚，未封箱的 toolTrace 必须原子丢弃
  await context.prepare(1);
  await bus.emit({
    type: 'tool.completed',
    source: 'consumer',
    step: 1,
    timestamp: 110,
    payload: {
      record: {
        resultPart: {
          type: 'tool-result',
          toolCallId: 'c-aborted',
          toolName: 'run_js',
          output: { type: 'text', value: 'cancelled' },
        },
        toolName: 'run_js',
        durationMs: 5,
        ok: false,
        error: 'Script cancelled',
        reason: 'fix',
      },
    },
  });
  assert.equal(context.toolTrace.current.length, 2);
  await bus.emit({
    type: 'run.completed',
    source: 'producer',
    timestamp: 111,
    payload: { runIndex: 0, finishReason: 'aborted', totalTokens: 12, stepCount: 1 },
  });
  assert.equal(context.toolTrace.current.length, 1);
  assert.equal(context.toolTrace.current[0]?.toolCallId, 'c0');

  // 压缩折叠 turn:0 前自动将 Step 0 的 toolTrace 归档，current 清空但 archives 与 all 完整保留
  await bus.emit({
    type: 'context.compacted',
    source: 'producer',
    step: 0,
    timestamp: 120,
    payload: {
      summaryId: 'context:summary',
      summary: 'checkpoint',
      reason: 'threshold',
      strategy: 'fork',
      removedSnippetIds: ['turn:0'],
      beforeInputTokens: 900,
    },
  });

  const snap = context.getToolTrace();
  assert.equal(snap.current.length, 0);
  assert.equal(snap.archives.length, 1);
  assert.equal(snap.archives[0]?.reason, 'threshold');
  assert.equal(snap.archives[0]?.strategy, 'fork');
  assert.deepEqual(snap.archives[0]?.removedSnippetIds, ['turn:0']);
  assert.equal(snap.archives[0]?.entries.length, 1);
  assert.equal(snap.archives[0]?.entries[0]?.reason, 'explore');
  assert.equal(snap.archives[0]?.entries[0]?.error, 'JavaScript exited with code 1');
  assert.equal(snap.all.length, 1);

  // 快照只读隔离：外部篡改返回值不影响内部状态
  (snap.all as unknown as Array<unknown>).push({ fake: true });
  assert.equal(context.toolTrace.all.length, 1);
  detach();
});

test('toolTrace captures reason and tool errors for consumers, preserves pre-compaction archives, and survives JSONL resume', async (t) => {
  const prevHome = process.env.MYHELPER_HOME;
  const home = await mkdtemp(join(tmpdir(), 'myhelper-trace-home-'));
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-trace-cwd-'));
  process.env.MYHELPER_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MYHELPER_HOME;
    else process.env.MYHELPER_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  // Step 0: explore 失败（抛错） -> Step 1: fix 成功且触发自动压缩 -> Step 2: build 成功 -> Step 3: 收敛
  let callIndex = 0;
  t.mock.method(localModel, 'doStream', async () => {
    const idx = callIndex++;
    if (idx === 0) return makeRunJsTurn('c0', 'explore', 'throw new Error("missing env")', 100);
    if (idx === 1) return makeRunJsTurn('c1', 'fix', 'return "fixed"', 900);
    if (idx === 2) return makeRunJsTurn('c2', 'build', 'return "done-build"', 120);
    return makeTextTurn('all good', 150);
  });

  // 注入自定义 CompactionProducer：验证压缩执行前就能从 context.toolTrace 读到完整未压缩轨迹
  let preCompactTraceSeen: ToolTraceSnapshot | undefined;
  const compactor: CompactionProducer = {
    async compact(
      context: AgentContext,
      eventBus: EventBus,
      options: CompactOptions = {}
    ): Promise<CompactionResult> {
      preCompactTraceSeen = context.getToolTrace();
      const removedSnippetIds = context
        .getSnippets()
        .filter((s) => s.slot === 'timeline' && (s.kind === 'message' || s.kind === 'turn'))
        .map((s) => s.id);
      await eventBus.emit({
        type: 'context.compacted',
        source: 'producer',
        ...(options.step !== undefined ? { step: options.step } : {}),
        timestamp: Date.now(),
        payload: {
          summaryId: 'context:summary',
          summary: 'Compacted after fix',
          reason: options.reason ?? 'threshold',
          strategy: 'fork',
          removedSnippetIds,
          beforeInputTokens: options.beforeInputTokens ?? 0,
        },
      });
      return {
        compacted: true,
        strategy: 'fork',
        summaryId: 'context:summary',
        summary: 'Compacted after fix',
        removedCount: removedSnippetIds.length,
        beforeInputTokens: options.beforeInputTokens ?? 0,
      };
    },
  };

  // 同时验证 ConsoleStreamConsumer 与自定义 StreamConsumer 均可实时消费 toolTrace
  const consoleConsumer = new ConsoleStreamConsumer({
    stdout: { write() {} },
    stderr: { write() {} },
  });
  const receivedTraces: ToolTraceSnapshot[] = [];
  const spyConsumer: StreamConsumer = {
    consume(chunk) {
      consoleConsumer.consume(chunk);
    },
    consumeToolTrace(trace) {
      consoleConsumer.consumeToolTrace(trace);
      receivedTraces.push(trace);
    },
    flush() {
      consoleConsumer.flush();
    },
  };

  const logger = createJsonlLoggerFeature({ cwd });
  const session = await createAgentSession({
    cwd,
    compactor,
    compaction: { enabled: true, contextWindow: 1000, reserveTokens: 200 },
    streamConsumer: spyConsumer,
    features: [logger],
  });

  const run = await session.send({ prompt: 'fix then build' });
  assert.equal(run.finalText, 'all good');

  // 1. 验证压缩器在压缩执行前读到的 pre-compaction toolTrace 含 explore(失败) + fix(成功)
  assert.ok(preCompactTraceSeen);
  assert.equal(preCompactTraceSeen.archives.length, 0);
  assert.deepEqual(
    preCompactTraceSeen.current.map((e) => ({ reason: e.reason, ok: e.ok })),
    [
      { reason: 'explore', ok: false },
      { reason: 'fix', ok: true },
    ]
  );
  assert.match(preCompactTraceSeen.current[0]?.error ?? '', /exited with code 1/);

  // 2. 验证消费者先后收到了压缩前（current=2, archives=0）与压缩后（current=0, archives=1）以及新窗口 build 的快照
  assert.ok(receivedTraces.some((s) => s.archives.length === 0 && s.current.length === 2));
  assert.ok(receivedTraces.some((s) => s.archives.length === 1 && s.current.length === 0));
  const finalTrace = consoleConsumer.toolTrace;
  assert.ok(finalTrace);
  assert.equal(finalTrace.archives.length, 1);
  assert.equal(finalTrace.archives[0]?.entries.length, 2);
  assert.equal(finalTrace.current.length, 1);
  assert.equal(finalTrace.current[0]?.reason, 'build');
  assert.equal(finalTrace.current[0]?.ok, true);
  assert.deepEqual(
    finalTrace.all.map((e) => ({ step: e.step, reason: e.reason, ok: e.ok })),
    [
      { step: 0, reason: 'explore', ok: false },
      { step: 1, reason: 'fix', ok: true },
      { step: 2, reason: 'build', ok: true },
    ]
  );

  await session.close();

  // 3. 验证从磁盘 JSONL 恢复会话后，context.toolTrace 的 archives 与 current 无损重建
  const resumedFeature = await createSessionResumeFeature({ target: logger.filePath, cwd });
  const resumed = await createAgentSession({
    cwd,
    compaction: { enabled: false },
    features: [resumedFeature],
  });

  try {
    const restoredTrace = resumed.context.toolTrace;
    assert.equal(restoredTrace.archives.length, 1);
    assert.deepEqual(
      restoredTrace.archives[0]?.entries.map((e) => ({ step: e.step, reason: e.reason, ok: e.ok })),
      [
        { step: 0, reason: 'explore', ok: false },
        { step: 1, reason: 'fix', ok: true },
      ]
    );
    assert.match(restoredTrace.archives[0]?.entries[0]?.error ?? '', /exited with code 1/);
    assert.deepEqual(
      restoredTrace.current.map((e) => ({ step: e.step, reason: e.reason, ok: e.ok })),
      [{ step: 2, reason: 'build', ok: true }]
    );
    assert.equal(restoredTrace.all.length, 3);
  } finally {
    await resumed.close();
  }
});
