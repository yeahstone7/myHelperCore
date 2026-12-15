import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SnippetContext } from '../src/core/context/snippet-context.ts';
import type { AgentEvent } from '../src/core/contract/event.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { validateAgentEvent } from '../src/core/event/schema.ts';
import { attachFeatures } from '../src/core/shared/feature-host.ts';

test('event schema validates valid domain events and rejects malformed payloads', () => {
  const valid = validateAgentEvent({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: Date.now(),
    payload: {
      id: 'rule:code-review',
      tag: 'rule',
      attrs: { name: 'code-review', scope: 'pr' },
      content: 'Always check edge cases.',
      slot: 'timeline',
    },
  });
  assert.equal(valid.type, 'snippet.upserted');

  assert.throws(
    () =>
      validateAgentEvent({
        type: 'snippet.upserted',
        source: 'feature',
        timestamp: Date.now(),
        payload: { id: '', tag: 'rule', content: 'missing id' },
      }),
    /too_small|>=1/i
  );

  assert.throws(
    () =>
      validateAgentEvent({
        type: 'snippet.upserted',
        source: 'feature',
        timestamp: Date.now(),
        payload: { id: 'bad-tag', tag: '123-invalid', content: 'bad xml tag' },
      }),
    /Invalid|string/i
  );

  assert.throws(
    () =>
      validateAgentEvent({
        type: 'unknown.event',
        source: 'system',
        timestamp: Date.now(),
        payload: {},
      }),
    /Invalid/i
  );

  assert.throws(
    () =>
      validateAgentEvent({
        type: 'tool.completed',
        source: 'consumer',
        step: -1,
        timestamp: Date.now(),
        payload: {},
      }),
    /too_small|>=0/i
  );
});

test('InMemoryEventBus enforces await barrier order, typed filtering, unsubscribe, and history', async () => {
  const bus = new InMemoryEventBus();
  const order: string[] = [];

  bus.subscribe(async (event) => {
    await delay(15);
    order.push(`all:${event.type}`);
  });
  const unsubUpsert = bus.on('snippet.upserted', (event) => {
    order.push(`upsert:${event.payload.id}`);
  });

  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: Date.now(),
    payload: { id: 'note:a', tag: 'note', content: 'body-a' },
  });
  order.push('after-emit-1');

  unsubUpsert();
  await bus.emit({
    type: 'snippet.removed',
    source: 'feature',
    timestamp: Date.now(),
    payload: { id: 'note:a' },
  });

  assert.deepEqual(order, [
    'all:snippet.upserted',
    'upsert:note:a',
    'after-emit-1',
    'all:snippet.removed',
  ]);
  assert.deepEqual(
    bus.getHistory().map((e: AgentEvent) => e.type),
    ['snippet.upserted', 'snippet.removed']
  );
});

test('SnippetContext aggregates user, turn, and generic block snippets while preserving KV-cache prefix order', async () => {
  const bus = new InMemoryEventBus();
  const ctx = new SnippetContext({
    instructions: 'Base system instructions.',
    tools: {},
  });
  const detach = ctx.attach(bus);

  // 1. 预装静态 BlockSnippet（instruction 槽位）与初始用户消息
  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: 1,
    payload: {
      id: 'rule:style',
      slot: 'instruction',
      tag: 'rule',
      attrs: { name: 'static-style', note: 'quote "safe"' },
      content: 'Use JSDoc.',
    },
  });
  await bus.emit({
    type: 'user.message',
    source: 'user',
    timestamp: 2,
    payload: { messages: [{ role: 'user', content: 'start task' }] },
  });

  // 2. 第 0 轮领料：静态 BlockSnippet 已在 instructions 中，时间线只有初始 user 消息
  const mat0 = ctx.prepare(0);
  assert.match(mat0.instructions, /Base system instructions\./);
  assert.match(
    mat0.instructions,
    /<rule name="static-style" note="quote &quot;safe&quot;">\nUse JSDoc\.\n<\/rule>/
  );
  assert.deepEqual(
    mat0.messages.map((m) => m.role),
    ['user']
  );

  // 3. 第 0 轮执行期间：先触发动态 BlockSnippet（timeline 槽位），再完成工具与模型本步
  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: 3,
    payload: {
      id: 'memo:audit',
      slot: 'timeline',
      tag: 'memo',
      attrs: { topic: 'security' },
      content: 'Check auth boundaries.',
    },
  });
  await bus.emit({
    type: 'tool.completed',
    source: 'consumer',
    step: 0,
    timestamp: 4,
    payload: {
      record: {
        resultPart: {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'run_js',
          output: { type: 'text', value: 'loaded memo' },
        },
        toolName: 'run_js',
        durationMs: 12,
        ok: true,
      },
    },
  });
  await bus.emit({
    type: 'model.step.completed',
    source: 'producer',
    step: 0,
    timestamp: 5,
    payload: {
      responseMessages: [{ role: 'assistant', content: 'calling tool' }],
      finishReason: 'tool-calls',
      text: '',
      usage: {
        inputTokens: 10,
        inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokens: 5,
        outputTokenDetails: { textTokens: 5, reasoningTokens: 0 },
        totalTokens: 15,
      },
      toolCallNames: ['run_js'],
    },
  });

  // 4. 第 1 轮领料：instructions 前缀纹丝未动（保 KV Cache），动态 Block 落在 Turn 0 之后
  const mat1 = ctx.prepare(1);
  assert.equal(mat1.instructions, mat0.instructions);
  assert.deepEqual(
    ctx.getSnippets().map((s) => s.id),
    ['instruction:base', 'rule:style', 'message:1', 'turn:0', 'memo:audit']
  );
  assert.deepEqual(
    mat1.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'user']
  );
  assert.match(String(mat1.messages[3]?.content), /<memo topic="security">\nCheck auth boundaries\.\n<\/memo>/);

  // 5. 移除动态 BlockSnippet 后，第 2 轮不再渲染该单元
  await bus.emit({
    type: 'snippet.removed',
    source: 'feature',
    timestamp: 6,
    payload: { id: 'memo:audit' },
  });
  const mat2 = ctx.prepare(2);
  assert.deepEqual(
    ctx.getSnippets().map((s) => s.id),
    ['instruction:base', 'rule:style', 'message:1', 'turn:0']
  );
  assert.deepEqual(
    mat2.messages.map((m) => m.role),
    ['user', 'assistant', 'tool']
  );

  detach();
});

test('attachFeatures detaches in LIFO order and rolls back on partial attach failure', async () => {
  const bus = new InMemoryEventBus();
  const events: string[] = [];

  const detach = await attachFeatures(
    [
      { name: 'f1', attach: () => () => events.push('detach:f1') },
      { name: 'f2', attach: () => () => events.push('detach:f2') },
    ],
    bus
  );
  detach();
  assert.deepEqual(events, ['detach:f2', 'detach:f1']);

  events.length = 0;
  await assert.rejects(
    attachFeatures(
      [
        { name: 'f1', attach: () => () => events.push('rollback:f1') },
        {
          name: 'f2',
          attach: () => {
            throw new Error('attach boom');
          },
        },
      ],
      bus
    ),
    /attach boom/
  );
  assert.deepEqual(events, ['rollback:f1']);
});
