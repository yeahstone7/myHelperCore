import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LanguageModel } from 'ai';
import { runAgent } from '../src/core/agent.ts';
import { detectClosedToolTracePairs } from '../src/core/context/tool-trace.ts';
import type {
  ModelCallOptions,
  ModelContract,
  ModelDescriptor,
  ModelExecutionConfig,
  ToolTraceEntry,
} from '../src/core/contract/index.ts';
import { createJsonlLoggerFeature, createSessionResumeFeature } from '../src/features/logger/index.ts';
import { localModel } from '../src/models/index.ts';
import { createAgentSession } from '../src/session/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;
type DoGenerateResult = Awaited<ReturnType<typeof localModel.doGenerate>>;

/** 构造单条 `ToolTraceEntry` 测试夹具。 */
function entry(
  step: number,
  reason: 'explore' | 'fix' | 'build',
  ok = true,
  error?: string
): ToolTraceEntry {
  return {
    step,
    toolCallId: `c-${step}`,
    toolName: 'run_js',
    reason,
    ok,
    ...(error ? { error } : {}),
    durationMs: 10,
    timestamp: 1000 + step,
  };
}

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
  inputTokens = 60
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
function makeTextTurn(text: string, inputTokens = 80): DoStreamResult {
  return makeStream([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't-end' },
    { type: 'text-delta', id: 't-end', delta: text },
    { type: 'text-end', id: 't-end' },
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

/** 构造 `doGenerate` 压缩摘要响应。 */
function makeGenerateResult(text: string): DoGenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 30, text: 20, reasoning: 10 },
    },
    warnings: [],
  };
}

test('detectClosedToolTracePairs enforces exact left boundaries for fix vs error triggers and merges streaks', () => {
  // 复刻真实 bun-sourcemap-leak 轨迹：
  // Pair #1：S8(build,ok) -> S9(fix,ok) -> S10(build,ok) => 左边界为 fix 前一步 S8，区间 [8, 9]
  // Pair #2：S13(build,err) -> S14(fix,ok) -> S15(build,ok) => 左边界为 error 当步 S13，区间 [13, 14]
  const bunLike = [
    entry(0, 'explore', true),
    entry(7, 'build', true),
    entry(8, 'build', true),
    entry(9, 'fix', true),
    entry(10, 'build', true),
    entry(12, 'build', true),
    entry(13, 'build', false, 'SyntaxError'),
    entry(14, 'fix', true),
    entry(15, 'build', true),
    entry(16, 'build', true),
  ];

  const pairs = detectClosedToolTracePairs(bunLike);
  assert.equal(pairs.length, 2);

  assert.equal(pairs[0]?.startStep, 8);
  assert.equal(pairs[0]?.endStep, 9);
  assert.equal(pairs[0]?.negativeStep, 9);
  assert.equal(pairs[0]?.negativeTrigger, 'fix');
  assert.equal(pairs[0]?.positiveStep, 10);
  assert.deepEqual(
    pairs[0]?.entries.map((e) => e.step),
    [8, 9]
  );

  assert.equal(pairs[1]?.startStep, 13);
  assert.equal(pairs[1]?.endStep, 14);
  assert.equal(pairs[1]?.negativeStep, 13);
  assert.equal(pairs[1]?.negativeTrigger, 'error');
  assert.equal(pairs[1]?.positiveStep, 15);
  assert.deepEqual(
    pairs[1]?.entries.map((e) => e.step),
    [13, 14]
  );

  // 连续异常态合并 + 未闭合尾部不误报 + 无 fix 直接恢复的 error 闭合
  const edgeSeq = [
    entry(0, 'explore', false, 'boom'),
    entry(1, 'explore', true),
    entry(2, 'build', true),
    entry(3, 'fix', true),
    entry(4, 'fix', false, 'still broken'),
    entry(5, 'fix', true),
    entry(6, 'build', true),
    entry(7, 'build', false, 'trailing unclosed error'),
    entry(8, 'fix', true),
  ];
  const edgePairs = detectClosedToolTracePairs(edgeSeq);
  assert.equal(edgePairs.length, 2);
  assert.deepEqual(
    edgePairs.map((p) => ({
      start: p.startStep,
      end: p.endStep,
      trigger: p.negativeTrigger,
      pos: p.positiveStep,
    })),
    [
      { start: 0, end: 0, trigger: 'error', pos: 1 },
      { start: 2, end: 5, trigger: 'fix', pos: 6 },
    ]
  );
});

