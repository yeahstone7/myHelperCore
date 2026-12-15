import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ParsedSkillDocument, SkillSpec } from './type/skill.ts';

const SKILL_FILE_NAME = 'SKILL.md';

/**
 * 扫描单个技能目录下的子目录并加载全部 `<name>/SKILL.md`：
 * 目录不存在时静默返回空数组；结果按目录名字典序排序以保证提示词前缀稳定（保护 KV Cache）。
 */
export async function loadSkillsFromDir(skillsDir: string): Promise<SkillSpec[]> {
  const root = path.resolve(skillsDir);
  const entries = await readDirEntriesOrEmpty(root);
  const subdirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  // 逐个读取子目录中的 SKILL.md，解析 frontmatter 与正文并校验重名
  const skills: SkillSpec[] = [];
  const seenNames = new Set<string>();
  for (const entry of subdirs) {
    const skillDir = path.join(root, entry.name);
    const skill = await readSkillFromSubdir(skillDir, entry.name);
    if (!skill) continue;

    if (seenNames.has(skill.name)) {
      throw new Error(`Duplicate skill name "${skill.name}" in ${root}`);
    }
    seenNames.add(skill.name);
    skills.push(skill);
  }

  return skills;
}

/**
 * 按顺序扫描多个技能目录并合并结果（自动去重相同目录路径）：
 * 同名技能以后加载目录为准（便于工作区本地技能覆盖仓库内置技能），最终按名称稳定排序。
 */
export async function loadSkillsFromDirs(skillsDirs: readonly string[]): Promise<SkillSpec[]> {
  const uniqueDirs = [...new Set(skillsDirs.map((dir) => path.resolve(dir)))];
  const merged = new Map<string, SkillSpec>();

  for (const dir of uniqueDirs) {
    const loaded = await loadSkillsFromDir(dir);
    for (const skill of loaded) {
      merged.set(skill.name, skill);
    }
  }

  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 解析 SKILL.md 文本：支持提取顶部 YAML frontmatter（name / description / alwaysActive）与 Markdown 正文。
 */
export function parseSkillMarkdown(raw: string): ParsedSkillDocument {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    return { content: normalized.trim() };
  }

  const headerLines = match[1]!.split('\n');
  const content = match[2]!.trim();
  const parsed: ParsedSkillDocument = { content };

  // 解析简单 key: value 键值对（忽略注释与空行）
  for (const line of headerLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;

    const key = trimmed.slice(0, colonIdx).trim();
    const value = stripQuotes(trimmed.slice(colonIdx + 1).trim());
    if (key === 'name' && value) {
      parsed.name = value;
    } else if (key === 'description' && value) {
      parsed.description = value;
    } else if (key === 'alwaysActive' || key === 'always_active') {
      parsed.alwaysActive = value.toLowerCase() === 'true';
    }
  }

  return parsed;
}

/** 读取目录项列表；目录不存在（ENOENT）时返回空数组，其余文件系统错误原样抛出。 */
async function readDirEntriesOrEmpty(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
}

/** 读取并解析单个技能子目录下的 SKILL.md，若该目录未包含 SKILL.md 则返回 null 跳过。 */
async function readSkillFromSubdir(skillDir: string, fallbackName: string): Promise<SkillSpec | null> {
  const skillFile = path.join(skillDir, SKILL_FILE_NAME);
  let raw: string;

  try {
    raw = await readFile(skillFile, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }

  const parsed = parseSkillMarkdown(raw);
  const name = parsed.name ?? fallbackName;
  if (!parsed.content) {
    throw new Error(`Skill "${name}" in ${skillFile} has empty content`);
  }

  const description = parsed.description ?? firstNonEmptyLine(parsed.content) ?? name;
  return {
    name,
    description,
    content: parsed.content,
    ...(parsed.alwaysActive ? { alwaysActive: true } : {}),
    dir: skillDir,
  };
}

/** 去除 YAML 字符串值首尾成对的单引号或双引号。 */
function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** 提取正文首个非空行并去除 Markdown 标题前缀，作为缺少 description 时的兜底简介。 */
function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const cleaned = line.trim().replace(/^#+\s*/, '');
    if (cleaned) return cleaned;
  }
  return undefined;
}

/** 判断底层异常是否为文件/目录不存在（ENOENT）。 */
function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
