import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LanguageModel } from 'ai';
import { runAgent } from '../src/core/agent.ts';
import {
  detectClosedToolTracePairs,
  detectOpenToolTraceNegative,
} from '../src/core/context/tool-trace.ts';
import {
  DEFAULT_MAX_TIPS_TOKENS,
  estimateTokenCount,
  extractPureTipFromPairContent,
  trimTipsToTokenBudget,
} from '../src/core/producer/compaction.ts';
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

/** 构造单轮 `run_js` 工具调用流响应（可选附带长思考链用于测试 reasoning 剥离）。 */
function makeRunJsTurn(
  callId: string,
  reason: 'explore' | 'fix' | 'build',
  code: string,
  inputTokens = 60,
  reasoningText?: string
): DoStreamResult {
  const parts: StreamPart[] = [{ type: 'stream-start', warnings: [] }];
  if (reasoningText) {
    parts.push(
      { type: 'reasoning-start', id: `r-${callId}` },
      { type: 'reasoning-delta', id: `r-${callId}`, delta: reasoningText },
      { type: 'reasoning-end', id: `r-${callId}` }
    );
  }
  parts.push(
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
    }
  );
  return makeStream(parts);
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

test('detectClosedToolTracePairs starts both fix and error pairs at the negative step and attaches read-only precedingStep for fix', () => {
  // 复刻真实 bun-sourcemap-leak 轨迹：
  // Pair #1：S8(build,ok) -> S9(fix,ok) -> S10(build,ok) => 仅删 [9, 9]，S8 保留并挂为 precedingStep=8，S10 为 positiveStep=10
  // Pair #2：S13(build,err) -> S14(fix,ok) -> S15(build,ok) => 删 [13, 14]，无 precedingStep，S15 为 positiveStep=15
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

  assert.equal(pairs[0]?.startStep, 9);
  assert.equal(pairs[0]?.endStep, 9);
  assert.equal(pairs[0]?.negativeStep, 9);
  assert.equal(pairs[0]?.negativeTrigger, 'fix');
  assert.equal(pairs[0]?.precedingStep, 8);
  assert.equal(pairs[0]?.positiveStep, 10);
  assert.deepEqual(
    pairs[0]?.entries.map((e) => e.step),
    [9]
  );

  assert.equal(pairs[1]?.startStep, 13);
  assert.equal(pairs[1]?.endStep, 14);
  assert.equal(pairs[1]?.negativeStep, 13);
  assert.equal(pairs[1]?.negativeTrigger, 'error');
  assert.equal(pairs[1]?.precedingStep, undefined);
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
      prev: p.precedingStep,
      pos: p.positiveStep,
    })),
    [
      { start: 0, end: 0, trigger: 'error', prev: undefined, pos: 1 },
      { start: 3, end: 5, trigger: 'fix', prev: 2, pos: 6 },
    ]
  );
});

