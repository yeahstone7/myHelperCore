import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Box,
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Key,
  Loader,
  Markdown,
  matchesKey,
  ProcessTerminal,
  Spacer,
  Text,
  TuiMainScreen,
  type SlashCommand,
} from '@earendil-works/pi-tui';
import type {
  AgentFeature,
  AgentRunResult,
  ContextCompactedEvent,
  ModelDescriptor,
  ReasoningEffort,
  Unsubscribe,
} from '../core/contract/index.ts';
import { requestedCalls } from '../core/shared/metrics.ts';
import { createChecklistFeature } from '../features/checklist/index.ts';
import {
  createJsonlLoggerFeature,
  createSessionResumeFeature,
  extractTranscriptReplayEntries,
  listSavedSessions,
  type LoadedSessionLog,
  type ResumedSessionFeature,
} from '../features/logger/index.ts';
import { createSkillFeature, loadSkillsFromDirs, type SkillSpec } from '../features/skill/index.ts';
import {
  defaultModel,
  defaultModelRegistry,
  parseReasoningEffort,
  resolveRegisteredModelRef,
} from '../models/index.ts';
import { createAgentSession, type AgentSession } from '../session/index.ts';
import { ChecklistPanel } from './checklist-panel.ts';
import { PiTuiStreamConsumer } from './stream-consumer.ts';
import { createEditorTheme, createMarkdownTheme, styles } from './theme.ts';
import type { PiTuiAppOptions, TuiRuntimeStats } from './type/tui.ts';

const REPO_SKILLS_DIR = fileURLToPath(new URL('../../skills', import.meta.url));

/**
 * 启动基于 `@earendil-works/pi-tui` 的原生交互式终端界面：
 * - 主屏差异渲染 + 原生滚回 + 硬件光标跟随（macOS 中文 IME 选词流畅无乱码）；
 * - 内置多行输入、`@` 模糊选文件、`/` 斜杠命令（`/help` `/skills` `/clear` `/exit`）；
 * - 直接驱动长驻 `AgentSession` 大循环，退出时自动关闭沙箱与解绑订阅。
 */
