import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentSession } from '../src/core/agent.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { localModel } from '../src/core/shared/model.ts';
import {
  CHECKLIST_CURRENT_SNIPPET_ID,
  CHECKLIST_GUIDE_SNIPPET_ID,
  createChecklistFeature,
  type ChecklistChangeEvent,
} from '../src/features/checklist/index.ts';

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

/** 构造单次摘要生成返回值，用于验证上下文压缩后活跃清单块完整存活。 */
function makeCompactResult(text: string): DoGenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 100, noCache: 20, cacheRead: 80, cacheWrite: 0 },
      outputTokens: { total: 20, text: 20, reasoning: 0 },
    },
    warnings: [],
  };
}

test('ChecklistFeature works with zero Core changes: freezes guide, appends tail updates, persists snapshot, and survives compaction', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-checklist-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const persistPath = join(cwd, '.myhelper', 'checklist.md');
  const changes: ChecklistChangeEvent[] = [];
  const checklist = createChecklistFeature({
    persistPath,
    onChange: (event) => changes.push(event),
  });

  const step0Code = `
    return await tools.call('checklist__update', {
      items: [
        { title: 'Inspect contracts', status: 'in_progress' },
        { title: 'Implement feature', status: 'pending' },
        { title: 'Run tests', status: 'pending' },
      ],
    });
  `;
  const step1Code = `
    return await tools.call('checklist__update', {
      items: [
        { title: 'Inspect contracts', status: 'done' },
        { title: 'Implement feature', status: 'in_progress' },
        { title: 'Run tests', status: 'pending' },
      ],
    });
  `;

  let streamCall = 0;
  let round0System = '';

  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamCall++;
    const sysText = String(request.prompt[0]?.content ?? '');

    if (idx === 0) {
      round0System = sysText;
      assert.match(sysText, /<checklist_guide>/);
      assert.match(sysText, /checklist__update/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ code: step0Code }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

    // 后续每轮系统提示词必须字节级一致（保 KV Cache）
    assert.equal(sysText, round0System);

    const promptText = request.prompt
      .slice(1)
      .map((msg) =>
        Array.isArray(msg.content)
          ? msg.content.map((p) => ('text' in p ? p.text : '')).join('')
          : String(msg.content)
      )
      .join('\n');

    if (idx === 1) {
      assert.match(promptText, /<checklist progress="0\/3">/);
      assert.match(promptText, /- \[~\] Inspect contracts/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c1', input: JSON.stringify({ code: step1Code }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 70, noCache: 20, cacheRead: 50, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

    // Step 2：验证 FrozenPrefixContext 自动把第 2 次更新转为队尾 <context_update> 复述
    assert.match(promptText, /<context_update action="updated" id="checklist:current" tag="checklist">/);
    assert.match(promptText, /- \[x\] Inspect contracts/);
    assert.match(promptText, /- \[~\] Implement feature/);

    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't2' },
      { type: 'text-delta', id: 't2', delta: 'progress saved' },
      { type: 'text-end', id: 't2' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 90, noCache: 20, cacheRead: 70, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
      },
    ]);
  });

  t.mock.method(localModel, 'doGenerate', async () => makeCompactResult('COMPACT_SUMMARY'));

  const bus = new InMemoryEventBus();
  const session = await createAgentSession({
    cwd,
    eventBus: bus,
    compaction: { enabled: false },
    features: [checklist],
  });
  t.after(() => session.close());

  const run = await session.send({ prompt: 'build feature with checklist' });
  assert.equal(run.finalText, 'progress saved');
  assert.equal(changes.length, 2);
  assert.equal(changes[0]?.counts.inProgress, 1);
  assert.equal(changes[1]?.counts.done, 1);
  assert.equal(checklist.getItems()[0]?.status, 'done');

  // 验证可选本地 Markdown 快照与最新状态一致
  const savedMd = await readFile(persistPath, 'utf8');
  assert.equal(savedMd, '- [x] Inspect contracts\n- [~] Implement feature\n- [ ] Run tests\n');

  // 触发上下文压缩：旧轮次折叠为 context:summary，活跃 checklist:current 完整保留不被误删
  const compactRes = await session.compact?.();
  assert.equal(compactRes?.compacted, true);
  const snippetIdsAfterCompact = session.context.getSnippets().map((s) => s.id);
  assert.ok(snippetIdsAfterCompact.includes(CHECKLIST_GUIDE_SNIPPET_ID));
  assert.ok(snippetIdsAfterCompact.includes('context:summary'));
  assert.ok(snippetIdsAfterCompact.includes(CHECKLIST_CURRENT_SNIPPET_ID));
});

test('checklist__update clears snippet and file when given an empty items array', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-checklist-clear-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const persistPath = join(cwd, 'tasks.md');
  const bus = new InMemoryEventBus();
  const checklist = createChecklistFeature({ persistPath });
  await checklist.attach?.(bus);

  const [updateTool] = checklist.getTools?.(bus) ?? [];
  assert.ok(updateTool);

  const created = await updateTool.execute({
    items: [{ title: 'Step A', status: 'in_progress' }],
  });
  assert.deepEqual(created, {
    ok: true,
    total: 1,
    pending: 0,
    inProgress: 1,
    done: 0,
    skipped: 0,
    failed: 0,
  });

  const cleared = await updateTool.execute({ items: [] });
  assert.deepEqual(cleared, {
    ok: true,
    total: 0,
    pending: 0,
    inProgress: 0,
    done: 0,
    skipped: 0,
    failed: 0,
  });

  assert.equal(checklist.getItems().length, 0);
  assert.equal(await readFile(persistPath, 'utf8'), '');
  const removedEvent = bus.getHistory().find((e) => e.type === 'snippet.removed');
  assert.ok(removedEvent?.type === 'snippet.removed');
  assert.equal(removedEvent.payload.id, CHECKLIST_CURRENT_SNIPPET_ID);
});
