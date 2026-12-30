import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FrozenPrefixContext } from '../src/core/context/frozen-prefix-context.ts';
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

  const validToolWithReason = validateAgentEvent({
    type: 'tool.completed',
    source: 'consumer',
    step: 0,
    timestamp: Date.now(),
    payload: {
      record: {
        resultPart: {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'run_js',
          output: { type: 'text', value: 'ok' },
        },
        toolName: 'run_js',
        durationMs: 5,
        ok: true,
        reason: 'fix',
      },
    },
  });
  assert.equal(validToolWithReason.type, 'tool.completed');

  assert.throws(
    () =>
      validateAgentEvent({
        type: 'tool.completed',
        source: 'consumer',
        step: 0,
        timestamp: Date.now(),
        payload: {
          record: {
            resultPart: {
              type: 'tool-result',
              toolCallId: 'c2',
              toolName: 'run_js',
              output: { type: 'text', value: 'ok' },
            },
            toolName: 'run_js',
            durationMs: 5,
            ok: true,
            reason: 'invalid-reason',
          },
        },
      }),
    /invalid_value|explore|fix|build/i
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

test('FrozenPrefixContext freezes system prefix and appends semantic diffs for instruction/block changes until rebaseline', async (t) => {
  const bus = new InMemoryEventBus();
  const logical = new SnippetContext({
    instructions: 'Base v1.',
    tools: {},
  });
  const prepareSpy = t.mock.method(logical, 'prepare');
  const frozen = new FrozenPrefixContext(logical);
  const detach = frozen.attach(bus);

  // 第 0 轮：建立基线（含静态 rule:style 与用户消息）
  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: 1,
    payload: {
      id: 'rule:style',
      slot: 'instruction',
      tag: 'rule',
      attrs: { name: 'style' },
      content: 'Style v1',
    },
  });
  await bus.emit({
    type: 'user.message',
    source: 'user',
    timestamp: 2,
    payload: { messages: [{ role: 'user', content: 'round 0' }] },
  });

  const mat0 = await frozen.prepare(0);
  assert.match(mat0.instructions, /Base v1\./);
  assert.match(mat0.instructions, /Style v1/);
  assert.equal(mat0.messages.length, 1);

  // 第 0 轮期间：修改已有 instruction 块 + 新增 instruction 块 + 完成 Turn 0
  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: 3,
    payload: {
      id: 'rule:style',
      slot: 'instruction',
      tag: 'rule',
      attrs: { name: 'style' },
      content: 'Style v2 updated',
    },
  });
  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: 4,
    payload: {
      id: 'rule:security',
      slot: 'instruction',
      tag: 'rule',
      content: 'Never leak secrets.',
    },
  });
  await bus.emit({
    type: 'model.step.completed',
    source: 'producer',
    step: 0,
    timestamp: 5,
    payload: {
      responseMessages: [{ role: 'assistant', content: 'done step 0' }],
      finishReason: 'tool-calls',
      text: 'done step 0',
      usage: {
        inputTokens: 10,
        inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokens: 3,
        outputTokenDetails: { textTokens: 3, reasoningTokens: 0 },
        totalTokens: 13,
      },
      toolCallNames: ['run_js'],
    },
  });

  // 第 1 轮：instructions 严格冻结一字不变；turn:0 先落地，随后紧跟单条 <context_update> diff
  const mat1 = await frozen.prepare(1);
  assert.equal(mat1.instructions, mat0.instructions);
  assert.deepEqual(mat1.messages.slice(0, 1), mat0.messages);
  assert.deepEqual(
    mat1.messages.map((m) => m.role),
    ['user', 'assistant', 'user']
  );
  const diff1 = String(mat1.messages[2]?.content);
  assert.match(diff1, /<context_update action="updated" id="rule:style" tag="rule">[\s\S]*Style v2 updated/);
  assert.match(diff1, /<context_update action="added" id="rule:security" tag="rule">[\s\S]*Never leak secrets\./);

  // 第 2 轮无变更（重复发相同内容）：应零新增消息，避免浪费 Token
  await bus.emit({
    type: 'snippet.upserted',
    source: 'feature',
    timestamp: 6,
    payload: {
      id: 'rule:style',
      slot: 'instruction',
      tag: 'rule',
      attrs: { name: 'style' },
      content: 'Style v2 updated',
    },
  });
  const mat2 = await frozen.prepare(2);
  assert.equal(mat2.instructions, mat0.instructions);
  assert.deepEqual(mat2.messages, mat1.messages);

  // 第 3 轮删除 rule:security：冻结前缀仍然纹丝不动，尾端追加 removed diff，但逻辑视图已彻底移除
  await bus.emit({
    type: 'snippet.removed',
    source: 'feature',
    timestamp: 7,
    payload: { id: 'rule:security' },
  });
  const mat3 = await frozen.prepare(3);
  assert.equal(mat3.instructions, mat0.instructions);
  assert.deepEqual(mat3.messages.slice(0, mat2.messages.length), mat2.messages);
  assert.match(
    String(mat3.messages.at(-1)?.content),
    /<context_update action="removed" id="rule:security" tag="rule">/
  );
  assert.equal(
    frozen.getSnippets().some((s) => s.id === 'rule:security'),
    false
  );

  // 第 0~3 轮期间里层全量 prepare() 仅应在首轮被调过 1 次（第 1~3 轮走轻量 beginStep，零重复渲染）
  assert.equal(prepareSpy.mock.callCount(), 1);

  // 调用 rebaseline() 压实重算：所有历史 diff 被合并压平，新前缀精确等于当前逻辑视图
  frozen.rebaseline();
  const mat4 = await frozen.prepare(4);
  assert.equal(prepareSpy.mock.callCount(), 2);
  assert.match(mat4.instructions, /Style v2 updated/);
  assert.doesNotMatch(mat4.instructions, /Style v1/);
  assert.doesNotMatch(mat4.instructions, /Never leak secrets/);
  assert.deepEqual(
    mat4.messages.map((m) => m.role),
    ['user', 'assistant']
  );

  detach();
});

