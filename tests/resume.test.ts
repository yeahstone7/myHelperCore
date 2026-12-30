import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAgentSession } from '../src/session/index.ts';
import type { AgentEvent } from '../src/core/contract/index.ts';
import {
  createJsonlLoggerFeature,
  createSessionResumeFeature,
  extractTranscriptReplayEntries,
  forkSessionLogFile,
  listSavedSessions,
  loadSessionEvents,
  resolveSessionLogPath,
} from '../src/features/logger/index.ts';
import { createSkillFeature } from '../src/features/skill/index.ts';
import { localModel, resolveRegisteredModelRef } from '../src/models/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type DoGenerateResult = Awaited<ReturnType<typeof localModel.doGenerate>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** 将数组形式的流分片包装为 ReadableStream，供 mock `doStream` 使用。 */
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

/** 构造单轮纯文本结束响应。 */
function makeTextStopStream(text: string, inTok = 20, outTok = 5): DoStreamResult {
  return makeStream([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'txt' },
    { type: 'text-delta', id: 'txt', delta: text },
    { type: 'text-end', id: 'txt' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: inTok, noCache: inTok, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: outTok, text: outTok, reasoning: 0 },
      },
    },
  ]);
}

/** 构造单轮触发 `run_js` 的工具调用响应。 */
function makeRunJsStream(
  callId: string,
  code: string,
  inTok = 15,
  reason: 'explore' | 'fix' | 'build' = 'build'
): DoStreamResult {
  return makeStream([
    { type: 'stream-start', warnings: [] },
    { type: 'tool-call', toolName: 'run_js', toolCallId: callId, input: JSON.stringify({ reason, code }) },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: {
        inputTokens: { total: inTok, noCache: inTok, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 4, text: 0, reasoning: 4 },
      },
    },
  ]);
}

/** 构造单次压缩摘要生成响应。 */
function makeCompactResult(summary: string): DoGenerateResult {
  return {
    content: [{ type: 'text', text: summary }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 50, noCache: 10, cacheRead: 40, cacheWrite: 0 },
      outputTokens: { total: 12, text: 12, reasoning: 0 },
    },
    warnings: [],
  };
}

test('resuming a saved JSONL session preserves history, advances nextStep without collisions, and replays idempotently', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-basic-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let callIndex = 0;
  let resumedPromptSnapshot = '';
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    callIndex += 1;
    if (callIndex === 1) {
      return makeRunJsStream('c-1', 'return "alpha-value-42"');
    }
    if (callIndex === 2) {
      return makeTextStopStream('First turn answer: alpha-value-42');
    }
    resumedPromptSnapshot = JSON.stringify(request.prompt);
    return makeTextStopStream('Second turn remembered alpha-value-42');
  });

  // 1. 首场会话落盘：2 个模型步（turn:0 工具调用 + turn:1 最终回复）
  const logger1 = createJsonlLoggerFeature({ logDir });
  const session1 = await createAgentSession({ cwd: dir, features: [logger1] });
  const run1 = await session1.send({ prompt: 'Compute alpha value' });
  await session1.close();
  assert.equal(run1.stepCount, 2);

  // 2. 通过 createSessionResumeFeature（纯 AgentFeature）从同一 .jsonl 恢复并续聊一轮
  const resumed1 = await createSessionResumeFeature({ target: logger1.filePath, logDir });
  assert.equal(resumed1.loaded.corruptedLines, 0);
  assert.equal(resumed1.loaded.summary.turns, 1);
  assert.equal(resumed1.loaded.summary.steps, 2);

  const session2 = await createAgentSession({
    cwd: dir,
    features: [resumed1],
  });
  const run2 = await session2.send({ prompt: 'What was the alpha value?' });
  await session2.close();

  assert.equal(run2.finalText, 'Second turn remembered alpha-value-42');
  assert.match(resumedPromptSnapshot, /Compute alpha value/);
  assert.match(resumedPromptSnapshot, /alpha-value-42/);
  assert.match(resumedPromptSnapshot, /First turn answer/);
  assert.deepEqual(
    session2.context.getSnippets().map((s) => s.id),
    ['instruction:base', 'message:1', 'turn:0', 'turn:1', 'message:2', 'turn:2']
  );

  // 3. 再次从同一续写后的 .jsonl 做二次恢复，校验完全幂等且统计连续累加
  const resumed2 = await createSessionResumeFeature({ target: logger1.filePath, logDir });
  assert.equal(resumed2.loaded.summary.turns, 2);
  assert.equal(resumed2.loaded.summary.steps, 3);
  const lastEnded = [...resumed2.loaded.events].reverse().find((e) => e.type === 'session.ended');
  assert.ok(lastEnded && lastEnded.type === 'session.ended');
  assert.equal(lastEnded.payload.runCount, 2);
  assert.equal(lastEnded.payload.stepCount, 3);

  const session3 = await createAgentSession({ cwd: dir, features: [resumed2] });
  try {
    assert.deepEqual(
      session3.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'message:1', 'turn:0', 'turn:1', 'message:2', 'turn:2']
    );
  } finally {
    await session3.close();
  }
});