export async function startPiTuiApp(options: PiTuiAppOptions): Promise<void> {
  const cwd = path.resolve(options.cwd);
  const skillDirs = options.skillsDir
    ? [path.resolve(options.skillsDir)]
    : [REPO_SKILLS_DIR, path.resolve(cwd, 'skills')];
  const skills = await loadSkillsFromDirs(skillDirs);
  const sessionFactory = options.createSession ?? createAgentSession;

  // 1. 初始化终端与主屏 TUI（开启硬件光标以原生适配 CJK 输入法候选框位置）
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal, true);
  const transcript = new Container();
  const checklistSlot = new Container();
  const loaderSlot = new Container();
  const statusBar = new Text('', 1, 0);
  const checklistPanel = new ChecklistPanel({ tui, slot: checklistSlot });
  const editor = new Editor(tui, createEditorTheme(), { paddingX: 1, autocompleteMaxVisible: 8 });
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(buildSlashCommands(), cwd));

  const stats: TuiRuntimeStats = { turns: 0, totalTokens: 0, skills };
  let activeLoader: Loader | null = null;
  let busy = false;
  let exiting = false;

  const streamConsumer = new PiTuiStreamConsumer({
    tui,
    transcript,
    onStatus: (message) => activeLoader?.setMessage(message),
  });

  // 创建长驻 AgentSession 与对应 JSONL 日志文件（支持 /clear、/model 与 /resume 恢复重建会话）
  let activeModelRef: string | undefined = options.model;
  let activeReasoningEffort: ReasoningEffort | undefined = options.reasoningEffort;
  let activeModelDescriptor: ModelDescriptor = defaultModel.toDescriptor();
  let logFilePath = '';
  let unsubCompacted: Unsubscribe | null = null;
  const markdownTheme = createMarkdownTheme();

  const openSession = async (resumedFeature?: ResumedSessionFeature) => {
    unsubCompacted?.();
    checklistPanel.clear();
    const logger = resumedFeature ?? createJsonlLoggerFeature({ cwd });
    const checklist = createChecklistFeature({
      onChange: ({ items, counts, closed }) => checklistPanel.update(items, counts, closed),
    });
    logFilePath = logger.filePath;
    const features: AgentFeature[] = [logger, checklist];
    if (skills.length > 0) features.push(createSkillFeature(skills));

    const effectiveModelRef =
      activeModelRef ?? resolveRegisteredModelRef(resumedFeature?.savedModel);

    const next = await sessionFactory({
      cwd,
      ...(effectiveModelRef ? { model: effectiveModelRef } : {}),
      ...(activeReasoningEffort ? { reasoningEffort: activeReasoningEffort } : {}),
      maxSteps: options.maxSteps,
      streamConsumer,
      features,
    });
    activeModelDescriptor = next.model ?? defaultModel.toDescriptor();
    unsubCompacted = next.bus.on('context.compacted', (event) => {
      const inTok = event.payload.usage?.inputTokens ?? 0;
      const outTok = event.payload.usage?.outputTokens ?? 0;
      stats.totalTokens += inTok + outTok;
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(formatCompactionNotice(event), 1, 0));
      updateStatusBar();
    });
    return next;
  };

  let initialResumeFeature: ResumedSessionFeature | undefined;
  if (options.resume !== undefined) {
    initialResumeFeature = await createSessionResumeFeature({
      target: options.resume,
      cwd,
      fork: options.fork,
    });
    stats.turns = initialResumeFeature.loaded.summary.turns;
    stats.totalTokens = initialResumeFeature.loaded.summary.totalTokens;
  }

  let session: AgentSession = await openSession(initialResumeFeature);

  // 组装根界面布局：历史对话流 -> 实时任务清单卡片 -> 动态加载条 -> 多行输入框 -> 底部状态栏
  tui.addChild(transcript);
  tui.addChild(checklistSlot);
  tui.addChild(loaderSlot);
  tui.addChild(new Spacer(1));
  tui.addChild(editor);
  tui.addChild(statusBar);

  const renderHeader = () => {
    transcript.addChild(buildBannerBox(cwd, skills, logFilePath, activeModelDescriptor));
  };
  const renderResumedTranscript = (loaded: LoadedSessionLog, forked: boolean) => {
    const modeLabel = forked ? 'Forked from' : 'Resumed';
    const corruptNote =
      loaded.corruptedLines > 0 ? ` · skipped ${loaded.corruptedLines} corrupted line(s)` : '';
    transcript.addChild(new Spacer(1));
    transcript.addChild(
      new Text(
        styles.cyan(
          `↺ ${modeLabel} session ${loaded.id} (${loaded.summary.turns} turns · ${loaded.summary.steps} steps${corruptNote})`
        ),
        1,
        0
      )
    );
    const allEntries = extractTranscriptReplayEntries(loaded.events);
    const maxPreviewEntries = 40;
    const omitted = Math.max(0, allEntries.length - maxPreviewEntries);
    const visibleEntries = omitted > 0 ? allEntries.slice(-maxPreviewEntries) : allEntries;
    if (omitted > 0) {
      transcript.addChild(new Spacer(1));
      transcript.addChild(
        new Text(styles.gray(`… ${omitted} earlier transcript entries omitted from display (all context restored)`), 1, 0)
      );
    }
    for (const item of visibleEntries) {
      transcript.addChild(new Spacer(1));
      if (item.kind === 'user') {
        transcript.addChild(buildUserBox(item.text));
      } else if (item.kind === 'compaction') {
        transcript.addChild(new Text(styles.cyan(`⚡ ${item.text}`), 1, 0));
      } else {
        transcript.addChild(new Markdown(item.text, 1, 0, markdownTheme));
      }
    }
  };
  const updateStatusBar = () => {
    statusBar.setText(formatStatusBar(cwd, stats, activeModelDescriptor));
    tui.requestRender();
  };

  renderHeader();
  if (initialResumeFeature) {
    renderResumedTranscript(initialResumeFeature.loaded, initialResumeFeature.forked);
  }
  updateStatusBar();

  // 2. 绑定退出 Promise，处理 Ctrl+C / 空编辑器 Ctrl+D / /exit 的优雅收尾
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const onSignal = () => {
    void shutdown();
  };

  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stopLoader(loaderSlot, activeLoader);
    activeLoader = null;
    checklistPanel.dispose();
    await terminal.drainInput(150, 30);
    tui.stop();
    unsubCompacted?.();
    unsubCompacted = null;
    await session.close();
    resolveExit();
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  tui.addInputListener((data) => {
    if (matchesKey(data, Key.ctrl('c'))) {
      void shutdown();
      return { consume: true };
    }
    if (matchesKey(data, Key.escape) && busy && session.state !== 'idle') {
      activeLoader?.setMessage('Stopping...');
      session.abort?.('Cancelled by user (Esc)');
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl('d')) && editor.getText().trim() === '') {
      void shutdown();
      return { consume: true };
    }
    return undefined;
  });

  // 3. 绑定编辑器提交：分发本地斜杠命令或向 AgentSession 发射外部 user.message 触发大循环
  editor.onSubmit = (rawText) => {
    const prompt = rawText.trim();
    if (!prompt || busy || exiting) return;

    editor.addToHistory(prompt);
    editor.setText('');

    if (prompt.startsWith('/')) {
      void handleSlashCommand(prompt);
      return;
    }

    void runTurn(prompt);
  };

  /** 处理内置斜杠命令（/exit /clear /skills /help），未识别命令仍透传给模型。 */
  async function handleSlashCommand(command: string): Promise<void> {
    const cmd = command.split(/\s+/)[0]?.toLowerCase();

    if (cmd === '/exit' || cmd === '/quit') {
      await shutdown();
      return;
    }

    if (cmd === '/help') {
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(formatHelpText(), 1, 0));
      tui.requestRender();
      return;
    }

    if (cmd === '/model') {
      const args = command.slice(cmd.length).trim();
      await handleModelCommand(args);
      return;
    }

    if (cmd === '/resume') {
      const args = command.slice(cmd.length).trim();
      await handleResumeCommand(args);
      return;
    }

    if (cmd === '/skills') {
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(formatSkillsText(skills), 1, 0));
      tui.requestRender();
      return;
    }

    if (cmd === '/log') {
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(`${styles.boldCyan('Session log')}: ${logFilePath}`, 1, 0));
      tui.requestRender();
      return;
    }

    if (cmd === '/compact') {
      const focus = command.slice(cmd.length).trim() || undefined;
      await runCompact(focus);
      return;
    }

    if (cmd === '/clear') {
      busy = true;
      editor.disableSubmit = true;
      try {
        await session.close();
        transcript.clear();
        stats.turns = 0;
        stats.totalTokens = 0;
        session = await openSession();
        renderHeader();
        updateStatusBar();
      } finally {
        busy = false;
        editor.disableSubmit = false;
      }
      return;
    }

    await runTurn(command);
  }

  /** 处理 `/model` 斜杠命令：列出已配置云端/本地模型、刷新目录或切换当前模型并重建会话。 */
  async function handleModelCommand(rawArgs: string): Promise<void> {
    if (!rawArgs || rawArgs === 'refresh') {
      const refresh = rawArgs === 'refresh';
      busy = true;
      editor.disableSubmit = true;
      activeLoader = new Loader(
        tui,
        styles.cyan,
        styles.gray,
        refresh ? 'Refreshing cloud catalog & local models...' : 'Loading models...'
      );
      loaderSlot.addChild(new Spacer(1));
      loaderSlot.addChild(activeLoader);
      activeLoader.start();
      tui.requestRender();
      try {
        const text = await formatModelsListText(activeModelDescriptor, refresh);
        transcript.addChild(new Spacer(1));
        transcript.addChild(new Text(text, 1, 0));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        transcript.addChild(new Spacer(1));
        transcript.addChild(new Text(styles.boldRed(`✗ Model list error: ${message}`), 1, 0));
      } finally {
        stopLoader(loaderSlot, activeLoader);
        activeLoader = null;
        busy = false;
        editor.disableSubmit = false;
        tui.requestRender();
      }
      return;
    }

    const parts = rawArgs.split(/\s+/);
    const nextRef = parts[0]!;
    const rawEffort = parts[1];
    const parsedEffort = rawEffort ? parseReasoningEffort(rawEffort) : undefined;
    if (rawEffort && !parsedEffort) {
      transcript.addChild(new Spacer(1));
      transcript.addChild(
        new Text(
          styles.boldRed(
            `✗ Invalid reasoning effort "${rawEffort}". Expected: none | low | medium | high | max | xhigh`
          ),
          1,
          0
        )
      );
      tui.requestRender();
      return;
    }

    busy = true;
    editor.disableSubmit = true;
    try {
      const resolved = await defaultModelRegistry.resolveModel(
        nextRef,
        parsedEffort ? { reasoningEffort: parsedEffort } : undefined
      );
      activeModelRef = resolved.fullId;
      activeReasoningEffort = parsedEffort ?? resolved.defaultCallOptions.reasoningEffort;
      await session.close();
      session = await openSession();
      transcript.addChild(new Spacer(1));
      transcript.addChild(
        new Text(
          styles.cyan(
            `✓ Switched model to ${formatModelLabel(activeModelDescriptor)} (ctx ${Math.round(activeModelDescriptor.limits.contextWindow / 1024)}k, ${activeModelDescriptor.deployment}) — started a fresh session.`
          ),
          1,
          0
        )
      );
      updateStatusBar();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(styles.boldRed(`✗ Model switch error: ${message}`), 1, 0));
      tui.requestRender();
    } finally {
      busy = false;
      editor.disableSubmit = false;
    }
  }

  /** 处理 `/resume` 斜杠命令：列出磁盘历史会话或从指定 `.jsonl` 恢复会话并重绘历史对话流。 */
  async function handleResumeCommand(rawArgs: string): Promise<void> {
    if (!rawArgs || rawArgs === 'all') {
      const listAll = rawArgs === 'all';
      const sessions = await listSavedSessions({
        ...(listAll ? {} : { cwd }),
        excludeFilePath: logFilePath,
        limit: 12,
      });
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(formatSavedSessionsText(sessions, listAll ? undefined : cwd), 1, 0));
      tui.requestRender();
      return;
    }

    const tokens = rawArgs.split(/\s+/);
    const fork = tokens.includes('--fork');
    const target = tokens.find((t) => t !== '--fork') ?? 'last';

    busy = true;
    editor.disableSubmit = true;
    try {
      const resumedFeature = await createSessionResumeFeature({
        target,
        cwd,
        fork,
        excludeFilePath: logFilePath,
      });
      await session.close();
      transcript.clear();
      // 未在启动参数显式锁定模型/思考强度时，允许恢复的会话沿用原历史模型与默认策略
      activeModelRef = options.model;
      activeReasoningEffort = options.reasoningEffort;
      stats.turns = resumedFeature.loaded.summary.turns;
      stats.totalTokens = resumedFeature.loaded.summary.totalTokens;
      session = await openSession(resumedFeature);
      renderHeader();
      renderResumedTranscript(resumedFeature.loaded, resumedFeature.forked);
      updateStatusBar();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(styles.boldRed(`✗ Resume error: ${message}`), 1, 0));
      tui.requestRender();
    } finally {
      busy = false;
      editor.disableSubmit = false;
    }
  }

  /** 触发一次手动上下文压缩并展示加载状态或空操作/错误反馈。 */
  async function runCompact(focus?: string): Promise<void> {
    if (!session.compact) {
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(styles.gray('Compaction is not enabled for this session.'), 1, 0));
      tui.requestRender();
      return;
    }

    busy = true;
    editor.disableSubmit = true;
    activeLoader = new Loader(tui, styles.cyan, styles.gray, 'Compacting context...');
    loaderSlot.addChild(new Spacer(1));
    loaderSlot.addChild(activeLoader);
    activeLoader.start();
    tui.requestRender();

    try {
      const res = await session.compact(focus);
      if (!res.compacted) {
        transcript.addChild(new Spacer(1));
        transcript.addChild(new Text(styles.gray('Nothing to compact yet.'), 1, 0));
        tui.requestRender();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(styles.boldRed(`✗ Compact error: ${message}`), 1, 0));
      tui.requestRender();
    } finally {
      stopLoader(loaderSlot, activeLoader);
      activeLoader = null;
      busy = false;
      editor.disableSubmit = false;
      tui.requestRender();
    }
  }

  /** 将用户输入渲染进历史流并触发一轮 AgentSession 大循环，完成后打印耗时与 Token 摘要。 */
  async function runTurn(prompt: string): Promise<void> {
    busy = true;
    editor.disableSubmit = true;
    streamConsumer.resetTurn();

    transcript.addChild(new Spacer(1));
    transcript.addChild(buildUserBox(prompt));

    activeLoader = new Loader(tui, styles.cyan, styles.gray, 'Thinking...');
    loaderSlot.addChild(new Spacer(1));
    loaderSlot.addChild(activeLoader);
    activeLoader.start();
    tui.requestRender();

    try {
      const run = await session.send({ prompt });
      await session.whenIdle();
      streamConsumer.renderFallbackText(run.finalText);
      stats.turns += 1;
      stats.totalTokens += run.totalTokens;

      if (run.finalFinishReason === 'aborted') {
        transcript.addChild(new Spacer(1));
        transcript.addChild(new Text(styles.yellow('⏹ Stopped.'), 1, 0));
      }

      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(formatTurnFooter(run), 1, 0));
      updateStatusBar();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.addChild(new Spacer(1));
      transcript.addChild(new Text(styles.boldRed(`✗ Error: ${message}`), 1, 0));
      tui.requestRender();
    } finally {
      stopLoader(loaderSlot, activeLoader);
      activeLoader = null;
      busy = false;
      editor.disableSubmit = false;
      tui.requestRender();
    }
  }

  terminal.setTitle(`myHelperCore — ${path.basename(cwd)}`);
  tui.setFocus(editor);
  tui.start();
  await exitPromise;
}