test('runtime detects closed pairs online, compacts them in place as <pair_tip>, preserves prefix order, and replays from JSONL', async (t) => {
  const prevHome = process.env.MYHELPER_HOME;
  const home = await mkdtemp(join(tmpdir(), 'myhelper-pair-home-'));
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-pair-cwd-'));
  process.env.MYHELPER_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MYHELPER_HOME;
    else process.env.MYHELPER_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  // Step 0: explore (保留在 Pair #1 前的稳定前缀)
  // Step 1: build (逻辑问题) -> Step 2: fix -> Step 3: build (闭合 Pair #1: [1..2])
  // Step 4: build (ok=false 抛错) -> Step 5: fix -> Step 6: build (闭合 Pair #2: [4..5])
  // Step 7: 收敛文本回复（校验上下文已含两段 <pair_tip> 且前缀 turn:0 完整保留）
  let streamCall = 0;
  let step4PromptText = '';
  let step7PromptText = '';
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamCall++;
    const bodyText = JSON.stringify(request.prompt);
    if (idx === 0) return makeRunJsTurn('c0', 'explore', 'return "PREFIX_KEEP_S0"');
    if (idx === 1) return makeRunJsTurn('c1', 'build', 'return "S1_BAD_LOGIC"');
    if (idx === 2) return makeRunJsTurn('c2', 'fix', 'return "S2_PATCHED_LOGIC"');
    if (idx === 3) return makeRunJsTurn('c3', 'build', 'return "S3_RECOVERED_KEEP"');
    if (idx === 4) {
      step4PromptText = bodyText;
      return makeRunJsTurn('c4', 'build', 'throw new Error("S4_RUNTIME_CRASH")');
    }
    if (idx === 5) return makeRunJsTurn('c5', 'fix', 'return "S5_FIXED_CRASH"');
    if (idx === 6) return makeRunJsTurn('c6', 'build', 'return "S6_FINAL_OK"');
    step7PromptText = bodyText;
    return makeTextTurn('all pairs compacted cleanly');
  });

  const compactPrompts: string[] = [];
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    const promptJson = JSON.stringify(request.prompt);
    compactPrompts.push(promptJson);
    if (compactPrompts.length === 1) {
      return makeGenerateResult('1. What failed: S1 logic bug\n2. Tip / Fix: Patch logic\n3. Persisted changes: None');
    }
    return makeGenerateResult('1. What failed: S4 runtime crash\n2. Tip / Fix: Guard throw\n3. Persisted changes: None');
  });

  const logger = createJsonlLoggerFeature({ cwd });
  const session = await createAgentSession({
    cwd,
    maxSteps: 10,
    compaction: { enabled: true, contextWindow: 100_000, reserveTokens: 10_000 },
    features: [logger],
  });

  const run = await session.send({ prompt: 'run pair compaction flow' });
  assert.equal(run.finalText, 'all pairs compacted cleanly');

  // 1. 验证两次 Pair 局部压缩各自仅输入对应闭环的 turn，绝不混入无关轮次
  assert.equal(compactPrompts.length, 2);
  assert.match(compactPrompts[0]!, /S1_BAD_LOGIC/);
  assert.match(compactPrompts[0]!, /S2_PATCHED_LOGIC/);
  assert.doesNotMatch(compactPrompts[0]!, /PREFIX_KEEP_S0/);
  assert.doesNotMatch(compactPrompts[0]!, /S3_RECOVERED_KEEP/);

  assert.match(compactPrompts[1]!, /S4_RUNTIME_CRASH/);
  assert.match(compactPrompts[1]!, /S5_FIXED_CRASH/);
  assert.doesNotMatch(compactPrompts[1]!, /S3_RECOVERED_KEEP/);
  assert.doesNotMatch(compactPrompts[1]!, /S6_FINAL_OK/);

  // 2. 验证原位替换顺序：turn:0 在前，context:pair:1-2 取代 turn:1..2，turn:3 居中，context:pair:4-5 取代 turn:4..5，turn:6..7 在后
  assert.deepEqual(
    session.context.getSnippets().map((s) => s.id),
    [
      'instruction:base',
      'message:1',
      'turn:0',
      'context:pair:1-2',
      'turn:3',
      'context:pair:4-5',
      'turn:6',
      'turn:7',
    ]
  );

  // 3. 验证后续推理实际收到的上下文包含 <pair_tip> 且移除了被压缩的原始脏报错轮次
  assert.match(step4PromptText, /PREFIX_KEEP_S0/);
  assert.match(step4PromptText, /<pair_tip reason=\\"pair\\" strategy=\\"standalone\\" steps=\\"1-2\\">/);
  assert.match(step4PromptText, /S3_RECOVERED_KEEP/);
  assert.doesNotMatch(step4PromptText, /S1_BAD_LOGIC/);

  assert.match(step7PromptText, /<pair_tip reason=\\"pair\\" strategy=\\"standalone\\" steps=\\"4-5\\">/);
  assert.match(step7PromptText, /S6_FINAL_OK/);
  assert.doesNotMatch(step7PromptText, /S4_RUNTIME_CRASH/);

  // 4. 验证 toolTrace 归档精确保存了两次压缩前 Pair，current 仅剩未折叠轮次且 closedPairs 归零
  const trace = session.context.toolTrace;
  assert.equal(trace.archives.length, 2);
  assert.equal(trace.archives[0]?.reason, 'pair');
  assert.deepEqual(
    trace.archives[0]?.entries.map((e) => e.step),
    [1, 2]
  );
  assert.equal(trace.archives[1]?.reason, 'pair');
  assert.deepEqual(
    trace.archives[1]?.entries.map((e) => e.step),
    [4, 5]
  );
  assert.deepEqual(
    trace.current.map((e) => e.step),
    [0, 3, 6]
  );
  assert.equal(trace.closedPairs.length, 0);
  assert.equal(trace.all.length, 7);

  await session.close();

  // 5. 验证 JSONL 恢复后 <pair_tip> 块与 toolTrace.archives 严格一致重建
  const resumedFeature = await createSessionResumeFeature({ target: logger.filePath, cwd });
  const resumed = await createAgentSession({
    cwd,
    compaction: { enabled: false },
    features: [resumedFeature],
  });
  try {
    assert.deepEqual(
      resumed.context.getSnippets().map((s) => s.id),
      [
        'instruction:base',
        'message:1',
        'turn:0',
        'context:pair:1-2',
        'turn:3',
        'context:pair:4-5',
        'turn:6',
        'turn:7',
      ]
    );
    assert.equal(resumed.context.toolTrace.archives.length, 2);
    assert.deepEqual(
      resumed.context.toolTrace.current.map((e) => e.step),
      [0, 3, 6]
    );
  } finally {
    await resumed.close();
  }
});