test('resumed session preserves compacted summary and active skills, and allows deactivating restored skills', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-compact-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let callIndex = 0;
  let resumedPrompt = '';
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    callIndex += 1;
    if (callIndex === 1) {
      return makeRunJsStream('sk-1', 'return await tools.call("skill__activate", { name: "audit" })');
    }
    if (callIndex === 2) {
      return makeTextStopStream('Audit skill activated.');
    }
    if (callIndex === 3) {
      resumedPrompt = JSON.stringify(request.prompt);
      return makeRunJsStream('sk-2', 'return await tools.call("skill__deactivate", { name: "audit" })');
    }
    return makeTextStopStream('Audit skill deactivated after resume.');
  });
  t.mock.method(localModel, 'doGenerate', async () => makeCompactResult('RESUMABLE_SUMMARY_CONTENT'));

  const auditSkills = [{ name: 'audit', description: 'Audit rules', content: 'AUDIT_SECRET_RULE' }];
  const logger1 = createJsonlLoggerFeature({ logDir });
  const s1 = await createAgentSession({
    cwd: dir,
    features: [logger1, createSkillFeature(auditSkills)],
  });
  await s1.send({ prompt: 'Activate audit' });
  const compacted = await s1.compact?.();
  assert.equal(compacted?.compacted, true);
  await s1.close();

  // 恢复后：摘要块与已激活技能块均保留在上下文中，并可正常卸载恢复出的技能
  const resumedFeature = await createSessionResumeFeature({ target: logger1.filePath, logDir });
  const s2 = await createAgentSession({
    cwd: dir,
    features: [resumedFeature, createSkillFeature(auditSkills)],
  });
  try {
    assert.deepEqual(
      s2.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'skill:catalog', 'context:summary', 'skill:audit']
    );

    const run2 = await s2.send({ prompt: 'Unload audit now' });
    assert.equal(run2.finalText, 'Audit skill deactivated after resume.');
    assert.match(resumedPrompt, /RESUMABLE_SUMMARY_CONTENT/);
    assert.match(resumedPrompt, /AUDIT_SECRET_RULE/);
    assert.equal(
      s2.context.getSnippets().some((s) => s.id === 'skill:audit'),
      false
    );
  } finally {
    await s2.close();
  }
});