/** 构造顶部会话欢迎横幅卡片。 */
function buildBannerBox(
  cwd: string,
  skills: readonly SkillSpec[],
  logFilePath: string,
  model: ModelDescriptor
): Box {
  const box = new Box(1, 0, styles.cardBg);
  const skillLabel = skills.length > 0 ? skills.map((s) => s.name).join(', ') : 'none';
  const cwdRoot = path.resolve(cwd);
  const insideCwd =
    logFilePath === cwdRoot || logFilePath.startsWith(cwdRoot + path.sep);
  const displayLog = insideCwd ? path.relative(cwdRoot, logFilePath) || logFilePath : logFilePath;
  const lines = [
    `${styles.boldCyan('myHelperCore')} ${styles.gray('·')} ${styles.bold(formatModelLabel(model))} ${styles.gray(`[${model.deployment}]`)}`,
    styles.gray(`cwd: ${cwd} · skills: [${skillLabel}]`),
    styles.gray(`log: ${displayLog}`),
    styles.gray(
      'Enter send · Shift+Enter newline · Esc stop · @ files · /model /resume /help /skills /compact /log /clear /exit · Ctrl+C quit'
    ),
  ];
  box.addChild(new Text(lines.join('\n'), 0, 0));
  return box;
}

/** 构造单条用户输入消息卡片。 */
function buildUserBox(prompt: string): Box {
  const box = new Box(1, 0, styles.userBg);
  box.addChild(new Text(`${styles.boldCyan('›')} ${prompt}`, 0, 0));
  return box;
}