test('pair compaction instantiates a reasoningEffort="high" execution config even when main model uses another effort', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-pair-high-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const requestedEfforts: Array<ModelCallOptions | undefined> = [];
  let streamCall = 0;
  let highPairGenerateCalls = 0;

  const mainLanguageModel = {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'mock-main',
    supportedUrls: {},
    async doStream() {
      const idx = streamCall++;
      if (idx === 0) return makeRunJsTurn('c0', 'build', 'throw new Error("err")');
      if (idx === 1) return makeRunJsTurn('c1', 'build', 'return "ok"');
      return makeTextTurn('done');
    },
    async doGenerate() {
      throw new Error('main low-effort model must NOT be used for pair compaction');
    },
  } as unknown as LanguageModel;

  const highPairLanguageModel = {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'mock-high-pair',
    supportedUrls: {},
    async doStream() {
      throw new Error('pair model should only run doGenerate');
    },
    async doGenerate(request: { providerOptions?: Record<string, unknown> }) {
      highPairGenerateCalls++;
      assert.deepEqual(request.providerOptions, { mock: { reasoningEffort: 'high' } });
      return makeGenerateResult('1. What failed: err\n2. Tip / Fix: fix\n3. Persisted changes: None');
    },
  } as unknown as LanguageModel;

  const descriptor: ModelDescriptor = {
    id: 'mock-model',
    providerId: 'mock',
    fullId: 'mock/mock-model',
    name: 'Mock Model',
    deployment: 'local',
    protocol: 'openai-compatible',
    limits: { contextWindow: 128_000, maxOutputTokens: 16_384 },
    capabilities: {
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      toolCall: true,
      structuredOutput: true,
      promptCache: true,
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaultCallOptions: { reasoningEffort: 'low' },
  };

  const mockModel: ModelContract = {
    ...descriptor,
    toDescriptor: () => descriptor,
    withOptions: () => mockModel,
    getLanguageModel: (overrides) =>
      overrides?.reasoningEffort === 'high' ? highPairLanguageModel : mainLanguageModel,
    getProviderOptions: (overrides) =>
      overrides?.reasoningEffort === 'high' ? { mock: { reasoningEffort: 'high' } } : undefined,
    getMaxOutputTokens: () => undefined,
    toExecutionConfig(overrides): ModelExecutionConfig {
      requestedEfforts.push(overrides);
      const isHigh = overrides?.reasoningEffort === 'high';
      return {
        languageModel: isHigh ? highPairLanguageModel : mainLanguageModel,
        modelName: descriptor.fullId,
        contextWindow: descriptor.limits.contextWindow,
        preserveReasoning: true,
        ...(isHigh ? { providerOptions: { mock: { reasoningEffort: 'high' } } } : {}),
      };
    },
  };

  const result = await runAgent({
    cwd,
    model: mockModel,
    prompt: 'verify high effort pair compactor',
    maxSteps: 4,
  });

  assert.equal(result.finalText, 'done');
  assert.equal(highPairGenerateCalls, 1);
  assert.ok(requestedEfforts.some((opt) => opt?.reasoningEffort === 'high'));
});

test('pair compaction failure is isolated without crashing the main agent loop or retrying endlessly', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-pair-fail-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let streamCall = 0;
  t.mock.method(localModel, 'doStream', async () => {
    const idx = streamCall++;
    if (idx === 0) return makeRunJsTurn('c0', 'build', 'throw new Error("boom")');
    if (idx === 1) return makeRunJsTurn('c1', 'build', 'return "recovered"');
    if (idx === 2) return makeRunJsTurn('c2', 'build', 'return "next-step"');
    return makeTextTurn('survived pair compaction error');
  });

  let generateAttempts = 0;
  t.mock.method(localModel, 'doGenerate', async () => {
    generateAttempts++;
    throw new Error('temporary pair model 503');
  });

  const result = await runAgent({
    cwd,
    prompt: 'do not crash on pair compaction failure',
    maxSteps: 5,
  });

  assert.equal(result.finalText, 'survived pair compaction error');
  // 同一失败 Pair 仅尝试一次，后续 Step 2 不得死循环重试
  assert.equal(generateAttempts, 1);
});