test('SnippetContext updates raw instruction:base via tagless snippet.upserted and InMemoryEventBus supports custom extension validators', async () => {
  const bus = new InMemoryEventBus();
  const ctx = new SnippetContext({ instructions: 'Initial instructions.', tools: {} });
  const detach = ctx.attach(bus);

  // 无 tag 的 instruction 槽位 snippet.upserted 原地更新裸指令文本（不包 XML 标签）
  await bus.emit({
    type: 'snippet.upserted',
    source: 'system',
    timestamp: 10,
    payload: {
      id: 'instruction:base',
      slot: 'instruction',
      content: 'Hydrated historical instructions.',
    },
  });

  const material = ctx.prepare(0);
  assert.equal(material.instructions, 'Hydrated historical instructions.');
  assert.equal(ctx.getSnippets()[0]?.kind, 'instruction');

  // timeline 槽位省略 tag 时应被 Schema 严格拒绝
  await assert.rejects(
    bus.emit({
      type: 'snippet.upserted',
      source: 'feature',
      timestamp: 11,
      payload: { id: 'bad:timeline', slot: 'timeline', content: 'missing tag' },
    }),
    /Invalid/i
  );

  // 开放扩展事件：未注册前拒发，注册自定义校验器后可正常校验并派发
  await assert.rejects(
    bus.emit({
      type: 'custom.ping',
      source: 'system',
      timestamp: 12,
      payload: { seq: 1 },
    }),
    /Invalid/i
  );

  bus.registerEventValidator('custom.ping', (raw) => {
    const evt = raw as { type: 'custom.ping'; source: 'system'; timestamp: number; payload: { seq: unknown } };
    if (typeof evt.payload.seq !== 'number') {
      throw new Error('Invalid custom.ping: seq must be number');
    }
    return evt as { type: 'custom.ping'; source: 'system'; timestamp: number; payload: { seq: number } };
  });

  const received: number[] = [];
  bus.on<{ type: 'custom.ping'; source: 'system'; timestamp: number; payload: { seq: number } }>(
    'custom.ping',
    (event) => {
      received.push(event.payload.seq);
    }
  );

  await bus.emit({
    type: 'custom.ping',
    source: 'system',
    timestamp: 13,
    payload: { seq: 42 },
  });
  assert.deepEqual(received, [42]);

  await assert.rejects(
    bus.emit({
      type: 'custom.ping',
      source: 'system',
      timestamp: 14,
      payload: { seq: 'not-a-number' },
    }),
    /Invalid/i
  );

  detach();
});
