import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAgent } from '../src/core/agent.ts';
import { localModel } from '../src/models/index.ts';
import {
  createSkillFeature,
  loadSkillsFromDir,
  loadSkillsFromDirs,
  parseSkillMarkdown,
} from '../src/features/skill/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_SKILLS_DIR = path.join(REPO_ROOT, 'skills');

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

test('parseSkillMarkdown parses YAML frontmatter, quotes, BOM, and plain markdown fallback', () => {
  const withFrontmatter = parseSkillMarkdown(
    '\uFEFF---\r\nname: "demo-skill"\r\ndescription: \'Run demo\'\r\nalwaysActive: true\r\n---\r\n\r\nLine 1\r\nLine 2\r\n'
  );
  assert.deepEqual(withFrontmatter, {
    name: 'demo-skill',
    description: 'Run demo',
    alwaysActive: true,
    content: 'Line 1\nLine 2',
  });

  const plain = parseSkillMarkdown('\n# Plain Title\nBody details.\n');
  assert.deepEqual(plain, {
    content: '# Plain Title\nBody details.',
  });
});

test('loadSkillsFromDir and loadSkillsFromDirs support missing dirs, sorting, and override precedence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'myhelper-skills-loader-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.deepEqual(await loadSkillsFromDir(path.join(root, 'does-not-exist')), []);

  // 构造 base 与 override 两个技能目录，验证忽略隐藏目录、忽略无 SKILL.md 目录以及同名覆盖优先级
  const baseDir = path.join(root, 'base');
  const overrideDir = path.join(root, 'override');
  await mkdir(path.join(baseDir, '.hidden'), { recursive: true });
  await mkdir(path.join(baseDir, 'empty-dir'), { recursive: true });
  await mkdir(path.join(baseDir, 'b-skill'), { recursive: true });
  await mkdir(path.join(baseDir, 'a-skill'), { recursive: true });
  await mkdir(path.join(overrideDir, 'a-skill'), { recursive: true });

  await writeFile(path.join(baseDir, '.hidden', 'SKILL.md'), '---\nname: secret\n---\nHidden');
  await writeFile(
    path.join(baseDir, 'b-skill', 'SKILL.md'),
    '---\ndescription: Skill B\nalwaysActive: true\n---\nBody B'
  );
  await writeFile(path.join(baseDir, 'a-skill', 'SKILL.md'), '# First Line Fallback\nBody A base');
  await writeFile(
    path.join(overrideDir, 'a-skill', 'SKILL.md'),
    '---\nname: a-skill\ndescription: Overridden A\n---\nBody A override'
  );

  const fromBase = await loadSkillsFromDir(baseDir);
  assert.deepEqual(
    fromBase.map((s) => ({ name: s.name, description: s.description, alwaysActive: s.alwaysActive })),
    [
      { name: 'a-skill', description: 'First Line Fallback', alwaysActive: undefined },
      { name: 'b-skill', description: 'Skill B', alwaysActive: true },
    ]
  );

  const merged = await loadSkillsFromDirs([baseDir, overrideDir, baseDir]);
  assert.deepEqual(
    merged.map((s) => ({ name: s.name, description: s.description, content: s.content })),
    [
      { name: 'a-skill', description: 'Overridden A', content: 'Body A override' },
      { name: 'b-skill', description: 'Skill B', content: 'Body B' },
    ]
  );
});

test('built-in skills/test loads SKILL.md and executes bundled test.ts printing Hello World', async (t) => {
  const skills = await loadSkillsFromDir(REPO_SKILLS_DIR);
  const testSkill = skills.find((s) => s.name === 'test');
  assert.ok(testSkill, 'expected built-in skills/test/SKILL.md to be loaded');
  assert.equal(testSkill.dir, path.join(REPO_SKILLS_DIR, 'test'));

  // 端到端验证：模型在 run_js 中激活 test 技能，读取其 dir 并执行附带的 test.ts 脚本得到 Hello World
  const runSkillCode = [
    'const info = await tools.call("skill__activate", { name: "test" });',
    'const res = await tools.bash({ command: `node "${info.dir}/test.ts"` });',
    'return { exitCode: res.exitCode, output: res.output.trim() };',
  ].join('\n');

  let round = 0;
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const step = round++;
    const sysText = String(request.prompt[0]?.content ?? '');

    if (step === 0) {
      assert.match(sysText, /<skills>[\s\S]*- test:/);
    } else {
      const promptJson = JSON.stringify(request.prompt);
      assert.match(promptJson, /Hello World/);
      assert.match(promptJson, /dir=.*skills\/test/);
    }

    const parts: StreamPart[] =
      step === 0
        ? [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolName: 'run_js',
              toolCallId: 'call-skill-test',
              input: JSON.stringify({ reason: 'build', code: runSkillCode }),
            },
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
            { type: 'text-delta', id: 't1', delta: 'Hello World' },
            { type: 'text-end', id: 't1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 8, noCache: 3, cacheRead: 5, cacheWrite: 0 },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
            },
          ];
    return makeModelStream(parts);
  });

  const result = await runAgent({
    cwd: REPO_ROOT,
    prompt: '运行 test 技能',
    maxSteps: 2,
    features: [createSkillFeature(skills)],
  });

  assert.equal(result.finalText, 'Hello World');
  assert.equal(result.toolErrors, 0);
  assert.equal(result.innerHelperCalls.call_tool, 1);
  assert.equal(result.innerHelperCalls.bash, 1);
});