test('crash recovery skips truncated JSONL lines and drops orphan mid-step tool events safely', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-crash-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let stepCall = 0;
  t.mock.method(localModel, 'doStream', async () => {
    stepCall += 1;
    return makeTextStopStream(stepCall === 1 ? 'healthy first reply' : 'recovered cleanly');
  });

  const logger = createJsonlLoggerFeature({ logDir });
  const s1 = await createAgentSession({ cwd: dir, features: [logger] });
  await s1.send({ prompt: 'initial healthy turn' });
  await s1.close();

  // 模拟进程强杀崩溃：追加一条孤儿 tool.completed（step=5 无对应 model.step.completed）与一行截断残行
  const orphanToolEvent: AgentEvent = {
    type: 'tool.completed',
    source: 'consumer',
    step: 5,
    timestamp: Date.now(),
    payload: {
      record: {
        toolName: 'run_js',
        durationMs: 10,
        ok: true,
        resultPart: {
          type: 'tool-result',
          toolCallId: 'orphan-1',
          toolName: 'run_js',
          output: { type: 'text', value: 'half-step output' },
        },
      },
    },
  };
  await appendFile(
    logger.filePath,
    `${JSON.stringify(orphanToolEvent)}\n{"type":"model.step.compl`,
    'utf8'
  );

  const resumedFeature = await createSessionResumeFeature({ target: logger.filePath, logDir });
  assert.equal(resumedFeature.loaded.corruptedLines, 1);

  const s2 = await createAgentSession({ cwd: dir, features: [resumedFeature] });
  try {
    const run = await s2.send({ prompt: 'continue after crash' });
    assert.equal(run.finalText, 'recovered cleanly');
    assert.deepEqual(
      s2.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'message:1', 'turn:0', 'message:2', 'turn:6']
    );
  } finally {
    await s2.close();
  }
});

