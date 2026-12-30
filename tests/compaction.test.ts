import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SnippetContext } from '../src/core/context/snippet-context.ts';
import type { AgentEvent } from '../src/core/contract/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { localModel } from '../src/models/index.ts';
import { createJsonlLoggerFeature, toCoreHydrationEvents } from '../src/features/logger/index.ts';
import { createSkillFeature } from '../src/features/skill/index.ts';
import { createAgentSession } from '../src/session/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type DoGenerateResult = Awaited<ReturnType<typeof localModel.doGenerate>>;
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

/** 构造标准单次文本生成返回值，供 mock localModel.doGenerate（上下文压缩调用）使用。 */
function makeGenerateResult(
  text: string,
  inputTotal = 900,
  cacheRead = 850,
  outputTotal = 80
): DoGenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: inputTotal, noCache: inputTotal - cacheRead, cacheRead, cacheWrite: 0 },
      outputTokens: { total: outputTotal, text: outputTotal, reasoning: 0 },
    },
    warnings: [],
  };
}

test('auto threshold compaction runs Cache-Safe Fork inside step barrier, preserves active skills, and replays from JSONL', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-compact-auto-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const activateCode = 'return await tools.call("skill__activate", { name: "audit" })';
  let streamCall = 0;
  let step0System = '';
  let step0ToolsJson = '';
  let forkCallCount = 0;

  // Step 0：激活 audit skill 且返回 850 inputTokens（达到 1000 - 200 = 800 自动压缩阈值）
  // Step 1：验证系统指令保持不变、旧历史已折叠为 <summary> 且活跃 <skill name="audit"> 完整保留
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamCall++;
    const sysText = String(request.prompt[0]?.content ?? '');

    if (idx === 0) {
      step0System = sysText;
      step0ToolsJson = JSON.stringify(request.tools);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ reason: 'explore', code: activateCode }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 850, noCache: 850, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 10, text: 0, reasoning: 10 },
          },
        },
      ]);
    }

    assert.equal(sysText, step0System, 'system prompt prefix must stay byte-identical after rebaseline');
    const step1Text = request.prompt
      .slice(1)
      .map((msg) => (Array.isArray(msg.content) ? msg.content.map((p) => ('text' in p ? p.text : '')).join('') : String(msg.content)))
      .join('\n');
    assert.match(step1Text, /<summary reason="threshold" strategy="fork">/);
    assert.match(step1Text, /CHECKPOINT_SUMMARY_STEP_0/);
    assert.match(step1Text, /AUDIT_RULE_BODY/);
    assert.doesNotMatch(step1Text, /start long audit task/);

    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'continued after compaction' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 6, text: 6, reasoning: 0 },
        },
      },
    ]);
  });

  // 校验 Cache-Safe Fork 请求字节级复用热前缀（相同 system、相同 tools、toolChoice=none、队尾追加 <compact_request>）
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    forkCallCount++;
    assert.equal(String(request.prompt[0]?.content ?? ''), step0System);
    assert.equal(JSON.stringify(request.tools), step0ToolsJson);
    assert.deepEqual(request.toolChoice, { type: 'none' });

    const forkPromptJson = JSON.stringify(request.prompt);
    assert.match(forkPromptJson, /start long audit task/);
    assert.match(forkPromptJson, /AUDIT_RULE_BODY/);
    assert.match(JSON.stringify(request.prompt.at(-1)), /<compact_request>/);

    return makeGenerateResult('CHECKPOINT_SUMMARY_STEP_0', 890, 850, 40);
  });

  const bus = new InMemoryEventBus();
  const logger = createJsonlLoggerFeature({ logDir: join(cwd, 'logs') });
  const session = await createAgentSession({
    cwd,
    maxSteps: 4,
    eventBus: bus,
    compaction: { enabled: true, contextWindow: 1000, reserveTokens: 200 },
    features: [
      logger,
      createSkillFeature([
        { name: 'audit', description: 'Audit rules', content: 'AUDIT_RULE_BODY' },
      ]),
    ],
  });
  t.after(() => session.close());

  const run = await session.send({ prompt: 'start long audit task' });
  await session.close();

  assert.equal(forkCallCount, 1);
  assert.equal(run.finalText, 'continued after compaction');
  assert.deepEqual(
    session.context.getSnippets().map((s) => s.id),
    ['instruction:base', 'skill:catalog', 'context:summary', 'skill:audit', 'turn:1']
  );

  // 验证 JSONL 完整记录了 context.compacted 且从磁盘回放至全新 SnippetContext 可精确还原状态
  const rawLog = await readFile(logger.filePath, 'utf8');
  const loggedEvents = rawLog
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as AgentEvent);
  const compactEvent = loggedEvents.find((e) => e.type === 'context.compacted');
  assert.ok(compactEvent?.type === 'context.compacted');
  assert.equal(compactEvent.payload.strategy, 'fork');
  assert.equal(compactEvent.payload.reason, 'threshold');
  assert.deepEqual(compactEvent.payload.removedSnippetIds, ['message:1', 'turn:0']);

  const replayBus = new InMemoryEventBus();
  const replayed = new SnippetContext({ instructions: 'placeholder', tools: {} });
  const detachReplay = replayed.attach(replayBus);
  for (const evt of toCoreHydrationEvents(loggedEvents)) {
    await replayBus.emit(evt);
  }
  detachReplay();

  assert.deepEqual(
    replayed.getSnippets().map((s) => s.id),
    session.context.getSnippets().map((s) => s.id)
  );
  const replayedBase = replayed.getSnippets().find((s) => s.id === 'instruction:base');
  assert.ok(replayedBase?.kind === 'instruction');
  assert.match(replayedBase.content, /run_js/);
});

