import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Container, stripTerminalSequences, type TUI } from '@earendil-works/pi-tui';
import { countChecklistStatuses, type ChecklistItem } from '../src/features/checklist/index.ts';
import { ChecklistPanel } from '../src/tui/checklist-panel.ts';
import { PiTuiStreamConsumer } from '../src/tui/stream-consumer.ts';

test('PiTuiStreamConsumer renders reasoning, run_js tool cards, and streaming Chinese Markdown', () => {
  const transcript = new Container();
  const statuses: string[] = [];
  let renderCalls = 0;

  const mockTui = {
    requestRender() {
      renderCalls++;
    },
  } as unknown as TUI;

  const consumer = new PiTuiStreamConsumer({
    tui: mockTui,
    transcript,
    onStatus: (msg) => statuses.push(msg),
  });

  // 1. 思考流 + run_js 工具调用与成功结果 + 中文流式 Markdown 回复
  consumer.consume({ type: 'start' });
  consumer.consume({ type: 'reasoning-delta', id: 'r1', text: '先检查测试脚本' });
  consumer.consume({ type: 'reasoning-end', id: 'r1' });
  consumer.consume({
    type: 'tool-call',
    toolCallId: 'tc-1',
    toolName: 'run_js',
    input: { reason: 'explore', code: 'return await tools.bash({ command: "node skills/test/test.ts" })' },
  });
  consumer.consume({
    type: 'tool-result',
    toolCallId: 'tc-1',
    toolName: 'run_js',
    input: { reason: 'explore', code: 'return await tools.bash({ command: "node skills/test/test.ts" })' },
    output: 'Exit code: 0\n\nHello World',
  });
  consumer.consume({ type: 'text-delta', id: 't1', text: '## 执行结果\n\n输出为 **' });
  consumer.consume({ type: 'text-delta', id: 't1', text: 'Hello World**，你好！' });
  consumer.consume({ type: 'text-end', id: 't1' });

  const rendered = stripTerminalSequences(transcript.render(80).join('\n'));
  assert.equal(consumer.hasTextOutput, true);
  assert.ok(renderCalls >= 5);
  assert.match(rendered, /先检查测试脚本/);
  assert.match(rendered, /✓ run_js \[explore\]/);
  assert.match(rendered, /Hello World/);
  assert.match(rendered, /执行结果/);
  assert.match(rendered, /你好！/);
  assert.deepEqual(statuses, ['Thinking...', 'Reasoning...', 'Running run_js...', 'Thinking...', 'Responding...']);
});

test('PiTuiStreamConsumer marks non-zero exit code tool cards as failed and supports fallback text', () => {
  const transcript = new Container();
  const mockTui = { requestRender() {} } as unknown as TUI;
  const consumer = new PiTuiStreamConsumer({ tui: mockTui, transcript });

  consumer.consume({ type: 'start' });
  consumer.consume({
    type: 'tool-call',
    toolCallId: 'tc-err',
    toolName: 'run_js',
    input: { reason: 'fix', code: 'throw new Error("boom")' },
  });
  consumer.consume({
    type: 'tool-result',
    toolCallId: 'tc-err',
    toolName: 'run_js',
    input: { reason: 'fix', code: 'throw new Error("boom")' },
    output: 'Exit code: 1\n\nError: boom',
  });
  consumer.renderFallbackText('脚本执行失败。');

  const rendered = stripTerminalSequences(transcript.render(80).join('\n'));
  assert.equal(consumer.hasTextOutput, false);
  assert.match(rendered, /✗ run_js \[fix\]/);
  assert.match(rendered, /Error: boom/);
  assert.match(rendered, /脚本执行失败。/);
});

test('ChecklistPanel renders Antigravity-style live checklist states and collapses cleanly when cleared', () => {
  const slot = new Container();
  let renderCalls = 0;
  const mockTui = {
    requestRender() {
      renderCalls++;
    },
  } as unknown as TUI;

  const panel = new ChecklistPanel({ tui: mockTui, slot, spinnerIntervalMs: 0 });

  // 初始无任务时高度为 0
  assert.deepEqual(slot.render(80), []);

  const inFlight: ChecklistItem[] = [
    { title: 'Update core contracts', status: 'done' },
    { title: 'Build ChecklistPanel', status: 'in_progress' },
    { title: 'Commit and sync', status: 'pending' },
    { title: 'Optional cleanup', status: 'skipped' },
    { title: 'Lint check', status: 'failed' },
  ];
  panel.update(inFlight, countChecklistStatuses(inFlight));

  const renderedLines = slot.render(80);
  // 卡片每一行背景色均不能被行内样式的 \x1b[0m 提前冲断（仅允许行尾最终重置）
  for (const line of renderedLines.slice(1)) {
    assert.ok(line.startsWith('\x1b[48;5;235m'), `expected card background start on line: ${line}`);
    assert.equal(line.slice(0, -4).includes('\x1b[0m'), false, `unexpected mid-line reset in: ${line}`);
  }

  const activeText = stripTerminalSequences(renderedLines.join('\n'));
  assert.match(activeText, /Checklist · 1\/5/);
  assert.match(activeText, /✓\s+Update core contracts/);
  assert.match(activeText, /⠋\s+Build ChecklistPanel/);
  assert.match(activeText, /○\s+Commit and sync/);
  assert.match(activeText, /⊘\s+Optional cleanup/);
  assert.match(activeText, /✗\s+Lint check/);
  assert.ok(renderCalls >= 1);

  // 部分完成但大循环已收口时展示 closed 标题，全部完成时展示 done 标题，清空后完全隐藏
  const partialClosed: ChecklistItem[] = [
    { title: 'Update core contracts', status: 'done' },
    { title: 'Unfinished item', status: 'skipped' },
  ];
  panel.update(partialClosed, countChecklistStatuses(partialClosed), true);
  assert.match(stripTerminalSequences(slot.render(80).join('\n')), /Checklist · 1\/2 · closed/);

  const allDone: ChecklistItem[] = [
    { title: 'Update core contracts', status: 'done' },
    { title: 'Build ChecklistPanel', status: 'done' },
  ];
  panel.update(allDone, countChecklistStatuses(allDone), true);
  const doneText = stripTerminalSequences(slot.render(80).join('\n'));
  assert.match(doneText, /✓ Checklist · 2\/2 done/);

  panel.clear();
  panel.dispose();
  assert.deepEqual(slot.render(80), []);
});