test('forkSessionLogFile branches cleanly without mutating original log and inherits saved model unless overridden', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-fork-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origPath = path.join(logDir, '20261222-100000-aaaa1111.jsonl');
  await mkdir(logDir, { recursive: true });
  await writeFile(
    origPath,
    [
      JSON.stringify({
        type: 'session.started',
        source: 'system',
        timestamp: 1_000,
        payload: { model: 'kimi-code-plan-cn/k3.1-pro', cwd: dir, instructions: 'base' },
      }),
      JSON.stringify({
        type: 'user.message',
        source: 'user',
        timestamp: 1_100,
        payload: { messages: [{ role: 'user', content: 'hello from pro' }] },
      }),
      JSON.stringify({
        type: 'session.ended',
        source: 'system',
        timestamp: 1_200,
        payload: { finishReason: 'stop', totalTokens: 0, stepCount: 0, runCount: 0 },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const originalRaw = await readFile(origPath, 'utf8');
  const forkedFeature = await createSessionResumeFeature({
    target: origPath,
    logDir,
    fork: true,
  });
  assert.equal(forkedFeature.forked, true);
  assert.notEqual(forkedFeature.filePath, origPath);
  assert.equal(forkedFeature.savedModel, 'kimi-code-plan-cn/k3.1-pro');

  // 外层未显式传 model 时，通过 resolveRegisteredModelRef(feature.savedModel) 沿用原会话模型
  const sInherited = await createAgentSession({
    cwd: dir,
    model: resolveRegisteredModelRef(forkedFeature.savedModel),
    features: [forkedFeature],
  });
  assert.equal(sInherited.model?.fullId, 'kimi-code-plan-cn/k3.1-pro');
  await sInherited.close();

  // 原日志未被改写，分叉日志独立写入了新事件
  assert.equal(await readFile(origPath, 'utf8'), originalRaw);
  const forkedLoaded = await loadSessionEvents(forkedFeature.filePath);
  assert.ok(forkedLoaded.events.length > forkedFeature.loaded.events.length - 1);

  // 显式指定 model 时覆盖历史模型（并验证 forkSessionLogFile 独立工具函数）
  const manualForkPath = await forkSessionLogFile(forkedFeature.loaded.events, { logDir });
  const sOverride = await createAgentSession({
    cwd: dir,
    model: 'kimi-code-plan-cn/k3.2-flash',
    features: [
      createJsonlLoggerFeature({
        filePath: manualForkPath,
        initialEvents: forkedFeature.loaded.events,
      }),
    ],
  });
  assert.equal(sOverride.model?.fullId, 'kimi-code-plan-cn/k3.2-flash');
  await sOverride.close();
});

test('listSavedSessions, resolveSessionLogPath, and extractTranscriptReplayEntries handle scoping, short IDs, and previews', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-store-'));
  const logDir = path.join(dir, 'logs');
  const cwdA = path.join(dir, 'proj-a');
  const cwdB = path.join(dir, 'proj-b');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeFakeLog = async (name: string, cwd: string, ts: number, prompt: string) => {
    const file = path.join(logDir, name);
    const events: AgentEvent[] = [
      {
        type: 'session.started',
        source: 'system',
        timestamp: ts,
        payload: { model: 'kimi-code-plan-cn/k3.2-flash', cwd, instructions: 'base' },
      },
      {
        type: 'user.message',
        source: 'user',
        timestamp: ts + 10,
        payload: { messages: [{ role: 'user', content: prompt }] },
      },
      {
        type: 'model.step.completed',
        source: 'producer',
        step: 0,
        timestamp: ts + 20,
        payload: {
          responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'done reply' }] }],
          finishReason: 'stop',
          text: 'done reply',
          usage: {
            inputTokens: 10,
            inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
            outputTokens: 5,
            outputTokenDetails: { textTokens: 5, reasoningTokens: 0 },
            totalTokens: 15,
          },
          toolCallNames: [],
        },
      },
    ];
    await writeFile(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return file;
  };

  await mkdir(logDir, { recursive: true });
  const fileA = await writeFakeLog('20261222-100000-aaaa1111.jsonl', cwdA, 10_000, 'Task in A');
  const fileB = await writeFakeLog('20261222-110000-bbbb2222.jsonl', cwdB, 20_000, 'Task in B');

  const all = await listSavedSessions({ logDir });
  assert.deepEqual(
    all.map((s) => s.id),
    ['20261222-110000-bbbb2222', '20261222-100000-aaaa1111']
  );

  const onlyA = await listSavedSessions({ logDir, cwd: cwdA });
  assert.equal(onlyA.length, 1);
  assert.equal(onlyA[0]!.firstUserMessage, 'Task in A');

  // 'last' 优先命中同 cwd 最新会话，也支持短 ID 匹配
  assert.equal(await resolveSessionLogPath('last', { logDir, cwd: cwdA }), fileA);
  assert.equal(await resolveSessionLogPath('last', { logDir }), fileB);
  assert.equal(await resolveSessionLogPath('aaaa1111', { logDir }), fileA);
  assert.equal(await resolveSessionLogPath(fileB, { logDir }), fileB);

  const loadedA = await loadSessionEvents(fileA);
  const replayEntries = extractTranscriptReplayEntries(loadedA.events);
  assert.deepEqual(
    replayEntries.map((e) => ({ kind: e.kind, text: e.text })),
    [
      { kind: 'user', text: 'Task in A' },
      { kind: 'assistant', text: 'done reply' },
    ]
  );
});

test('in-place resume after a mid-line crash without trailing newline inserts newline so new events are never glued to corrupt line', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-nonl-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let call = 0;
  t.mock.method(localModel, 'doStream', async () => {
    call += 1;
    return makeTextStopStream(call === 1 ? 'turn 1 ok' : 'turn 2 ok');
  });

  const logger1 = createJsonlLoggerFeature({ logDir });
  const s1 = await createAgentSession({ cwd: dir, features: [logger1] });
  await s1.send({ prompt: 'first prompt' });
  await s1.close();

  // 追加一个没有尾部换行符的截断残行，模拟写盘中途进程被 kill -9
  await appendFile(logger1.filePath, '{"type":"user.message","broken', 'utf8');

  // 原地续写恢复并执行第二轮
  const resumedBefore = await createSessionResumeFeature({ target: logger1.filePath, logDir });
  assert.equal(resumedBefore.loaded.corruptedLines, 1);

  const s2 = await createAgentSession({
    cwd: dir,
    features: [resumedBefore],
  });
  const run2 = await s2.send({ prompt: 'second prompt after crash' });
  await s2.close();
  assert.equal(run2.finalText, 'turn 2 ok');

  // 重新加载整个文件：损坏行仍应只有原本的 1 行，续写的 session.started 与第二轮事件均应完好解析
  const loadedAfter = await loadSessionEvents(logger1.filePath);
  assert.equal(loadedAfter.corruptedLines, 1);
  assert.equal(loadedAfter.summary.turns, 2);
  assert.equal(loadedAfter.summary.steps, 2);
});