/** 构造底部单行状态栏文本。 */
function formatStatusBar(cwd: string, stats: TuiRuntimeStats, model: ModelDescriptor): string {
  const dirName = path.basename(cwd) || cwd;
  return styles.gray(
    `myHelperCore · ${formatModelLabel(model)} · ${dirName} · turns:${stats.turns} · tokens:${stats.totalTokens.toLocaleString()} · @ files · / commands`
  );
}

/** 构造每轮大循环完成后的精简指标注脚。 */
function formatTurnFooter(run: AgentRunResult): string {
  const sec = (run.wallTimeMs / 1000).toFixed(2);
  return styles.gray(
    `─ ${run.stepCount} rounds · ${requestedCalls(run)} attempts · ${run.totalToolCalls} executed · ${run.totalTokens} tokens (cache ${run.cacheReadTokens}) · ${sec}s · ${run.finalFinishReason}`
  );
}

/** 构造自动或手动上下文压缩完成后的状态提示行。 */
function formatCompactionNotice(event: ContextCompactedEvent): string {
  const { strategy, reason, removedSnippetIds, usage } = event.payload;
  const inTok = usage?.inputTokens ?? 0;
  const cacheRead = usage?.inputTokenDetails?.cacheReadTokens ?? 0;
  const tokenNote = inTok > 0 ? ` · in ${inTok.toLocaleString()} (cache ${cacheRead.toLocaleString()})` : '';
  return styles.cyan(
    `⚡ Context compacted (${strategy} · ${reason} · ${removedSnippetIds.length} snippets → summary${tokenNote})`
  );
}

