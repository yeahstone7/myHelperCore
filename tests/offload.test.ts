import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  DEFAULT_OFFLOAD_THRESHOLD_BYTES,
  offloadLargeOutput,
} from '../src/core/consumer/output-offload.ts';
import { RunJsConsumer, SINGLE_TOOL_CALL_HINT } from '../src/core/consumer/run-js.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';

async function useTempHome(t: TestContext): Promise<string> {
  const prevHome = process.env.MYHELPER_HOME;
  const home = await mkdtemp(join(tmpdir(), 'myhelper-home-'));
  process.env.MYHELPER_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MYHELPER_HOME;
    else process.env.MYHELPER_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

test('offloadLargeOutput passes outputs at or below 10 KiB through untouched without creating files', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-offload-small-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const exactLimit = 'a'.repeat(DEFAULT_OFFLOAD_THRESHOLD_BYTES);
  const res = await offloadLargeOutput({
    cwd,
    sessionTag: 'test-session',
    step: 0,
    callSeq: 1,
    output: exactLimit,
  });

  assert.equal(res.offloaded, false);
  assert.equal(res.filePath, undefined);
  assert.equal(res.text, exactLimit);
  assert.equal(res.totalBytes, DEFAULT_OFFLOAD_THRESHOLD_BYTES);
});

