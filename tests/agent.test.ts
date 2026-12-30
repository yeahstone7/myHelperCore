import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgent } from '../src/core/agent.ts';
import { ConsoleStreamConsumer } from '../src/core/consumer/console.ts';
import { PARALLEL_RUN_JS_REJECTED_MESSAGE } from '../src/core/consumer/run-js.ts';
import { ToolCallConsumer } from '../src/core/consumer/tool-call.ts';
import { normalizePromptInput, SnippetContext } from '../src/core/context/snippet-context.ts';
import type { StreamChunk } from '../src/core/contract/consumer.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { AiSdkAgentProducer } from '../src/core/producer/agent-loop.ts';
import { requestedCalls } from '../src/core/shared/metrics.ts';
import { clampThinkingBudget, localModel } from '../src/models/index.ts';
import { createSkillFeature } from '../src/features/skill/index.ts';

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

test('run_js registers one tool and passes nested QuickJS results through the SDK', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-agent-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const code = 'const [t] = await tools.list({query:"echo"}); return await tools.call(t.name,{x:7})';
  let round = 0;

  // 模拟两轮流式模型响应：第 1 轮触发 run_js 并验证延迟 Schema 未泄露，第 2 轮校验回传结果后收敛
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    assert.deepEqual(
      request.tools?.map((tool) => tool.name),
      ['run_js']
    );
    const first = round++ === 0;
    if (first) {
      assert.doesNotMatch(JSON.stringify(request.prompt), /hidden_field/);
    } else {
      assert.match(JSON.stringify(request.prompt.at(-1)), /message-7/);
    }
    const reason = first ? 'tool-calls' : 'stop';
    const parts: StreamPart[] = first
      ? [
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolName: 'run_js', toolCallId: 'call-1', input: JSON.stringify({ reason: 'explore', code }) },
          {
            type: 'finish',
            finishReason: { unified: reason, raw: reason },
            usage: {
              inputTokens: { total: 5, noCache: 3, cacheRead: 2, cacheWrite: 0 },
              outputTokens: { total: 3, text: 2, reasoning: 1 },
            },
          },
        ]
      : [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'txt-1' },
          { type: 'text-delta', id: 'txt-1', delta: 'do' },
          { type: 'text-delta', id: 'txt-1', delta: 'ne' },
          { type: 'text-end', id: 'txt-1' },
          {
            type: 'finish',
            finishReason: { unified: reason, raw: reason },
            usage: {
              inputTokens: { total: 5, noCache: 3, cacheRead: 2, cacheWrite: 0 },
              outputTokens: { total: 3, text: 2, reasoning: 1 },
            },
          },
        ];
    return makeModelStream(parts);
  });

  // 运行会话并校验轮次、顶层/内部工具调用计数与 Token 汇总
  const result = await runAgent({
    cwd,
    prompt: 'Use echo once.',
    maxSteps: 2,
    deferDomainSchemas: true,
    extraTools: [
      {
        name: 'demo__echo',
        namespace: 'demo',
        description: 'echo',
        inputSchema: { type: 'object', properties: { hidden_field: { type: 'string' } } },
        execute: ({ x }) => 'message-' + x,
      },
    ],
  });

  assert.equal(result.finalText, 'done');
  assert.equal(result.stepCount, 2);
  assert.equal(result.totalToolCalls, 1);
  assert.equal(result.toolErrors, 0);
  assert.equal(result.innerHelperCalls.list_tools, 1);
  assert.equal(result.innerHelperCalls.call_tool, 1);
  assert.equal(result.totalTokens, 16);
});