/** 停止并移除当前活跃的加载动画组件。 */
function stopLoader(loaderSlot: Container, loader: Loader | null): void {
  loader?.stop();
  loaderSlot.clear();
}

/** 定义输入框 `/` 触发的内置斜杠命令补全清单。 */
function buildSlashCommands(): SlashCommand[] {
  return [
    { name: 'model', description: 'List or switch cloud/local model (/model [provider/id [effort]|refresh])' },
    { name: 'resume', description: 'List or restore a saved session from disk (/resume [last|id|all] [--fork])' },
    { name: 'help', description: 'Show keyboard shortcuts and slash commands' },
    { name: 'skills', description: 'List loaded skills from skills/ directories' },
    { name: 'compact', description: 'Compact history into a handoff summary (optional focus)' },
    { name: 'log', description: 'Show current session JSONL log file path' },
    { name: 'clear', description: 'Clear transcript and start a fresh AgentSession' },
    { name: 'exit', description: 'Close session and quit TUI' },
  ];
}

/** 格式化 `/help` 帮助说明文本。 */
function formatHelpText(): string {
  return [
    styles.boldCyan('Shortcuts & Commands'),
    `${styles.cyan('Enter')}           Send message`,
    `${styles.cyan('Shift+Enter')}     Insert newline`,
    `${styles.cyan('Esc')}             Abort active turn / tool`,
    `${styles.cyan('@<query>')}        Fuzzy file picker in workspace`,
    `${styles.cyan('/model [ref]')}    List, refresh, or switch cloud/local model`,
    `${styles.cyan('/resume [id]')}    List or restore a saved session from disk (add --fork to branch)`,
    `${styles.cyan('/skills')}         List loaded skills`,
    `${styles.cyan('/compact [focus]')} Compact history via Cache-Safe Fork`,
    `${styles.cyan('/log')}            Show JSONL session log path`,
    `${styles.cyan('/clear')}          Clear history and reset session`,
    `${styles.cyan('/exit / Ctrl+C')}  Close sandbox and quit`,
  ].join('\n');
}

