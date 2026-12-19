import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuickJsRunner } from '../src/core/consumer/sandbox/runner.ts';
import type { DomainToolSpec } from '../src/core/contract/tools.ts';

/** 为单条沙箱测试创建临时工作区与 QuickJsRunner，并注册测试结束后的自动关闭与目录清理钩子。 */
async function setup(t: TestContext, tools: DomainToolSpec[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'myhelper-qjs-test-'));
  const runner = new QuickJsRunner(dir, tools);
  t.after(async () => {
    await runner.close();
    await rm(dir, { recursive: true, force: true });
  });
  return runner;
}

test('reuses Worker thread while QuickJS globals, prototypes and output reset between scripts', async (t) => {
  const runner = await setup(t);
  const first = await runner.run('globalThis.x = 3; Array.prototype.x = 4; text("first"); return x');
  const tid = runner.threadId;
  assert.ok(tid && tid > 0);
  assert.equal(first.exitCode, 0);
  assert.equal(first.output, 'first\n3');

  const next = await runner.run(
    'return [typeof x, typeof [].x, typeof process, typeof require, typeof fetch, typeof setTimeout]'
  );
  assert.equal(next.exitCode, 0);
  assert.equal(runner.threadId, tid);
  assert.deepEqual(JSON.parse(next.output), Array(6).fill('undefined'));

  await runner.close();
  assert.equal(runner.threadId, undefined);
  await assert.rejects(runner.run('return 1'), /closed/);
});

test('FIFO scripts, persistent files and read/edit/write/bash metrics', async (t) => {
  const runner = await setup(t);
  const [a, b] = await Promise.all([
    runner.run('await tools.write({path:"note",content:"one"})'),
    runner.run(`
      await tools.edit({path:"note",edits:[{oldText:"one",newText:"two"}]})
      const [note, result] = await Promise.all([
        tools.read({path:"note"}), tools.bash({command:"cat note; exit 7"})
      ])
      return [note, result.output, result.exitCode, sha256(note)]
    `),
  ]);
  assert.equal(a.exitCode, 0);
  assert.equal(b.exitCode, 0);
  assert.equal(a.innerCalls.write, 1);
  assert.deepEqual({ ...b.innerCalls }, { edit: 1, read: 1, bash: 1 });
  assert.deepEqual(JSON.parse(b.output), [
    'two',
    'two',
    7,
    createHash('sha256').update('two').digest('hex'),
  ]);
});

test('domain discovery, errors and concurrent calls resolved out of order', async (t) => {
  const replies: number[] = [];
  const runner = await setup(t, [
    {
      name: 'demo__echo',
      namespace: 'demo',
      description: 'echo input',
      inputSchema: { type: 'object' },
      execute: async ({ n }) => {
        if (n === 1) await delay(25);
        replies.push(Number(n));
        return { n };
      },
    },
  ]);

  const result = await runner.run(`
    const [spec] = await tools.list({namespace:"demo", query:"echo"})
    const values = await Promise.all([1,2].map(n => tools.call(spec.name,{n})))
    try { await tools.call("missing") } catch (e) { return [values, e.message] }
  `);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(replies, [2, 1]);
  assert.deepEqual(JSON.parse(result.output), [[{ n: 1 }, { n: 2 }], 'Unknown tool: missing']);
  assert.deepEqual({ ...result.innerCalls }, { list_tools: 1, call_tool: 3 });
});