test('offloadLargeOutput saves full multiline output >10 KiB to global MYHELPER_HOME and returns head/tail index card', async (t) => {
  const home = await useTempHome(t);
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-offload-multi-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const rawLines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}: ${'x'.repeat(32)}`);
  const raw = rawLines.join('\n');
  assert.ok(Buffer.byteLength(raw, 'utf8') > DEFAULT_OFFLOAD_THRESHOLD_BYTES);

  const res = await offloadLargeOutput({
    cwd,
    sessionTag: 'test-session',
    step: 2,
    callSeq: 3,
    output: raw,
  });

  const expectedPath = join(home, 'tool-outputs', 'test-session', 'step-2-call-3.txt');
  assert.equal(res.offloaded, true);
  assert.equal(res.filePath, expectedPath);
  assert.equal(existsSync(join(cwd, '.myhelper')), false);
  assert.ok(Buffer.byteLength(res.text, 'utf8') < DEFAULT_OFFLOAD_THRESHOLD_BYTES);
  assert.match(res.text, /Output Index Card/);
  assert.ok(res.text.includes(`Full output saved to: ${expectedPath}`));
  assert.match(res.text, /Read this file with restraint and strictly on demand/);
  assert.match(res.text, /line-1:/);
  assert.match(res.text, /line-400:/);
  assert.match(res.text, /omitted \d+ lines/);

  // 验证落盘文件与原始输出逐字节完全一致
  const saved = await readFile(res.filePath!, 'utf8');
  assert.equal(saved, raw);
});

test('offloadLargeOutput slices giant single-line UTF-8 text cleanly without broken replacement characters', async (t) => {
  await useTempHome(t);
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-offload-utf8-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const raw = `HEAD_${'中'.repeat(5000)}_TAIL`;
  const res = await offloadLargeOutput({
    cwd,
    sessionTag: 'utf8-session',
    step: 0,
    callSeq: 1,
    output: raw,
  });

  assert.equal(res.offloaded, true);
  assert.equal(res.text.includes('\ufffd'), false);
  assert.match(res.text, /HEAD_/);
  assert.match(res.text, /_TAIL/);
  assert.ok(Buffer.byteLength(res.text, 'utf8') < 6000);

  const saved = await readFile(res.filePath!, 'utf8');
  assert.equal(saved, raw);
});

test('RunJsConsumer offloads >10 KiB (including >50 KiB) outputs losslessly and lets subsequent run_js read targeted lines', async (t) => {
  const home = await useTempHome(t);
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-runjs-offload-'));
  const bus = new InMemoryEventBus();
  const consumer = new RunJsConsumer({ cwd, emitter: bus });
  t.after(async () => {
    await consumer.close();
    await rm(cwd, { recursive: true, force: true });
  });

  // Step 0：脚本产出约 60 KiB（超过旧 50 KiB 沙箱上限与 10 KiB 落盘阈值），验证完整无损落盘 + 返回索引卡片
  consumer.beginStep(0);
  await consumer.consume({
    type: 'tool-call',
    toolCallId: 'call-big',
    toolName: 'run_js',
    input: {
      reason: 'explore',
      code: 'return Array.from({ length: 1500 }, (_, i) => `row-${i + 1}:${"z".repeat(32)}`).join("\\n")',
    },
  });
  await consumer.settleStep(0);

  const completed0 = bus.getHistory().find((e) => e.type === 'tool.completed' && e.step === 0);
  assert.ok(completed0?.type === 'tool.completed');
  const cardText = String(
    (completed0.payload.record.resultPart.output as { value?: unknown }).value ?? ''
  );
  assert.match(cardText, /Exit code: 0/);
  assert.match(cardText, /Output Index Card/);
  assert.match(cardText, /row-1:/);
  assert.match(cardText, /row-1500:/);
  assert.ok(Buffer.byteLength(cardText, 'utf8') < DEFAULT_OFFLOAD_THRESHOLD_BYTES);

  const pathMatch = cardText.match(/Full output saved to: ([^\n]+)/);
  assert.ok(pathMatch?.[1], 'expected saved output path in index card');
  const savedFilePath = pathMatch[1];
  assert.ok(savedFilePath.startsWith(join(home, 'tool-outputs')));
  assert.equal(existsSync(join(cwd, '.myhelper')), false);

  // Step 1：模拟模型按需克制读取落盘文件中间的第 750~752 行，验证中间行零丢失
  consumer.beginStep(1);
  await consumer.consume({
    type: 'tool-call',
    toolCallId: 'call-read-slice',
    toolName: 'run_js',
    input: {
      reason: 'build',
      code: `return await tools.read({ path: ${JSON.stringify(savedFilePath)}, offset: 750, limit: 3 })`,
    },
  });
  await consumer.settleStep(1);

  const completed1 = bus.getHistory().find((e) => e.type === 'tool.completed' && e.step === 1);
  assert.ok(completed1?.type === 'tool.completed');
  const sliceText = String(
    (completed1.payload.record.resultPart.output as { value?: unknown }).value ?? ''
  );
  assert.match(sliceText, /row-750:/);
  assert.match(sliceText, /row-751:/);
  assert.match(sliceText, /row-752:/);
});

test('RunJsConsumer appends SINGLE_TOOL_CALL_HINT only when a successful script invokes exactly 1 tool', async (t) => {
  await useTempHome(t);
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-runjs-hint-'));
  const bus = new InMemoryEventBus();
  const consumer = new RunJsConsumer({ cwd, emitter: bus, outputOffloadBytes: 200 });
  t.after(async () => {
    await consumer.close();
    await rm(cwd, { recursive: true, force: true });
  });

  const runStep = async (step: number, code: string): Promise<string> => {
    consumer.beginStep(step);
    await consumer.consume({
      type: 'tool-call',
      toolCallId: `call-${step}`,
      toolName: 'run_js',
      input: { reason: 'build', code },
    });
    await consumer.settleStep(step);
    const evt = bus.getHistory().find((e) => e.type === 'tool.completed' && e.step === step);
    assert.ok(evt?.type === 'tool.completed');
    return String((evt.payload.record.resultPart.output as { value?: unknown }).value ?? '');
  };

  // 0 次工具调用（纯 JS 计算）：不追加提示
  const zeroOut = await runStep(0, 'return 1 + 2');
  assert.equal(zeroOut.includes(SINGLE_TOOL_CALL_HINT), false);

  // 1 次工具调用且正常退出：追加提示
  const singleOut = await runStep(1, 'return await tools.write({ path: "a.txt", content: "hello" })');
  assert.equal(singleOut.endsWith(SINGLE_TOOL_CALL_HINT), true);

  // 2 次工具调用（同脚本串行 write + read）：不追加提示
  const multiOut = await runStep(
    2,
    'await tools.write({ path: "b.txt", content: "world" }); return await tools.read({ path: "b.txt" })'
  );
  assert.equal(multiOut.includes(SINGLE_TOOL_CALL_HINT), false);

  // 1 次工具调用后脚本报错退出（exitCode !== 0）：不追加提示
  const failedOut = await runStep(
    3,
    'await tools.read({ path: "a.txt" }); throw new Error("fail after 1 call")'
  );
  assert.equal(failedOut.includes(SINGLE_TOOL_CALL_HINT), false);

  // 1 次工具调用触发大输出落盘：返回索引卡片带提示，但磁盘原始文件保持无损不含提示
  await runStep(
    4,
    'await tools.write({ path: "big.txt", content: "x".repeat(400) }); await tools.read({ path: "a.txt" })'
  );
  const offloadedSingleOut = await runStep(5, 'return await tools.read({ path: "big.txt" })');
  assert.equal(offloadedSingleOut.endsWith(SINGLE_TOOL_CALL_HINT), true);
  const savedMatch = offloadedSingleOut.match(/Full output saved to: ([^\n]+)/);
  assert.ok(savedMatch?.[1]);
  const rawSaved = await readFile(savedMatch[1], 'utf8');
  assert.equal(rawSaved.includes(SINGLE_TOOL_CALL_HINT), false);
});