/** 格式化标准模型标题（`<provider>/<model>` + 可选思考强度徽标）。 */
function formatModelLabel(model: ModelDescriptor): string {
  const effort = model.defaultCallOptions.reasoningEffort;
  return effort ? `${model.fullId} (${effort})` : model.fullId;
}

/** 汇总当前激活模型与所有已配置云端/本地供应商的模型列表文本（供 `/model` 展示）。 */
async function formatModelsListText(active: ModelDescriptor, refresh: boolean): Promise<string> {
  if (refresh) {
    await defaultModelRegistry.refreshCloudCatalog();
  }
  const models = await defaultModelRegistry.listModels({ configuredOnly: true, refresh });
  const grouped = new Map<string, typeof models>();
  for (const m of models) {
    const bucket = grouped.get(m.providerId) ?? [];
    bucket.push(m);
    grouped.set(m.providerId, bucket);
  }

  const lines = [
    `${styles.boldCyan('Active model')}: ${styles.bold(formatModelLabel(active))} ${styles.gray(`[${active.deployment}, ctx=${Math.round(active.limits.contextWindow / 1024)}k]`)}`,
    styles.gray('Switch with `/model <provider>/<model> [effort]` or `/model refresh`.'),
  ];

  for (const provider of defaultModelRegistry.listProviders({ configuredOnly: true })) {
    const list = grouped.get(provider.id) ?? [];
    const tag = provider.deployment === 'cloud' ? styles.cyan('[cloud]') : styles.green('[local]');
    lines.push('', `${tag} ${styles.bold(provider.id)} ${styles.gray(`— ${provider.name} (${list.length})`)}`);
    if (list.length === 0) {
      lines.push(styles.gray('  (no models discovered — ensure local server is running)'));
      continue;
    }
    for (const model of list.slice(0, 8)) {
      const mark = model.fullId === active.fullId ? styles.green('*') : ' ';
      const ctx = `${Math.round(model.limits.contextWindow / 1024)}k`;
      const efforts = model.capabilities.reasoningEfforts?.join('/');
      const meta = efforts ? `ctx=${ctx}, effort=${efforts}` : `ctx=${ctx}`;
      lines.push(`  ${mark} ${model.fullId} ${styles.gray(`(${meta})`)}`);
    }
    if (list.length > 8) {
      lines.push(styles.gray(`    ... and ${list.length - 8} more`));
    }
  }

  return lines.join('\n');
}