test('a direct call to a JS helper is counted as an attempt, never executed by the SDK', async (t) => {
  // 模拟模型误将内部辅助名 tools.read 当作顶层工具调用，验证仅计入尝试次数而不实际执行
  let first = true;
  t.mock.method(localModel, 'doStream', async () => {
    const toolCall = first;
    first = false;
    const parts: StreamPart[] = toolCall
      ? [
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolName: 'tools.read', toolCallId: 'bad', input: '{"path":"unknown"}' },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'test' },
            usage: {
              inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ]
      : [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'txt-1' },
          { type: 'text-delta', id: 'txt-1', delta: 'finished' },
          { type: 'text-end', id: 'txt-1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'test' },
            usage: {
              inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ];
    return makeModelStream(parts);
  });

  const result = await runAgent({ cwd: tmpdir(), prompt: 'Invalid call test', maxSteps: 2 });
  assert.equal(result.totalToolCalls, 0);
  assert.equal(result.innerHelperCalls.read, 0);
  assert.equal(requestedCalls(result), 1);
});

test('messages input passes multi-turn history alongside instructions and rejects embedded system role', async (t) => {
  // 校验直接传入多轮 messages 时，instructions 作为首条 system 发送，历史消息按序透传
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    assert.deepEqual(
      request.prompt.map((m) => m.role),
      ['system', 'user', 'assistant', 'user']
    );
    assert.match(JSON.stringify(request.prompt[0]), /<cwd>/);
    assert.match(JSON.stringify(request.prompt[1]), /first question/);
    assert.match(JSON.stringify(request.prompt[3]), /follow up/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'txt-1' },
      { type: 'text-delta', id: 'txt-1', delta: 'ok' },
      { type: 'text-end', id: 'txt-1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      },
    ]);
  });

  const result = await runAgent({
    cwd: tmpdir(),
    maxSteps: 1,
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'follow up' },
    ],
  });
  assert.equal(result.finalText, 'ok');
  assert.equal(result.stepCount, 1);

  // 校验默认 allowSystemInMessages=false 会拦截混入 messages 的 system 角色
  await assert.rejects(
    runAgent({
      cwd: tmpdir(),
      maxSteps: 1,
      messages: [
        { role: 'system', content: 'override' },
        { role: 'user', content: 'hi' },
      ],
    }),
    /System messages are not allowed/
  );
});

test('ConsoleStreamConsumer streams text to stdout and all process events to stderr via onChunk', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-stream-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const code = 'return 42';
  const inputJson = JSON.stringify({ reason: 'build', code });
  let round = 0;

  // 模拟包含思考增量、工具入参增量、工具调用与正文增量的完整两轮流式响应
  t.mock.method(localModel, 'doStream', async () => {
    const first = round++ === 0;
    const parts: StreamPart[] = first
      ? [
          { type: 'stream-start', warnings: [] },
          { type: 'reasoning-start', id: 'r-1' },
          { type: 'reasoning-delta', id: 'r-1', delta: 'think ' },
          { type: 'reasoning-delta', id: 'r-1', delta: 'hard' },
          { type: 'reasoning-end', id: 'r-1' },
          { type: 'tool-input-start', id: 'call-1', toolName: 'run_js' },
          { type: 'tool-input-delta', id: 'call-1', delta: inputJson.slice(0, 8) },
          { type: 'tool-input-delta', id: 'call-1', delta: inputJson.slice(8) },
          { type: 'tool-input-end', id: 'call-1' },
          { type: 'tool-call', toolName: 'run_js', toolCallId: 'call-1', input: inputJson },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 0, reasoning: 2 },
            },
          },
        ]
      : [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't-1' },
          { type: 'text-delta', id: 't-1', delta: 'answer: ' },
          { type: 'text-delta', id: 't-1', delta: '42' },
          { type: 'text-end', id: 't-1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 6, noCache: 6, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          },
        ];
    return makeModelStream(parts);
  });

  // 同时验证 ConsoleStreamConsumer 的 stdout/stderr 分流与自定义 StreamConsumer 接口适配
  let out = '';
  let err = '';
  const seenTypes: string[] = [];
  let flushed = false;
  const consoleConsumer = new ConsoleStreamConsumer({
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
  });

  const result = await runAgent({
    cwd,
    prompt: 'Compute 42',
    maxSteps: 2,
    streamConsumer: {
      consume(chunk: StreamChunk) {
        seenTypes.push(chunk.type);
        consoleConsumer.consume(chunk);
      },
      flush() {
        flushed = true;
        consoleConsumer.flush();
      },
    },
  });

  assert.equal(result.finalText, 'answer: 42');
  assert.equal(consoleConsumer.hasTextOutput, true);
  assert.equal(flushed, true);
  assert.deepEqual(
    result.steps.map((s) => s.stepNumber),
    [0, 1]
  );
  assert.equal(out, 'answer: 42\n');
  assert.match(err, /\[stream\] start/);
  assert.match(err, /\[step 1\] start/);
  assert.match(err, /\[reasoning\]\nthink hard\n/);
  assert.match(err, /\[tool-input:run_js\] \{"reason":"build","code":"return 42"\}\n/);
  assert.match(err, /\[tool-call\] run_js/);
  assert.match(err, /\[tool-result\] run_js => Exit code: 0/);
  assert.match(err, /\[text\]/);
  assert.match(err, /\[step 2\] finish reason=stop/);
  assert.match(err, /\[stream\] finish reason=stop/);
  assert.ok(seenTypes.indexOf('tool-call') < seenTypes.indexOf('tool-result'));
  assert.ok(seenTypes.indexOf('tool-result') < seenTypes.indexOf('finish-step'));
  assert.ok(seenTypes.includes('reasoning-delta'));
  assert.ok(seenTypes.includes('tool-input-delta'));
  assert.ok(seenTypes.includes('text-delta'));
});

