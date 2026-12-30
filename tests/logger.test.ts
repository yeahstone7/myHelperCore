import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAgentSession } from '../src/session/index.ts';
import type { AgentEvent } from '../src/core/contract/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { localModel } from '../src/models/index.ts';
import { createJsonlLoggerFeature } from '../src/features/logger/index.ts';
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

test('createJsonlLoggerFeature persists full ordered AgentEvent stream to global MYHELPER_HOME/logs/*.jsonl', async (t) => {
  const prevHome = process.env.MYHELPER_HOME;
  const home = await mkdtemp(path.join(tmpdir(), 'myhelper-home-'));
  const cwd = await mkdtemp(path.join(tmpdir(), 'myhelper-logger-'));
  process.env.MYHELPER_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MYHELPER_HOME;
    else process.env.MYHELPER_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  const code = 'return await tools.call("skill__activate", { name: "demo" })';
  let step = 0;

  t.mock.method(localModel, 'doStream', async () => {
    const first = step++ === 0;
    const parts: StreamPart[] = first
      ? [
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolName: 'run_js', toolCallId: 'log-c1', input: JSON.stringify({ reason: 'explore', code }) },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 0, reasoning: 2 },
            },
          },
        ]
      : [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'logged ok' },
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
  const logger = createJsonlLoggerFeature({ cwd });
  const skillFeature = createSkillFeature([
    { name: 'demo', description: 'Demo skill', content: 'Demo body' },
  ]);

  assert.ok(logger.filePath.startsWith(path.join(home, 'logs')));
  assert.ok(logger.filePath.endsWith('.jsonl'));
  assert.equal(existsSync(path.join(cwd, '.myhelper')), false);

  const session = await createAgentSession({
    cwd,
    maxSteps: 2,
    eventBus: bus,
    features: [logger, skillFeature],
  });

  const result = await session.send({ prompt: 'test jsonl logging' });
  await session.close();

  assert.equal(result.finalText, 'logged ok');

  // 逐行解析落盘的 JSONL，校验条数与事件类型顺序与 EventBus 历史完全一致
  const raw = await readFile(logger.filePath, 'utf8');
  const lines = raw.trim().split('\n');
  const parsed = lines.map((line) => JSON.parse(line) as AgentEvent);

  assert.deepEqual(
    parsed.map((e) => e.type),
    bus.getHistory().map((e) => e.type)
  );
  assert.deepEqual(
    parsed.map((e) => e.type),
    [
      'snippet.upserted',
      'session.started',
      'user.message',
      'snippet.upserted',
      'tool.completed',
      'model.step.completed',
      'model.step.completed',
      'run.completed',
      'session.ended',
    ]
  );

  const started = parsed.find((e) => e.type === 'session.started');
  assert.ok(started && started.type === 'session.started');
  assert.equal(started.payload.cwd, cwd);
  assert.match(started.payload.instructions, /run_js/);

  const toolDone = parsed.find((e) => e.type === 'tool.completed');
  assert.ok(toolDone && toolDone.type === 'tool.completed');
  assert.equal(toolDone.payload.record.reason, 'explore');
});
