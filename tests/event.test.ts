import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SnippetContext } from '../src/context/snippet-context.ts';
import type { AgentEvent } from '../src/contract/event.ts';
import { InMemoryEventBus } from '../src/event/bus.ts';
import { validateAgentEvent } from '../src/event/schema.ts';

test('event schema validates valid domain events and rejects malformed payloads', () => {
  const valid = validateAgentEvent({
    type: 'skill.activated',
    source: 'consumer',
    timestamp: Date.now(),
    payload: {
      name: 'code-review',
      description: 'Review code carefully',
      content: 'Always check edge cases.',
      slot: 'timeline',
    },
  });
  assert.equal(valid.type, 'skill.activated');

  assert.throws(
    () =>
      validateAgentEvent({
        type: 'skill.activated',
        source: 'consumer',
        timestamp: Date.now(),
        payload: { name: '', content: 'missing name' },
      }),
    /too_small|>=1/i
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
  const unsubSkill = bus.on('skill.activated', (event) => {
    order.push(`skill:${event.payload.name}`);
  });

  await bus.emit({
    type: 'skill.activated',
    source: 'system',
    timestamp: Date.now(),
    payload: { name: 'a', content: 'body-a' },
  });
  order.push('after-emit-1');

  unsubSkill();
  await bus.emit({
    type: 'skill.deactivated',
    source: 'system',
    timestamp: Date.now(),
    payload: { name: 'a' },
  });

  assert.deepEqual(order, ['all:skill.activated', 'skill:a', 'after-emit-1', 'all:skill.deactivated']);
  assert.deepEqual(
    bus.getHistory().map((e: AgentEvent) => e.type),
    ['skill.activated', 'skill.deactivated']
  );
});

test('SnippetContext aggregates user, turn, and skill events while preserving KV-cache prefix order', async () => {
  const bus = new InMemoryEventBus();
  const ctx = new SnippetContext({
    instructions: 'Base system instructions.',
    tools: {},
  });
  const detach = ctx.attach(bus);

  // 1. 预装静态 Skill（instruction 槽位）与初始用户消息
  await bus.emit({
    type: 'skill.activated',
    source: 'system',
    timestamp: 1,
    payload: { name: 'static-style', description: 'style', content: 'Use JSDoc.', slot: 'instruction' },
  });
  await bus.emit({
    type: 'user.message',
    source: 'user',
    timestamp: 2,
    payload: { messages: [{ role: 'user', content: 'start task' }] },
  });

  // 2. 第 0 轮领料：静态 Skill 已在 instructions 中，时间线只有初始 user 消息
  const mat0 = ctx.prepare(0);
  assert.match(mat0.instructions, /Base system instructions\./);
  assert.match(mat0.instructions, /<skill name="static-style" description="style">\nUse JSDoc\.\n<\/skill>/);
  assert.deepEqual(
    mat0.messages.map((m) => m.role),
    ['user']
  );

  // 3. 第 0 轮执行期间：工具先完成并触发动态 Skill（timeline 槽位），随后模型本步完成
  await bus.emit({
    type: 'skill.activated',
    source: 'consumer',
    timestamp: 3,
    payload: { name: 'audit', description: 'audit skill', content: 'Check security.', slot: 'timeline' },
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
          output: { type: 'text', value: 'activated audit' },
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

  // 4. 第 1 轮领料：instructions 前缀纹丝未动（保 KV Cache），动态 Skill 落在 Turn 0 之后
  const mat1 = ctx.prepare(1);
  assert.equal(mat1.instructions, mat0.instructions);
  assert.deepEqual(
    ctx.getSnippets().map((s) => s.id),
    ['instruction:base', 'skill:static-style', 'message:1', 'turn:0', 'skill:audit']
  );
  assert.deepEqual(
    mat1.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'user']
  );
  assert.match(String(mat1.messages[3]?.content), /<skill name="audit"/);

  // 5. 卸载动态 Skill 后，第 2 轮不再渲染该 SkillSnippet
  await bus.emit({
    type: 'skill.deactivated',
    source: 'consumer',
    timestamp: 6,
    payload: { name: 'audit' },
  });
  const mat2 = ctx.prepare(2);
  assert.deepEqual(
    ctx.getSnippets().map((s) => s.id),
    ['instruction:base', 'skill:static-style', 'message:1', 'turn:0']
  );
  assert.deepEqual(
    mat2.messages.map((m) => m.role),
    ['user', 'assistant', 'tool']
  );

  detach();
});