test('AgentLoop does not mutate caller messages and stops cleanly at maxSteps', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-loop-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  // 模拟每轮都持续触发 run_js，验证显式 AgentLoop 严格在 maxSteps 处终止且不篡改调用方入参数组
  let calls = 0;
  t.mock.method(localModel, 'doStream', async () => {
    calls++;
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      {
        type: 'tool-call',
        toolName: 'run_js',
        toolCallId: `call-${calls}`,
        input: JSON.stringify({ reason: 'explore', code: `return ${calls}` }),
      },
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
        usage: {
          inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 2, text: 0, reasoning: 2 },
        },
      },
    ]);
  });

  const inputMessages = [{ role: 'user' as const, content: 'keep running' }];
  const result = await runAgent({ cwd, messages: inputMessages, maxSteps: 2 });

  assert.equal(calls, 2);
  assert.equal(result.stepCount, 2);
  assert.equal(result.totalToolCalls, 2);
  assert.equal(result.finalFinishReason, 'tool-calls');
  assert.deepEqual(
    result.steps.map((s) => s.stepNumber),
    [0, 1]
  );
  assert.equal(inputMessages.length, 1);
});

test('event, context, producer, and consumer layers compose cleanly through contracts without sandbox', async (t) => {
  // 直接组合四层实现（不经过 runAgent/QuickJS），验证事件源、SnippetContext、生产循环与消费端完全解耦
  let round = 0;
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const first = round++ === 0;
    if (!first) {
      assert.match(JSON.stringify(request.prompt.at(-1)), /pong:hello/);
    }
    const parts: StreamPart[] = first
      ? [
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolName: 'ping', toolCallId: 'c1', input: '{"msg":"hello"}' },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 0, reasoning: 1 },
            },
          },
        ]
      : [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'all good' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          },
        ];
    return makeModelStream(parts);
  });

  const { tool } = await import('ai');
  const { z } = await import('zod');

  const bus = new InMemoryEventBus();
  const context = new SnippetContext({
    instructions: 'You are a test assistant.',
    tools: {
      ping: tool({
        description: 'ping tool',
        inputSchema: z.object({ msg: z.string() }),
      }),
    },
  });
  const detach = context.attach(bus);

  await bus.emit({
    type: 'user.message',
    source: 'user',
    timestamp: Date.now(),
    payload: { messages: normalizePromptInput({ prompt: 'say hello' }) },
  });

  const consumer = new ToolCallConsumer({
    execute: ({ input }) => {
      const { msg } = input as { msg: string };
      return { output: `pong:${msg}`, innerCalls: { ping: 1 } };
    },
    emitter: bus,
  });

  const producer = new AiSdkAgentProducer({
    model: localModel,
    modelName: 'mock-model',
    cwd: tmpdir(),
    maxSteps: 3,
    initialInnerHelperCalls: { ping: 0 },
  });

  const result = await producer.produce(context, consumer, bus);
  detach();

  assert.equal(result.finalText, 'all good');
  assert.equal(result.stepCount, 2);
  assert.equal(result.totalToolCalls, 1);
  assert.equal(result.innerHelperCalls.ping, 1);
  assert.deepEqual(
    context.getSnippets().map((s) => s.id),
    ['instruction:base', 'message:1', 'turn:0', 'turn:1']
  );
  assert.deepEqual(
    context.getMessages().map((m) => m.role),
    ['user', 'assistant', 'tool', 'assistant']
  );
  assert.deepEqual(
    bus.getHistory().map((e) => e.type),
    ['user.message', 'tool.completed', 'model.step.completed', 'model.step.completed', 'run.completed']
  );
});