test('runtime compacts only negative steps, provides read-only preceding/recovery references, strips long reasoning, and preserves pair tips across global compaction', async (t) => {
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

  // 构造 30,000 字符的超长 reasoning，验证序列化时必须剥离旧思考链、绝不挤掉真正的 tool-call 代码与报错栈
  const giantReasoning = 'LONG_THINKING_NOISE '.repeat(1500);

  // Step 0: explore (前缀保留)
  // Step 1: build (正常工作保留，仅作为 Pair #1 的只读 preceding_turn_reference)
  // Step 2: fix (ok=true，被 Pair #1 压缩移除)
  // Step 3: build (闭合 Pair #1 [2..2]，保留并作为只读 recovery_turn_reference)
  // Step 4: build (ok=false + 30K 长思考链，被 Pair #2 压缩移除)
  // Step 5: build (无 fix 直接恢复闭合 Pair #2 [4..4]，保留并作为只读 recovery_turn_reference 让压缩器看到真实修法)
  // Step 6: 收敛回复
  let streamCall = 0;
  let step4PromptText = '';
  let step6PromptText = '';
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamCall++;
    const bodyText = JSON.stringify(request.prompt);
    if (idx === 0) return makeRunJsTurn('c0', 'explore', 'return "PREFIX_KEEP_S0"');
    if (idx === 1) return makeRunJsTurn('c1', 'build', 'return "S1_VALID_WORK_KEEP"');
    if (idx === 2) return makeRunJsTurn('c2', 'fix', 'return "S2_FIX_REMOVE"');
    if (idx === 3) return makeRunJsTurn('c3', 'build', 'return "S3_VERIFY_KEEP"');
    if (idx === 4) {
      step4PromptText = bodyText;
      return makeRunJsTurn('c4', 'build', 'throw new Error("S4_EXACT_ERROR_CODE")', 60, giantReasoning);
    }
    if (idx === 5) return makeRunJsTurn('c5', 'build', 'return "S5_DIRECT_RECOVERY_FIX"');
    step6PromptText = bodyText;
    return makeTextTurn('all pairs compacted cleanly');
  });

  const compactPrompts: string[] = [];
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    const promptJson = JSON.stringify(request.prompt);
    compactPrompts.push(promptJson);
    if (compactPrompts.length === 1) {
      return makeGenerateResult(
        '<tip>\nS2 patch rule: validate input before edit\n</tip>\n<workspace_changes>\nEdited src/demo.ts\n</workspace_changes>'
      );
    }
    if (compactPrompts.length === 2) {
      return makeGenerateResult(
        '1. **What failed**: S4_EXACT_ERROR_CODE\n2. **Tip / Fix**: S5 recovery rule: escape shell vars\n3. **Persisted changes**: None'
      );
    }
    return makeGenerateResult('GLOBAL_FULL_CHECKPOINT_SUMMARY');
  });

  const logger = createJsonlLoggerFeature({ cwd });
  const session = await createAgentSession({
    cwd,
    maxSteps: 10,
    compaction: { enabled: true, contextWindow: 100_000, reserveTokens: 10_000 },
    features: [logger],
  });

  try {
    const run = await session.send({ prompt: 'run pair compaction flow' });
    assert.equal(run.finalText, 'all pairs compacted cleanly');

    // 1. 验证 Pair #1 (fix 触发)：仅移除 turn:2，但给压缩模型看了只读 <preceding_turn_reference>(S1) 和 <recovery_turn_reference>(S3)
    assert.equal(compactPrompts.length, 2);
    assert.match(compactPrompts[0]!, /<preceding_turn_reference step=\\"1\\" kept_in_context=\\"true\\">/);
    assert.match(compactPrompts[0]!, /S1_VALID_WORK_KEEP/);
    assert.match(compactPrompts[0]!, /<pair_turns_to_compact steps=\\"2..2\\">/);
    assert.match(compactPrompts[0]!, /S2_FIX_REMOVE/);
    assert.match(compactPrompts[0]!, /<recovery_turn_reference step=\\"3\\" kept_in_context=\\"true\\">/);
    assert.match(compactPrompts[0]!, /S3_VERIFY_KEEP/);
    assert.doesNotMatch(compactPrompts[0]!, /PREFIX_KEEP_S0/);

    // 2. 验证 Pair #2 (error 直接恢复)：30K 长 reasoning 被剥离，S4 真实报错栈与 S5 修复代码均完整送达压缩器
    assert.doesNotMatch(compactPrompts[1]!, /LONG_THINKING_NOISE/);
    assert.match(compactPrompts[1]!, /<pair_turns_to_compact steps=\\"4..4\\">/);
    assert.match(compactPrompts[1]!, /S4_EXACT_ERROR_CODE/);
    assert.match(compactPrompts[1]!, /<recovery_turn_reference step=\\"5\\" kept_in_context=\\"true\\">/);
    assert.match(compactPrompts[1]!, /S5_DIRECT_RECOVERY_FIX/);

    // 3. 验证主上下文：S1 正常工作完好保留未埋没，仅 S2 与 S4 两个异常步被原位替换为 <pair_tip>
    assert.deepEqual(
      session.context.getSnippets().map((s) => s.id),
      [
        'instruction:base',
        'message:1',
        'turn:0',
        'turn:1',
        'context:pair:2-2',
        'turn:3',
        'context:pair:4-4',
        'turn:5',
        'turn:6',
      ]
    );

    assert.match(step4PromptText, /S1_VALID_WORK_KEEP/);
    assert.match(step4PromptText, /<pair_tip reason=\\"pair\\" strategy=\\"standalone\\" steps=\\"2-2\\">/);
    assert.doesNotMatch(step4PromptText, /S2_FIX_REMOVE/);
    assert.match(step6PromptText, /<pair_tip reason=\\"pair\\" strategy=\\"standalone\\" steps=\\"4-4\\">/);
    assert.match(step6PromptText, /S5_DIRECT_RECOVERY_FIX/);
    assert.doesNotMatch(step6PromptText, /throw new Error/);

    // 4. 验证 toolTrace 归档仅含被折叠的异常步 [2] 和 [4]，其余正常步 [0, 1, 3, 5] 留在 current
    const trace = session.context.toolTrace;
    assert.equal(trace.archives.length, 2);
    assert.deepEqual(
      trace.archives[0]?.entries.map((e) => e.step),
      [2]
    );
    assert.deepEqual(
      trace.archives[1]?.entries.map((e) => e.step),
      [4]
    );
    assert.deepEqual(
      trace.current.map((e) => e.step),
      [0, 1, 3, 5]
    );
    assert.equal(trace.closedPairs.length, 0);

    // 5. 触发全局压缩：吸收旧 <pair_tip> 块（丢弃瞬时 workspace_changes/Persisted changes），将纯 Tip 独立抽入 context:tips，并注入 <trajectory_map>
    const globalCompact = await session.compact?.();
    assert.equal(globalCompact?.compacted, true);
    assert.equal(globalCompact?.tipsId, 'context:tips');
    assert.equal(compactPrompts.length, 3);
    assert.match(compactPrompts[2]!, /<trajectory_map>/);
    assert.match(compactPrompts[2]!, /explore \(ok\)/);
    assert.match(compactPrompts[2]!, /pair_tip \(already compacted\)/);
    assert.deepEqual(
      session.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'context:summary', 'context:tips']
    );
    const tipsSnippet = session.context.getSnippets().find((s) => s.id === 'context:tips');
    assert.ok(tipsSnippet?.kind === 'block' && tipsSnippet.tag === 'tips');
    assert.match(tipsSnippet.content, /S2 patch rule: validate input before edit/);
    assert.match(tipsSnippet.content, /S5 recovery rule: escape shell vars/);
    assert.doesNotMatch(tipsSnippet.content, /Edited src\/demo\.ts/);
    assert.doesNotMatch(tipsSnippet.content, /Persisted changes/);
    assert.doesNotMatch(tipsSnippet.content, /S4_EXACT_ERROR_CODE/);
  } finally {
    await session.close();
  }

  // 6. 验证 JSONL 恢复后全局 <summary>、独立 <tips> 以及 toolTrace 归档严格还原
  const resumedFeature = await createSessionResumeFeature({ target: logger.filePath, cwd });
  const resumed = await createAgentSession({
    cwd,
    compaction: { enabled: false },
    features: [resumedFeature],
  });
  try {
    assert.deepEqual(
      resumed.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'context:summary', 'context:tips']
    );
    const restoredTips = resumed.context.getSnippets().find((s) => s.id === 'context:tips');
    assert.ok(restoredTips?.kind === 'block');
    assert.match(restoredTips.content, /S2 patch rule/);
    assert.match(restoredTips.content, /S5 recovery rule/);
    assert.equal(resumed.context.toolTrace.archives.length, 3);
    assert.equal(resumed.context.toolTrace.current.length, 0);
    assert.equal(resumed.context.toolTrace.all.length, 6);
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

