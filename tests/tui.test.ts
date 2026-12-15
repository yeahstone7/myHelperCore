import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Container, stripTerminalSequences, type TUI } from '@earendil-works/pi-tui';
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
    input: { code: 'return await tools.bash({ command: "node skills/test/test.ts" })' },
  });
  consumer.consume({
    type: 'tool-result',
    toolCallId: 'tc-1',
    toolName: 'run_js',
    input: { code: 'return await tools.bash({ command: "node skills/test/test.ts" })' },
    output: 'Exit code: 0\n\nHello World',
  });
  consumer.consume({ type: 'text-delta', id: 't1', text: '## 执行结果\n\n输出为 **' });
  consumer.consume({ type: 'text-delta', id: 't1', text: 'Hello World**，你好！' });
  consumer.consume({ type: 'text-end', id: 't1' });

  const rendered = stripTerminalSequences(transcript.render(80).join('\n'));
  assert.equal(consumer.hasTextOutput, true);
  assert.ok(renderCalls >= 5);
  assert.match(rendered, /先检查测试脚本/);
  assert.match(rendered, /✓ run_js/);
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
    input: { code: 'throw new Error("boom")' },
  });
  consumer.consume({
    type: 'tool-result',
    toolCallId: 'tc-err',
    toolName: 'run_js',
    input: { code: 'throw new Error("boom")' },
    output: 'Exit code: 1\n\nError: boom',
  });
  consumer.renderFallbackText('脚本执行失败。');

  const rendered = stripTerminalSequences(transcript.render(80).join('\n'));
  assert.equal(consumer.hasTextOutput, false);
  assert.match(rendered, /✗ run_js/);
  assert.match(rendered, /Error: boom/);
  assert.match(rendered, /脚本执行失败。/);
});