/** 格式化 `/resume` 磁盘历史会话列表文本。 */
function formatSavedSessionsText(
  sessions: readonly Awaited<ReturnType<typeof listSavedSessions>>[number][],
  scopedCwd?: string
): string {
  if (sessions.length === 0) {
    return scopedCwd
      ? styles.gray(`No saved sessions found for ${scopedCwd}. Try \`/resume all\` to list all workspaces.`)
      : styles.gray('No saved sessions found under ~/.myhelper/logs.');
  }
  const heading = scopedCwd
    ? `Saved sessions for ${path.basename(scopedCwd)} (${sessions.length})`
    : `Saved sessions across all workspaces (${sessions.length})`;
  const lines = [
    styles.boldCyan(heading),
    styles.gray('Restore with `/resume <id|last>` (append `--fork` to branch a new log file).'),
  ];
  for (const s of sessions) {
    const time = new Date(s.updatedAt).toLocaleString();
    const model = s.model || 'unknown';
    lines.push(
      '',
      `  ${styles.bold(s.id)} ${styles.gray(`[${time}] · ${s.turns} turns · ${model}`)}`,
      `    ${styles.gray(s.firstUserMessage)}`
    );
  }
  return lines.join('\n');
}

/** 格式化 `/skills` 已加载技能清单文本。 */
function formatSkillsText(skills: readonly SkillSpec[]): string {
  if (skills.length === 0) {
    return styles.gray('No skills loaded. Add skills/<name>/SKILL.md to register a skill.');
  }
  const lines = [styles.boldCyan(`Loaded skills (${skills.length})`)];
  for (const skill of skills) {
    const mode = skill.alwaysActive ? styles.green('[always]') : styles.gray('[on-demand]');
    lines.push(`- ${styles.bold(skill.name)} ${mode}: ${skill.description}`);
  }
  return lines.join('\n');
}
