import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentSession } from '../src/session/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { localModel } from '../src/models/index.ts';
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

/** 构造单次摘要生成返回值，用于验证轮内自动上下文压缩后活跃清单块完整存活。 */
function makeCompactResult(text: string): DoGenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 900, noCache: 50, cacheRead: 850, cacheWrite: 0 },
      outputTokens: { total: 20, text: 20, reasoning: 0 },
    },
    warnings: [],
  };
}

test('ChecklistFeature freezes guide, appends tail updates, survives mid-run compaction, and closes cleanly on run end + next turn', async (t) => {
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
  const step2Code = `
    return await tools.call('checklist__update', {
      items: [
        { title: 'Inspect contracts', status: 'done' },
        { title: 'Implement feature', status: 'done' },
        { title: 'Run tests', status: 'done' },
      ],
    });
  `;

  let streamCall = 0;
  let round0System = '';

  // Step 0：创建清单并触发轮内自动压缩（inputTokens=850 >= 1000-200=800）
  // Step 1：验证轮内压缩后 <summary> 与活跃 <checklist> 同在，随后更新清单
  // Step 2：验证 FrozenPrefixContext 在队尾追加 <context_update>，随后全部标 done
  // Step 3：结束大循环 #1
  // Step 4（大循环 #2）：验证上一轮已闭环的清单已从 UI 与上下文清理，绝不跨轮污染
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamCall++;
    const sysText = String(request.prompt[0]?.content ?? '');

    if (idx === 0) {
      round0System = sysText;
      assert.match(sysText, /<checklist_guide>/);
      assert.match(sysText, /checklist__update/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ reason: 'explore', code: step0Code }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 850, noCache: 850, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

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
      assert.match(promptText, /MID_RUN_COMPACT_SUMMARY/);
      assert.match(promptText, /<checklist progress="0\/3">/);
      assert.match(promptText, /- \[~\] Inspect contracts/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c1', input: JSON.stringify({ reason: 'build', code: step1Code }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

    if (idx === 2) {
      assert.match(promptText, /<context_update action="updated" id="checklist:current" tag="checklist">/);
      assert.match(promptText, /- \[x\] Inspect contracts/);
      assert.match(promptText, /- \[~\] Implement feature/);
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c2', input: JSON.stringify({ reason: 'build', code: step2Code }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 150, noCache: 30, cacheRead: 120, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }

    if (idx === 3) {
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't3' },
        { type: 'text-delta', id: 't3', delta: 'all steps finished' },
        { type: 'text-end', id: 't3' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 170, noCache: 20, cacheRead: 150, cacheWrite: 0 },
            outputTokens: { total: 4, text: 4, reasoning: 0 },
          },
        },
      ]);
    }

    assert.match(promptText, /new unrelated question/);
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't4' },
      { type: 'text-delta', id: 't4', delta: 'fresh answer' },
      { type: 'text-end', id: 't4' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 190, noCache: 20, cacheRead: 170, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
      },
    ]);
  });

  t.mock.method(localModel, 'doGenerate', async () => makeCompactResult('MID_RUN_COMPACT_SUMMARY'));

  const bus = new InMemoryEventBus();
  const session = await createAgentSession({
    cwd,
    eventBus: bus,
    compaction: { enabled: true, contextWindow: 1000, reserveTokens: 200 },
    features: [checklist],
  });
  t.after(() => session.close());

  const run1 = await session.send({ prompt: 'build feature with checklist' });
  assert.equal(run1.finalText, 'all steps finished');

  // 大循环 #1 结束后：清单进入闭环态（保留最终 3/3 展示给用户，但从上下文逻辑视图卸载防跨轮残留）
  assert.equal(changes.at(-1)?.closed, true);
  assert.equal(changes.at(-1)?.counts.done, 3);
  assert.equal(await readFile(persistPath, 'utf8'), '- [x] Inspect contracts\n- [x] Implement feature\n- [x] Run tests\n');
  const snippetIdsAfterRun1 = session.context.getSnippets().map((s) => s.id);
  assert.ok(snippetIdsAfterRun1.includes(CHECKLIST_GUIDE_SNIPPET_ID));
  assert.equal(snippetIdsAfterRun1.includes(CHECKLIST_CURRENT_SNIPPET_ID), false);

  // 大循环 #2 启动时：上一轮已闭环的 UI 清单自动清空
  const run2 = await session.send({ prompt: 'new unrelated question' });
  assert.equal(run2.finalText, 'fresh answer');
  assert.equal(checklist.getItems().length, 0);
  assert.equal(changes.at(-1)?.items.length, 0);
  assert.equal(changes.at(-1)?.closed, false);
});

test('ChecklistFeature auto-closes unfinished items on run.completed so spinner never hangs after a turn ends', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-checklist-autoclose-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const changes: ChecklistChangeEvent[] = [];
  const checklist = createChecklistFeature({
    onChange: (event) => changes.push(event),
  });

  const partialCode = `
    return await tools.call('checklist__update', {
      items: [
        { title: 'Done step', status: 'done' },
        { title: 'Left spinning step', status: 'in_progress' },
        { title: 'Unstarted step', status: 'pending' },
      ],
    });
  `;

  let stepCall = 0;
  t.mock.method(localModel, 'doStream', async () => {
    const idx = stepCall++;
    if (idx === 0) {
      return makeModelStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolName: 'run_js', toolCallId: 'c0', input: JSON.stringify({ reason: 'explore', code: partialCode }) },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 0, reasoning: 5 },
          },
        },
      ]);
    }
    return makeModelStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'stopped early without closing checklist' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 60, noCache: 20, cacheRead: 40, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
      },
    ]);
  });

  const session = await createAgentSession({
    cwd,
    compaction: { enabled: false },
    features: [checklist],
  });
  t.after(() => session.close());

  await session.send({ prompt: 'demo checklist' });

  const finalState = changes.at(-1);
  assert.ok(finalState);
  assert.equal(finalState.closed, true);
  assert.equal(finalState.counts.inProgress, 0);
  assert.equal(finalState.counts.pending, 0);
  assert.deepEqual(
    finalState.items.map((item) => item.status),
    ['done', 'skipped', 'skipped']
  );
  assert.equal(
    session.context.getSnippets().some((s) => s.id === CHECKLIST_CURRENT_SNIPPET_ID),
    false
  );
});

test('checklist__update clears snippet and file when given an empty items array', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-checklist-clear-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const persistPath = join(cwd, 'tasks.md');
  const bus = new InMemoryEventBus();
  const checklist = createChecklistFeature({ persistPath });
  const detach = await checklist.attach?.(bus);
  t.after(() => detach?.());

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