test('pure tip extraction strips ephemeral workspace changes and enforces 10K token budget with distillation and fallback trim', async (t) => {
  assert.equal(DEFAULT_MAX_TIPS_TOKENS, 10_000);

  // 1. 解析新版 XML <tip> + <workspace_changes>（彻底剥离短寿命改动说明）
  const xmlExtracted = extractPureTipFromPairContent(
    'A resolved error-fix loop was compacted into the concise tip below.\n\n<tip>\nNever embed backticks in String.raw; use String.fromCharCode(96).\n</tip>\n<workspace_changes>\nCreated /app/scripts/release.ts\n</workspace_changes>'
  );
  assert.equal(xmlExtracted, 'Never embed backticks in String.raw; use String.fromCharCode(96).');

  // 2. 兼容旧版 3 段式（剥离 What failed 与 Persisted changes）
  const legacyExtracted = extractPureTipFromPairContent(
    '1. **What failed**: ReferenceError hits\n2. **Tip / Fix**: Escape \\${VAR} inside run_js template literals.\n3. **Persisted changes**: None.'
  );
  assert.equal(legacyExtracted, 'Escape \\${VAR} inside run_js template literals.');

  // 3. 确定性硬截断保底：超预算时优先保留最新条目且严格 <= maxTokens
  const trimmed = trimTipsToTokenBudget(
    [
      'OLD_TIP_1 ' + 'a'.repeat(160),
      'MID_TIP_2 ' + 'b'.repeat(160),
      'NEWEST_TIP_3 keep me',
    ],
    20
  );
  assert.match(trimmed, /NEWEST_TIP_3 keep me/);
  assert.doesNotMatch(trimmed, /OLD_TIP_1/);
  assert.ok(estimateTokenCount(trimmed) <= 20);

  // 4. 端到端验证超 maxTipsTokens 时触发高思考 Tip 蒸馏并将结果严格压入预算
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-tips-cap-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let streamIdx = 0;
  t.mock.method(localModel, 'doStream', async () => {
    const idx = streamIdx++;
    if (idx === 0) return makeRunJsTurn('c0', 'build', 'throw new Error("err-a")');
    if (idx === 1) return makeRunJsTurn('c1', 'build', 'return "ok-a"');
    if (idx === 2) return makeRunJsTurn('c2', 'build', 'throw new Error("err-b")');
    if (idx === 3) return makeRunJsTurn('c3', 'build', 'return "ok-b"');
    return makeTextTurn('done');
  });

  let distillCalled = false;
  let genCount = 0;
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    genCount++;
    const promptJson = JSON.stringify(request.prompt);
    if (genCount === 1) {
      return makeGenerateResult(`<tip>\nRule A: ${'avoid-a '.repeat(25)}\n</tip>`);
    }
    if (genCount === 2) {
      return makeGenerateResult(`<tip>\nRule B: ${'avoid-b '.repeat(25)}\n</tip>`);
    }
    if (promptJson.includes('<accumulated_tips>')) {
      distillCalled = true;
      return makeGenerateResult('- Merged Rule A+B: avoid both A and B cleanly.');
    }
    return makeGenerateResult('GLOBAL_SUMMARY_WITH_DISTILLED_TIPS');
  });

  const session = await createAgentSession({
    cwd,
    maxSteps: 8,
    compaction: { enabled: true, contextWindow: 100_000, reserveTokens: 10_000, maxTipsTokens: 30 },
  });
  try {
    await session.send({ prompt: 'accumulate tips past cap' });
    const compactRes = await session.compact?.();
    assert.equal(compactRes?.compacted, true);
    assert.equal(distillCalled, true);
    assert.equal(compactRes?.tips, '- Merged Rule A+B: avoid both A and B cleanly.');
    assert.ok(estimateTokenCount(compactRes?.tips ?? '') <= 30);
  } finally {
    await session.close();
  }
});