test('invalid input, syntax, runtime and OOM errors are contained and returned to the model', async (t) => {
  const runner = await setup(t);
  const externalDir = await mkdtemp(join(tmpdir(), 'myhelper-qjs-ext-'));
  t.after(() => rm(externalDir, { recursive: true, force: true }));
  const externalFile = join(externalDir, 'scratch.txt');
  await writeFile(externalFile, 'outside ok', 'utf8');

  // 暂不锁定工作区边界：允许直接读写 cwd 之外的绝对/相对路径
  const extRw = await runner.run(`
    const text = await tools.read({ path: ${JSON.stringify(externalFile)} });
    await tools.write({ path: ${JSON.stringify(externalFile)}, content: text + '!' });
    return await tools.read({ path: ${JSON.stringify(externalFile)} });
  `);
  assert.equal(extRw.exitCode, 0);
  assert.equal(extRw.output, 'outside ok!');
  assert.equal(await readFile(externalFile, 'utf8'), 'outside ok!');

  for (const [code, match] of [
    ['return (', /SyntaxError/],
    ['throw new Error("broken")', /broken/],
    ['await tools.write({path:"a"})', /content/],
    ['const a = []; for (let i = 0; i < 1e7; i++) a.push("x".repeat(100));', /memory/i],
  ] as const) {
    const r = await runner.run(code);
    assert.equal(r.exitCode, 1, `expected exitCode 1 for: ${code}`);
    assert.match(r.output, match);
  }
  assert.equal((await runner.run('return "alive"')).output, 'alive');

  // 验证 SyntaxError 扣除 IIFE 包装偏移，附带源码片段、^ 列定位与常见错误提示
  const midSyntax = await runner.run('const a = 1;\nconst b = (2 + 3;\nreturn b;');
  assert.equal(midSyntax.exitCode, 1);
  assert.match(midSyntax.output, /SyntaxError:.*\(line 2, col 17\)/);
  assert.match(midSyntax.output, />\s*2 \| const b = \(2 \+ 3;/);
  assert.match(midSyntax.output, /\|\s+\^/);
  assert.match(midSyntax.output, /1 \| const a = 1;/);
  assert.match(midSyntax.output, /3 \| return b;/);

  const eofSyntax = await runner.run('return (');
  assert.equal(eofSyntax.exitCode, 1);
  assert.match(eofSyntax.output, /end of script, after line 1/);
  assert.match(eofSyntax.output, />\s*1 \| return \(/);
  assert.match(eofSyntax.output, /Hint: Reached end of script/);

  const strSyntax = await runner.run('const s = "hello\nworld";\nreturn s;');
  assert.equal(strSyntax.exitCode, 1);
  assert.match(strSyntax.output, /SyntaxError:.*\(line 1, col 11\)/);
  assert.match(strSyntax.output, /Hint: Check for unescaped quotes/);

  const longLineSyntax = await runner.run(`const msg = "${'a'.repeat(220)}" + (1 + 2;`);
  assert.equal(longLineSyntax.exitCode, 1);
  assert.match(longLineSyntax.output, /SyntaxError:.*\(line 1, col \d+\)/);
  assert.match(longLineSyntax.output, /\.\.\./);
  assert.match(longLineSyntax.output, /\^/);

  const shadowErr = await runner.run('const [tools] = await Promise.all([tools.list({})]); return tools;');
  assert.equal(shadowErr.exitCode, 1);
  assert.match(shadowErr.output, /ReferenceError: tools is not initialized/);
  assert.match(shadowErr.output, /Hint: Do not declare a local variable named "tools"/);
});

test('deadline covers sync loops, loops after await, and stalled promises, then recovers', async (t) => {
  const runner = await setup(t);
  for (const code of [
    'for (;;) {}',
    'await Promise.resolve(); for (;;) {}',
    'await new Promise(() => {})',
  ]) {
    await runner.run('return 1');
    const prevTid = runner.threadId;
    const res = await runner.run(code, 0.15);
    assert.equal(res.exitCode, 124, `expected timeout for: ${code}, got: ${res.output}`);
    const after = await runner.run('return 7');
    assert.equal(after.exitCode, 0);
    assert.equal(after.output, '7');
    assert.notEqual(runner.threadId, prevTid);
  }
});

test('external cancellation recovers cleanly on the next call', async (t) => {
  const runner = await setup(t);
  await runner.run('return 1');
  const controller = new AbortController();
  const hang = runner.run('await new Promise(() => {})', 5, controller.signal);
  await delay(25);
  controller.abort();
  assert.match((await hang).output, /cancelled/);
  const next = await runner.run('return 2');
  assert.equal(next.exitCode, 0);
  assert.equal(next.output, '2');
});

test('missing await is reported without handle leaks and late results cannot bleed into next call', async (t) => {
  const runner = await setup(t, [
    {
      name: 'slow',
      description: 'slow',
      inputSchema: { type: 'object' },
      execute: async ({ n }) => {
        await delay(Number(n));
        return n;
      },
    },
  ]);

  const early = await runner.run('tools.call("slow", {n:40})');
  assert.equal(early.exitCode, 1);
  assert.match(early.output, /Await all/);
  const next = await runner.run('return await tools.call("slow",{n:80})');
  assert.equal(next.exitCode, 0);
  assert.equal(next.output, '80');
});

test('output is bounded without splitting UTF-8 and shell does not inherit arbitrary parent variables', async (t) => {
  const runner = await setup(t);

  // 验证 console.log 超长多字节文本按预算截断且不出现 UTF-8 乱码
  const large = await runner.run('console.log("文".repeat(40000))');
  assert.equal(large.exitCode, 0);
  assert.match(large.output, /truncated/);
  assert.equal(large.output.includes('\ufffd'), false);
  assert.ok(Buffer.byteLength(large.output, 'utf8') < 52000);

  // 验证 tools.read 读取超长单行时按 UTF-8 字符边界硬切
  const readLong = await runner.run(`
    await tools.write({path: "long", content: "文".repeat(40000)})
    const text = await tools.read({path: "long"})
    return [text.split("\\n")[0].length, text.includes("\\ufffd"), text.includes("truncated")]
  `);
  assert.deepEqual(JSON.parse(readLong.output), [Math.floor(51200 / 3), false, true]);

  // 验证 Bash 子进程环境变量白名单隔离与命令级超时（退出码 124）
  process.env.MYHELPER_TEST_MARKER = 'private';
  try {
    const env = await runner.run(
      'return (await tools.bash({command: "echo $MYHELPER_TEST_MARKER; echo ok"})).output'
    );
    assert.equal(env.output.trim(), 'ok');
    const limited = await runner.run(
      'return (await tools.bash({command: "sleep 3", timeout:0.1})).exitCode'
    );
    assert.equal(limited.output, '124');
    assert.ok(limited.durationMs < 2000);
  } finally {
    delete process.env.MYHELPER_TEST_MARKER;
  }
});

test('cancelling a script also stops its active shell commands', async (t) => {
  const runner = await setup(t);
  await runner.run('return 1');
  const result = await runner.run(
    'await tools.bash({command:"sleep 0.45 && echo unexpected > late"})',
    0.15
  );
  assert.equal(result.exitCode, 124);
  assert.equal(result.innerCalls.bash, 1);
  await delay(520);
  assert.equal((await runner.run('return (await tools.bash({command:"test ! -f late"})).exitCode')).output, '0');
});