test('runAgent supports standalone SkillFeature via generic snippet events and domain tools', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-skill-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const activateCode = 'return await tools.call("skill__activate", { name: "security-audit" })';
  const deactivateCode = 'return await tools.call("skill__deactivate", { name: "security-audit" })';
  let round = 0;
  let round0SystemText = '';
  let round1PromptPrefixJson = '';

  // 验证 3 轮闭环：第 0 轮仅见预装 Skill 与目录 -> 第 1 轮激活追加正文且前缀不变 -> 第 2 轮卸载保前缀缓存并在队尾追加 removed diff
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const step = round++;
    const sysText = String(request.prompt[0]?.content ?? '');

    if (step === 0) {
      round0SystemText = sysText;
      assert.match(sysText, /<skill name="coding-style"/);
      assert.match(sysText, /<skills>[\s\S]*security-audit: Inspect security risks[\s\S]*<\/skills>/);
      assert.match(sysText, /skill__activate/);
      assert.doesNotMatch(sysText, /SECRET_AUDIT_CHECKLIST/);
    } else if (step === 1) {
      assert.equal(sysText, round0SystemText);
      round1PromptPrefixJson = JSON.stringify(request.prompt);
      const lastContent = request.prompt.at(-1)?.content;
      const lastText = Array.isArray(lastContent)
        ? lastContent.map((part) => ('text' in part ? part.text : '')).join('')
        : String(lastContent ?? '');
      assert.match(lastText, /<skill name="security-audit"/);
      assert.match(lastText, /SECRET_AUDIT_CHECKLIST/);
    } else {
      assert.equal(sysText, round0SystemText);
      // 冻结前缀必须 100% 保持第 1 轮的全部前置消息不变（零 KV Cache 击穿），仅在尾端追加 removed 语义 diff
      const round1Len = (JSON.parse(round1PromptPrefixJson) as unknown[]).length;
      assert.equal(JSON.stringify(request.prompt.slice(0, round1Len)), round1PromptPrefixJson);
      const tailContent = request.prompt.at(-1)?.content;
      const tailText = Array.isArray(tailContent)
        ? tailContent.map((part) => ('text' in part ? part.text : '')).join('')
        : String(tailContent ?? '');
      assert.match(tailText, /<context_update action="removed" id="skill:security-audit" tag="skill">/);
    }

    const parts: StreamPart[] =
      step === 0
        ? [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolName: 'run_js',
              toolCallId: 's1',
              input: JSON.stringify({ reason: 'explore', code: activateCode }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage: {
                inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 2, text: 0, reasoning: 2 },
              },
            },
          ]
        : step === 1
          ? [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolName: 'run_js',
                toolCallId: 's2',
                input: JSON.stringify({ reason: 'build', code: deactivateCode }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage: {
                  inputTokens: { total: 8, noCache: 3, cacheRead: 5, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 0, reasoning: 2 },
                },
              },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'audited' },
              { type: 'text-end', id: 't1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 7, noCache: 2, cacheRead: 5, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              },
            ];
    return makeModelStream(parts);
  });

  const bus = new InMemoryEventBus();
  const skillFeature = createSkillFeature([
    {
      name: 'coding-style',
      description: 'Style rule',
      content: 'Always comment functions.',
      alwaysActive: true,
    },
    {
      name: 'security-audit',
      description: 'Inspect security risks',
      content: 'SECRET_AUDIT_CHECKLIST: check auth and inputs.',
    },
  ]);
  const result = await runAgent({
    cwd,
    prompt: 'Audit this repo.',
    maxSteps: 3,
    eventBus: bus,
    features: [skillFeature],
  });

  assert.equal(result.finalText, 'audited');
  assert.equal(result.innerHelperCalls.call_tool, 2);
  assert.deepEqual(
    bus.getHistory().map((e) => e.type),
    [
      'snippet.upserted',
      'snippet.upserted',
      'user.message',
      'snippet.upserted',
      'tool.completed',
      'model.step.completed',
      'snippet.removed',
      'tool.completed',
      'model.step.completed',
      'model.step.completed',
      'run.completed',
    ]
  );
});