test('full compaction protects unclosed trailing error/fix tail verbatim and lets pair compaction close it afterward', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-open-tail-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  // 先验证纯函数 detectOpenToolTraceNegative
  assert.deepEqual(
    detectOpenToolTraceNegative([
      entry(0, 'explore', true),
      entry(1, 'build', false, 'fail'),
      entry(2, 'fix', true),
    ]),
    { startStep: 1, negativeTrigger: 'error', lastNegativeStep: 2 }
  );
  assert.equal(
    detectOpenToolTraceNegative([
      entry(0, 'explore', true),
      entry(1, 'build', false, 'fail'),
      entry(2, 'build', true),
    ]),
    undefined
  );

  // 端到端场景：
  // Step 0: explore (ok)
  // Step 1: build (ok)
  // Step 2: build (error -> 未闭合排错起点，同时返回 850 inputTokens 触发全量压缩阈值 800!)
  //   -> 全量压缩必须只折叠 message:1 + turn:0 + turn:1，原样保留 turn:2 排错现场！
  // Step 3: build (ok -> 恢复正常，闭合 Pair [2..2]，触发 Pair 局部压缩替换 turn:2！)
  // Step 4: 收敛文本
  let streamIdx = 0;
  let step3PromptText = '';
  let step4PromptText = '';
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamIdx++;
    const body = JSON.stringify(request.prompt);
    if (idx === 0) return makeRunJsTurn('c0', 'explore', 'return "EXPLORE_S0"', 100);
    if (idx === 1) return makeRunJsTurn('c1', 'build', 'return "BUILD_S1"', 200);
    if (idx === 2) return makeRunJsTurn('c2', 'build', 'throw new Error("OPEN_TAIL_ERR_S2")', 850);
    if (idx === 3) {
      step3PromptText = body;
      return makeRunJsTurn('c3', 'build', 'return "RECOVERED_S3"', 200);
    }
    step4PromptText = body;
    return makeTextTurn('finished cleanly after tail protection', 180);
  });

  const compactPrompts: string[] = [];
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    compactPrompts.push(JSON.stringify(request.prompt));
    if (compactPrompts.length === 1) {
      return makeGenerateResult('SUMMARY_UP_TO_S1');
    }
    return makeGenerateResult('<tip>\nAvoid OPEN_TAIL_ERR_S2 by guarding input.\n</tip>');
  });

  const session = await createAgentSession({
    cwd,
    maxSteps: 8,
    compaction: { enabled: true, contextWindow: 1000, reserveTokens: 200 },
  });
  try {
    const res = await session.send({ prompt: 'test open negative tail protection' });
    assert.equal(res.finalText, 'finished cleanly after tail protection');

    // 1. 第 1 次 doGenerate 是全量压缩：携带 <trajectory_map> 并声明 step 2 原样保留
    assert.equal(compactPrompts.length, 2);
    assert.match(compactPrompts[0]!, /<trajectory_map>/);
    assert.match(compactPrompts[0]!, /UNCLOSED tail/);
    assert.match(compactPrompts[0]!, /Summarize ONLY work prior to step 2/);

    // 2. Step 3 推理时，主模型同时看到 <summary>(SUMMARY_UP_TO_S1) 与原样保留的 turn:2 报错现场！
    assert.match(step3PromptText, /SUMMARY_UP_TO_S1/);
    assert.match(step3PromptText, /OPEN_TAIL_ERR_S2/);
    assert.doesNotMatch(step3PromptText, /EXPLORE_S0/);

    // 3. Step 3 恢复正常后，turn:2 闭合为 Pair [2..2] 并被局部压缩成 <pair_tip>
    assert.match(step4PromptText, /<pair_tip reason=\\"pair\\" strategy=\\"standalone\\" steps=\\"2-2\\">/);
    assert.match(step4PromptText, /Avoid OPEN_TAIL_ERR_S2/);
    assert.deepEqual(
      session.context.getSnippets().map((s) => s.id),
      ['instruction:base', 'context:summary', 'context:pair:2-2', 'turn:3', 'turn:4']
    );
  } finally {
    await session.close();
  }
});