test('loadSessionEvents handles UTF-8 BOM, CRLF endings, and valid-JSON lines with malformed event payloads', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-malformed-'));
  const logDir = path.join(dir, 'logs');
  await mkdir(logDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(logDir, '20261222-120000-cccc3333.jsonl');
  const bomAndCrlf =
    '\uFEFF' +
    [
      JSON.stringify({
        type: 'session.started',
        source: 'system',
        timestamp: 1000,
        payload: { model: 'kimi-code-plan-cn/k3.2-flash', cwd: dir, instructions: 'base' },
      }),
      // 合法 JSON 但负载缺字段/非法类型，均应被识别为损坏行并跳过
      JSON.stringify({ type: 'model.step.completed', source: 'producer', timestamp: 1010, payload: {} }),
      JSON.stringify({
        type: 'tool.completed',
        source: 'consumer',
        step: -1,
        timestamp: 1020,
        payload: { record: {} },
      }),
      JSON.stringify({
        type: 'user.message',
        source: 'user',
        timestamp: 1030,
        payload: { messages: 'not-an-array' },
      }),
      JSON.stringify({
        type: 'user.message',
        source: 'user',
        timestamp: 1040,
        payload: { messages: [{ role: 'user', content: 'valid after bad lines' }] },
      }),
    ].join('\r\n') +
    '\r\n';
  await writeFile(file, bomAndCrlf, 'utf8');

  const loaded = await loadSessionEvents(file);
  assert.equal(loaded.corruptedLines, 3);
  assert.equal(loaded.events.length, 2);
  assert.equal(loaded.summary.turns, 1);
  assert.equal(loaded.summary.firstUserMessage, 'valid after bad lines');

  // 确认可安全通过 createSessionResumeFeature 水合而不触发 Zod 异常
  const resumed = await createSessionResumeFeature({ target: file, logDir });
  const session = await createAgentSession({ cwd: dir, features: [resumed] });
  try {
    assert.deepEqual(
      session.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'message:1']
    );
  } finally {
    await session.close();
  }
});

test('multiple compactions across 3 consecutive resumes remain strictly idempotent with monotonic steps', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-multicompact-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let streamStep = 0;
  let compactCount = 0;
  let finalPrompt = '';
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    streamStep += 1;
    if (streamStep === 3) {
      finalPrompt = JSON.stringify(request.prompt);
    }
    return makeTextStopStream(`reply-${streamStep}`);
  });
  t.mock.method(localModel, 'doGenerate', async () => {
    compactCount += 1;
    return makeCompactResult(`CHECKPOINT_SUMMARY_V${compactCount}`);
  });

  // 第 1 场：对话 + 第 1 次压缩
  const logger1 = createJsonlLoggerFeature({ logDir });
  const s1 = await createAgentSession({ cwd: dir, features: [logger1] });
  await s1.send({ prompt: 'phase 1' });
  await s1.compact?.();
  await s1.close();

  // 第 2 场：恢复 + 对话 + 第 2 次压缩
  const r1 = await createSessionResumeFeature({ target: logger1.filePath, logDir });
  const s2 = await createAgentSession({
    cwd: dir,
    features: [r1],
  });
  await s2.send({ prompt: 'phase 2' });
  await s2.compact?.();
  await s2.close();

  // 第 3 场：再次恢复 + 对话，校验只保留最新摘要 V2 与新消息/轮次且无 ID 冲突
  const r2 = await createSessionResumeFeature({ target: logger1.filePath, logDir });
  const s3 = await createAgentSession({
    cwd: dir,
    features: [r2],
  });
  try {
    assert.deepEqual(
      s3.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'context:summary']
    );
    await s3.send({ prompt: 'phase 3' });
    assert.match(finalPrompt, /CHECKPOINT_SUMMARY_V2/);
    assert.doesNotMatch(finalPrompt, /CHECKPOINT_SUMMARY_V1/);
    assert.deepEqual(
      s3.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'context:summary', 'message:3', 'turn:2']
    );
  } finally {
    await s3.close();
  }
});

