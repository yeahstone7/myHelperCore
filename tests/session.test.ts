import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SnippetContext } from '../src/core/context/snippet-context.ts';
import type { AgentProducer, AgentRunResult } from '../src/core/contract/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { DefaultAgentRuntime } from '../src/core/runtime.ts';
import { localModel } from '../src/models/index.ts';
import { createSkillFeature } from '../src/features/skill/index.ts';
import { AgentSessionRuntime, createAgentSession } from '../src/session/index.ts';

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

test('AgentSession outer loop handles external events across multiple turns with monotonic steps and shared KV cache', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-session-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const activateCode = 'return await tools.call("skill__activate", { name: "audit" })';
  const calcCode = 'return 99';
  let stepCall = 0;
  let round0SystemText = '';

  // 模拟两轮大循环共 4 个推理步：
  // 大循环 #1（外部直接 bus.emit）：step 0 激活 skill -> step 1 回复 first answer
  // 大循环 #2（session.send 追问）：step 2 校验复用上下文与系统前缀后跑 run_js -> step 3 回复 second answer
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = stepCall++;
    const sysText = String(request.prompt[0]?.content ?? '');

    if (idx === 0) {
      round0SystemText = sysText;
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ reason: 'explore', code: activateCode }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 0, reasoning: 2 },
          },
        },
      ]);
    }

    assert.equal(sysText, round0SystemText);

    if (idx === 1) {
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'first answer' },
        { type: 'text-end', id: 't1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 8, noCache: 3, cacheRead: 5, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
        },
      ]);
    }

    if (idx === 2) {
      const promptJson = JSON.stringify(request.prompt);
      assert.match(promptJson, /first answer/);
      assert.match(promptJson, /AUDIT_RULE_BODY/);
      assert.match(promptJson, /follow up question/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c2', input: JSON.stringify({ reason: 'build', code: calcCode }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 10, noCache: 2, cacheRead: 8, cacheWrite: 0 },
            outputTokens: { total: 2, text: 0, reasoning: 2 },
          },
        },
      ]);
    }

    assert.match(JSON.stringify(request.prompt.at(-1)), /99/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't3' },
      { type: 'text-delta', id: 't3', delta: 'second answer' },
      { type: 'text-end', id: 't3' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 12, noCache: 2, cacheRead: 10, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
      },
    ]);
  });

  const bus = new InMemoryEventBus();
  const session = await createAgentSession({
    cwd,
    maxSteps: 4,
    eventBus: bus,
    features: [
      createSkillFeature([
        {
          name: 'audit',
          description: 'Audit rules',
          content: 'AUDIT_RULE_BODY',
        },
      ]),
    ],
  });

  // 大循环 #1：模拟外部事件源直接向 bus 推 user.message，不走 send()
  await session.bus.emit({
    type: 'user.message',
    source: 'user',
    timestamp: Date.now(),
    payload: { messages: [{ role: 'user', content: 'start audit' }] },
  });
  await session.whenIdle();

  assert.deepEqual(
    session.context.getSnippets().map((s) => s.id),
    ['instruction:base', 'skill:catalog', 'message:1', 'turn:0', 'skill:audit', 'turn:1']
  );

  // 大循环 #2：通过 session.send() 追问，复用同一上下文、Skill、沙箱并保持单调递增 step
  const run2 = await session.send({ prompt: 'follow up question' });
  assert.equal(run2.finalText, 'second answer');
  assert.deepEqual(
    run2.steps.map((s) => s.stepNumber),
    [2, 3]
  );
  assert.deepEqual(
    session.context.getSnippets().map((s) => s.id),
    [
      'instruction:base',
      'skill:catalog',
      'message:1',
      'turn:0',
      'skill:audit',
      'turn:1',
      'message:2',
      'turn:2',
      'turn:3',
    ]
  );

  // 关闭整场会话：幂等关闭并校验 run.completed 与 session.ended 汇总字段
  await session.close();
  await session.close();

  const history = bus.getHistory();
  const runCompletedEvents = history.filter((e) => e.type === 'run.completed');
  const sessionEndedEvents = history.filter((e) => e.type === 'session.ended');
  assert.equal(runCompletedEvents.length, 2);
  assert.equal(sessionEndedEvents.length, 1);
  assert.deepEqual(sessionEndedEvents[0]?.payload, {
    finishReason: 'stop',
    totalTokens: 44,
    stepCount: 4,
    runCount: 2,
  });

  await assert.rejects(session.send({ prompt: 'after close' }), /already closed/);
});

test('AgentSessionRuntime serializes concurrent external user.message events in strict FIFO order', async () => {
  const bus = new InMemoryEventBus();
  const context = new SnippetContext({ instructions: 'sys', tools: {} });
  const detach = context.attach(bus);

  const trace: string[] = [];
  let active = 0;
  let runSeq = 0;

  const mockProducer: AgentProducer = {
    async produce(): Promise<AgentRunResult> {
      const id = runSeq++;
      active++;
      assert.equal(active, 1, 'outer-loop runs must never overlap');
      trace.push(`start:${id}`);
      await delay(20);
      trace.push(`end:${id}`);
      active--;

      return {
        model: 'mock',
        cwd: '.',
        wallTimeMs: 20,
        llmTimeMs: 20,
        toolTimeMs: 0,
        stepCount: 1,
        totalToolCalls: 0,
        innerHelperCalls: {},
        toolErrors: 0,
        inputTokens: 1,
        cacheReadTokens: 0,
        outputTokens: 1,
        reasoningTokens: 0,
        textTokens: 1,
        totalTokens: 2,
        finalFinishReason: 'stop',
        finalText: `reply-${id}`,
        steps: [],
        toolCalls: [],
      };
    },
  };

  const runtime = new DefaultAgentRuntime({
    bus,
    context,
    consumer: { consume() {} },
    producer: mockProducer,
    modelName: 'mock',
    cwd: '.',
    onClose: () => detach(),
  });
  const session = new AgentSessionRuntime({ runtime });

  const [r1, r2] = await Promise.all([
    session.send({ prompt: 'first' }),
    session.send({ prompt: 'second' }),
  ]);
  await session.close();

  assert.equal(r1.finalText, 'reply-0');
  assert.equal(r2.finalText, 'reply-1');
  assert.deepEqual(trace, ['start:0', 'end:0', 'start:1', 'end:1']);
});