test('manual session.compact(focus) skips empty sessions, injects focus into Fork prompt, and rebaselines next turn', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-compact-manual-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let streamCalls = 0;
  let generateCalls = 0;
  let capturedFocusPrompt = '';

  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamCalls++;
    if (idx === 1) {
      const promptJson = JSON.stringify(request.prompt);
      assert.match(promptJson, /MANUAL_FOCUS_SUMMARY/);
      assert.match(promptJson, /next question after compact/);
      assert.doesNotMatch(promptJson, /first turn prompt/);
    }
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: `t${idx}` },
      { type: 'text-delta', id: `t${idx}`, delta: `reply-${idx}` },
      { type: 'text-end', id: `t${idx}` },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
      },
    ]);
  });

  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    generateCalls++;
    capturedFocusPrompt = JSON.stringify(request.prompt.at(-1));
    return makeGenerateResult('MANUAL_FOCUS_SUMMARY', 60, 50, 20);
  });

  const session = await createAgentSession({
    cwd,
    compaction: { enabled: false },
  });
  t.after(() => session.close());

  // 空会话手动压缩直接跳过，不浪费模型请求
  const emptyRes = await session.compact?.();
  assert.equal(emptyRes?.compacted, false);
  assert.equal(emptyRes?.skippedReason, 'nothing_to_compact');
  assert.equal(generateCalls, 0);

  await session.send({ prompt: 'first turn prompt' });

  // 手动带 focus 压缩：传入 focus 指令、折叠旧轮次并重建冻结基线
  const compactRes = await session.compact?.('keep database schema details');
  assert.equal(compactRes?.compacted, true);
  assert.equal(compactRes?.strategy, 'fork');
  assert.equal(compactRes?.removedCount, 2);
  assert.match(capturedFocusPrompt, /keep database schema details/);

  // 紧接着再压一次（尚无新对话）应幂等跳过
  const noopRes = await session.compact?.();
  assert.equal(noopRes?.compacted, false);
  assert.equal(generateCalls, 1);

  // 压缩后继续新一轮对话，模型看到的是 <summary> + 新消息
  const run2 = await session.send({ prompt: 'next question after compact' });
  assert.equal(run2.finalText, 'reply-1');
  await session.close();
});

test('AiSdkCompactionProducer falls back to standalone summarization when Cache-Safe Fork fails', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-compact-fallback-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  t.mock.method(localModel, 'doStream', async () =>
    makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't0' },
      { type: 'text-delta', id: 't0', delta: 'initial answer' },
      { type: 'text-end', id: 't0' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
      },
    ])
  );

  let genCall = 0;
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    genCall++;
    if (genCall === 1) {
      assert.ok((request.tools?.length ?? 0) > 0, 'first attempt should be Cache-Safe Fork with tools');
      throw new Error('context_length_exceeded');
    }

    assert.equal(request.tools?.length ?? 0, 0, 'fallback attempt should be standalone without tools');
    assert.match(JSON.stringify(request.prompt), /overflow test prompt/);
    return makeGenerateResult('STANDALONE_FALLBACK_SUMMARY', 40, 0, 20);
  });

  const bus = new InMemoryEventBus();
  const session = await createAgentSession({
    cwd,
    eventBus: bus,
    compaction: { enabled: false },
  });
  t.after(() => session.close());

  await session.send({ prompt: 'overflow test prompt' });
  const result = await session.compact?.();
  await session.close();

  assert.equal(genCall, 2);
  assert.equal(result?.compacted, true);
  assert.equal(result?.strategy, 'standalone');
  assert.equal(result?.summary, 'STANDALONE_FALLBACK_SUMMARY');

  const compactEvent = bus.getHistory().find((e) => e.type === 'context.compacted');
  assert.ok(compactEvent?.type === 'context.compacted');
  assert.equal(compactEvent.payload.strategy, 'standalone');
});