test('clampThinkingBudget reserves answer room when budget meets or exceeds maxTokens', () => {
  assert.equal(clampThinkingBudget(12288, undefined), 12288);
  assert.equal(clampThinkingBudget(12288, 24576), 12288);
  assert.equal(clampThinkingBudget(20480, 20480), 16384);
  assert.equal(clampThinkingBudget(4096, 2048), 1024);
});

test('run_js enforces enum reason (explore|fix|build) and records full trajectory in events and metrics', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-reason-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const bus = new InMemoryEventBus();
  let round = 0;

  // 模拟 4 轮推理：explore -> 非法枚举(被 SDK 拦截不执行) -> fix -> build -> 收敛
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const step = round++;
    if (step === 0) {
      // 校验下发给模型的 run_js Schema 强制要求 reason 枚举且系统提示词包含三态定义
      const runJsTool = request.tools?.find((item) => item.name === 'run_js');
      assert.ok(runJsTool && 'inputSchema' in runJsTool);
      const schema = runJsTool.inputSchema as {
        required?: string[];
        properties?: Record<string, { enum?: string[] }>;
      };
      assert.ok(schema.required?.includes('reason'));
      assert.ok(schema.required?.includes('code'));
      assert.deepEqual(schema.properties?.reason?.enum, ['explore', 'fix', 'build']);
      const sysText = String(request.prompt[0]?.content ?? '');
      assert.match(sysText, /"explore"/);
      assert.match(sysText, /"fix"/);
      assert.match(sysText, /"build"/);
    }

    const callsByStep: Array<{ id: string; input: Record<string, unknown> } | null> = [
      { id: 'c0', input: { reason: 'explore', code: 'return "inspect"' } },
      { id: 'c-bad', input: { reason: 'guess', code: 'return "should-not-run"' } },
      { id: 'c1', input: { reason: 'fix', code: 'return "patched"' } },
      { id: 'c2', input: { reason: 'build', code: 'return "shipped"' } },
      null,
    ];
    const current = callsByStep[step] ?? null;
    if (current) {
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolName: 'run_js',
          toolCallId: current.id,
          input: JSON.stringify(current.input),
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 4, text: 0, reasoning: 4 },
          },
        },
      ]);
    }

    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't-final' },
      { type: 'text-delta', id: 't-final', delta: 'done' },
      { type: 'text-end', id: 't-final' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 12, noCache: 2, cacheRead: 10, cacheWrite: 0 },
          outputTokens: { total: 2, text: 2, reasoning: 0 },
        },
      },
    ]);
  });

  const result = await runAgent({
    cwd,
    prompt: 'Test reason trajectory',
    maxSteps: 6,
    eventBus: bus,
    compaction: { enabled: false },
  });

  assert.equal(result.finalText, 'done');
  assert.equal(result.totalToolCalls, 3);
  assert.deepEqual(
    result.toolCalls.map((call) => call.reason),
    ['explore', 'fix', 'build']
  );

  const completedReasons = bus
    .getHistory()
    .filter((event) => event.type === 'tool.completed')
    .map((event) => event.payload.record.reason);
  assert.deepEqual(completedReasons, ['explore', 'fix', 'build']);
});