test('listSavedSessions and resolveSessionLogPath skip 0-turn empty sessions, respect excludeFilePath, and report clear errors', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-resume-empty-'));
  const logDir = path.join(dir, 'logs');
  await mkdir(logDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const realOlder = path.join(logDir, '20261221-100000-1111aaaa.jsonl');
  const realNewer = path.join(logDir, '20261222-100000-1111bbbb.jsonl');
  const emptyLatest = path.join(logDir, '20261222-120000-2222cccc.jsonl');

  const writeEvents = async (file: string, events: AgentEvent[]) => {
    await writeFile(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };

  await writeEvents(realOlder, [
    {
      type: 'session.started',
      source: 'system',
      timestamp: 1000,
      payload: { model: 'kimi-code-plan-cn/k3.2-flash', cwd: dir, instructions: 'base' },
    },
    {
      type: 'user.message',
      source: 'user',
      timestamp: 1100,
      payload: { messages: [{ role: 'user', content: 'older real turn' }] },
    },
  ]);
  await writeEvents(realNewer, [
    {
      type: 'session.started',
      source: 'system',
      timestamp: 2000,
      payload: { model: 'kimi-code-plan-cn/k3.2-flash', cwd: dir, instructions: 'base' },
    },
    {
      type: 'user.message',
      source: 'user',
      timestamp: 2100,
      payload: { messages: [{ role: 'user', content: 'newer real turn' }] },
    },
  ]);
  await writeEvents(emptyLatest, [
    {
      type: 'session.started',
      source: 'system',
      timestamp: 3000,
      payload: { model: 'kimi-code-plan-cn/k3.2-flash', cwd: dir, instructions: 'base' },
    },
  ]);

  // 默认列表跳过 0 轮空会话；resolveSessionLogPath('last') 不会误选中刚打开的空会话
  const visible = await listSavedSessions({ logDir, cwd: dir });
  assert.deepEqual(
    visible.map((s) => s.filePath),
    [realNewer, realOlder]
  );
  assert.equal(await resolveSessionLogPath('last', { logDir, cwd: dir }), realNewer);

  // TUI 场景：排除当前正在打开的 realNewer 后，last 自动选中上一个真实会话 realOlder
  assert.equal(
    await resolveSessionLogPath('last', { logDir, cwd: dir, excludeFilePath: realNewer }),
    realOlder
  );

  // includeEmpty=true 时可见空会话；歧义前缀、不存在文件、空目录均抛明确错误
  const withEmpty = await listSavedSessions({ logDir, cwd: dir, includeEmpty: true });
  assert.equal(withEmpty.length, 3);

  await assert.rejects(
    () => resolveSessionLogPath('1111', { logDir }),
    /Ambiguous session id "1111"/
  );
  await assert.rejects(
    () => resolveSessionLogPath(path.join(logDir, 'missing.jsonl'), { logDir }),
    /Session log file not found/
  );
  await assert.rejects(
    () => resolveSessionLogPath('last', { logDir: path.join(dir, 'empty-dir') }),
    /No saved sessions found/
  );
});