test('Code-Mode forbids parallel run_js calls in prompt and rejects extra run_js calls in the same step', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-no-parallel-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const bus = new InMemoryEventBus();
  let round = 0;

  // 模拟第 0 轮模型无视协议标记并发发出 2 次 run_js，第 1 轮改为单次 run_js，第 2 轮收敛
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const step = round++;
    if (step === 0) {
      const sysText = String(request.prompt[0]?.content ?? '');
      assert.match(sysText, /AT MOST ONE `run_js` tool call per turn/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolName: 'run_js',
          toolCallId: 'c-first',
          input: JSON.stringify({
            reason: 'build',
            code: 'await tools.write({ path: "first.txt", content: "ok" }); return "first-ran"',
          }),
        },
        {
          type: 'tool-call',
          toolName: 'run_js',
          toolCallId: 'c-second',
          input: JSON.stringify({
            reason: 'build',
            code: 'await tools.write({ path: "second.txt", content: "should-not-exist" }); return "second-ran"',
          }),
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 4, text: 0, reasoning: 4 },
          },
        },
      ]);
    }

    if (step === 1) {
      // 校验第 0 轮两个 tool_call_id 均收到对应 tool-result，且第 2 个明确提示被拒绝
      const serialized = JSON.stringify(request.prompt);
      assert.match(serialized, /first-ran/);
      assert.ok(serialized.includes(PARALLEL_RUN_JS_REJECTED_MESSAGE));
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolName: 'run_js',
          toolCallId: 'c-next-step',
          input: JSON.stringify({
            reason: 'build',
            code: 'await tools.write({ path: "step1.txt", content: "ok" }); return "step1-ran"',
          }),
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 12, noCache: 2, cacheRead: 10, cacheWrite: 0 },
            outputTokens: { total: 3, text: 0, reasoning: 3 },
          },
        },
      ]);
    }

    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't-done' },
      { type: 'text-delta', id: 't-done', delta: 'single-call-ok' },
      { type: 'text-end', id: 't-done' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 14, noCache: 2, cacheRead: 12, cacheWrite: 0 },
          outputTokens: { total: 2, text: 2, reasoning: 0 },
        },
      },
    ]);
  });

  const result = await runAgent({
    cwd,
    prompt: 'Verify single run_js per step',
    maxSteps: 4,
    eventBus: bus,
    compaction: { enabled: false },
  });

  assert.equal(result.finalText, 'single-call-ok');
  assert.equal(existsSync(join(cwd, 'first.txt')), true);
  assert.equal(existsSync(join(cwd, 'second.txt')), false);
  assert.equal(existsSync(join(cwd, 'step1.txt')), true);
  assert.equal(result.totalToolCalls, 3);
  assert.equal(result.toolErrors, 1);
  assert.deepEqual(
    result.toolCalls.map((c) => ({ step: c.step, ok: c.ok, error: c.error })),
    [
      { step: 0, ok: true, error: undefined },
      { step: 0, ok: false, error: 'Parallel run_js calls are disabled' },
      { step: 1, ok: true, error: undefined },
    ]
  );
});
