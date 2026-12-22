# myHelperCore

极简的 Code-Mode Agent Core：仅向模型暴露唯一的 `run_js` 工具，在独立 `Worker` 线程的 **QuickJS (WASM)** 沙箱中执行脚本，并通过消息桥接按需调用宿主工具。

## 目录结构

```text
src/
├── core/                         # 【纯单次执行内核】对上层会话状态机、DAG、业务特性零感知
│   ├── agent.ts                  # Core 装配主入口 createAgentRuntime（执行容器）与 runAgent（单次直跑）
│   ├── runtime.ts                # DefaultAgentRuntime（持有四层内核 + 自动压缩 + 统一 close() 释放）
│   ├── type/runtime.ts           # DefaultAgentRuntime 构造配置类型
│   ├── contract/                 # 【全局契约层】纯抽象接口与架构规范（零运行时代码）
│   │   ├── README.md             # 完整架构文档、事件闭环时序与契约约束
│   │   ├── index.ts              # 契约统一类型出口
│   │   ├── event.ts              # 7 个纯内核原子事件与开放式 ExtensionEventMap / EventBus 契约
│   │   ├── context.ts            # 原材料契约：AgentContext、ContextSnippet、BlockSnippet、StepMaterial
│   │   ├── feature.ts            # 可插拔特性契约：AgentFeature（事件总线 + 纯核心初始事件水合 + 领域工具）
│   │   ├── model.ts              # 极简模型执行契约：ModelContract、ModelExecutionConfig、ModelDescriptor
│   │   ├── producer.ts           # 生产层契约：AgentProducer 与 CompactionProducer
│   │   ├── consumer.ts           # 消费层契约：StreamConsumer、StreamChunk、ToolExecutionRecord 等
│   │   ├── agent.ts              # AgentRuntime、AgentRuntimeOptions、RunAgentOptions 与标准指标契约
│   │   └── tools.ts              # 外部领域工具与宿主原语契约：DomainToolSpec 等
│   ├── event/                    # 【事件源层】7 个核心事件校验 + 开放式扩展事件注册总线
│   │   ├── type/event.ts         # EventBus 构造配置（支持 extraEventValidators）
│   │   ├── schema.ts             # 核心 7 事件 Zod Schema 与可扩展 validateAgentEvent
│   │   └── bus.ts                # InMemoryEventBus（await emit 同步屏障 + 动态注册扩展校验器）
│   ├── context/                  # 【原材料层】逻辑视图 + 冻结前缀视图（严格保 KV Cache，零 session 依赖）
│   │   ├── type/context.ts       # SnippetContext 与 CodeModeContext 构造配置
│   │   ├── snippet-context.ts    # SnippetContext（逻辑视图：支持无标签 instruction 裸指令更新）
│   │   ├── frozen-prefix-context.ts # FrozenPrefixContext（冻结前缀装饰器：跨轮语义 Diff 尾端追加 + rebaseline）
│   │   └── code-mode.ts          # Code-Mode 系统提示词与 run_js Schema
│   ├── producer/                 # 【生产层】单次 ReAct 小循环、单步流式推理与上下文压缩生产器
│   │   ├── type/producer.ts      # 具体实现的配置与内部运行态类型
│   │   ├── compaction.ts         # AiSdkCompactionProducer（Cache-Safe Fork + 超窗降级摘要）
│   │   └── agent-loop.ts         # AiSdkAgentProducer（跨轮单调 step + 发射 run.completed）
│   ├── consumer/                 # 【消费层】一切由模型输出驱动的展示、执行与事件发射副作用
│   │   ├── type/consumer.ts      # 具体消费者的局部构造配置
│   │   ├── composite.ts          # 组合广播与 settleStep/flush/close 协调消费者
│   │   ├── console.ts            # 终端 stdout/stderr 全事件打印消费者
│   │   ├── tool-call.ts          # 通用工具调用消费者（执行后发射 tool.completed）
│   │   ├── run-js.ts             # RunJsConsumer（沙箱执行消费与 10 KiB 无损落盘）
│   │   └── sandbox/              # QuickJS WASM Worker 隔离沙箱
│   │       ├── type/
│   │       │   ├── protocol.ts   # 主线程 <-> Worker 通信协议类型
│   │       │   └── runtime.ts    # QuickJS 沙箱运行期内部类型
│   │       ├── runner.ts         # QuickJsRunner（懒加载 Worker、FIFO 调度、超时/取消、工具分发）
│   │       └── worker.ts         # Worker 线程内运行 QuickJS WASM 沙箱
│   └── shared/                   # 【Core 共享基础设施】仅向内依赖 src/core/contract/
│       ├── feature-host.ts       # AgentFeature 通用插件宿主（工具收集、静默核心事件水合、顺序挂载与逆序回滚）
│       ├── tools.ts              # 宿主基础工具实现（read / write / edit / bash）
│       ├── paths.ts              # 全局 ~/.myhelper 运行根目录与缓存/配置路径解析
│       └── metrics.ts            # 跨文件共享的运行指标辅助函数
├── session/                      # 【多轮交互会话编排层】平级于 core/，组合持有 AgentRuntime
│   ├── type/                     # events.ts（session.started/ended 模块增强）、session.ts（AgentSession 契约）
│   ├── schema.ts                 # session.* 扩展事件 Zod Schema 与 registerSessionEventValidators
│   ├── agent-session.ts          # AgentSessionRuntime（5 态状态机、FIFO 队列、followUp/steer/interrupt）
│   └── index.ts                  # createAgentSession 入口与统一导出
├── workflow/                     # 【极简 DAG 工作流编排层】平级于 core/ 与 session/，零依赖 session
│   ├── type/workflow.ts          # workflow.* 扩展事件模块增强、WorkflowNode 与调度配置类型
│   ├── schema.ts                 # workflow.* 扩展事件 Zod Schema 与 registerWorkflowEventValidators
│   ├── dag.ts                    # DagWorkflow、validateDagGraph（环路校验）与动态并发调度 runDagWorkflow
│   ├── agent-node.ts             # createAgentNode（直连 AgentRuntime，天然支持全部 Features 与自动压缩）
│   └── index.ts                  # 统一公开导出
├── models/                       # 【独立模型与供应商接入层】平级于 core/，封装云端目录与本地探测
│   ├── type/                     # provider.ts（供应商/注册表契约）、catalog.ts、config.ts
│   ├── base.ts                   # BaseProvider / BaseModel 抽象基类与 clampThinkingBudget
│   ├── cloud/                    # models.dev 实时目录缓存 + @ai-sdk/* 协议适配 + CloudProvider/CloudModel
│   ├── local/                    # 自研本地部署后端：LocalProvider + OmlxProvider / OllamaProvider / 通用 OpenAI 兼容
│   ├── config.ts                 # ~/.myhelper/models.json Zod 配置加载器
│   ├── registry.ts               # ModelRegistry（<provider>/<model> 解析、短别名与云端按需水合）
│   └── runtime.ts                # 默认全局注册表装配（默认 Kimi Code k3.2-flash high）与会话模型解析
├── features/                     # 【可插拔特性扩展层】全部仅面向 src/core/contract/ 编程（删掉后 Core 零改动可编译）
│   ├── logger/                   # JSONL 会话持久化与磁盘恢复特性（纯 AgentFeature，通过 getInitialEvents() 无侵入水合）
│   │   ├── type/logger.ts        # JsonlLoggerOptions、SessionLogSummary、ResumedSessionFeature 等类型
│   │   ├── store.ts              # 磁盘 `.jsonl` 扫描、短 ID/`last` 解析、崩溃残行容错与分叉落盘
│   │   └── index.ts              # createJsonlLoggerFeature 与 createSessionResumeFeature
│   └── skill/                    # 技能扩展特性（可整目录插拔）
│       ├── type/skill.ts         # SkillSpec 与 ParsedSkillDocument 类型
│       ├── loader.ts             # skills/<name>/SKILL.md 目录自动扫描与 frontmatter 解析
│       └── index.ts              # createSkillFeature（预装/目录注入 + skill__activate/deactivate）
├── tui/                          # 【pi-tui 交互外壳】基于 @earendil-works/pi-tui 的原生终端界面
│   ├── type/tui.ts               # TUI 配置、卡片状态与统计类型
│   ├── theme.ts                  # ANSI 配色与 Markdown / Editor / SelectList 主题
│   ├── stream-consumer.ts        # PiTuiStreamConsumer（思考流、run_js 工具卡片与流式 Markdown）
│   └── app.ts                    # startPiTuiApp（主屏差异渲染、@ 选文件、斜杠命令与 AgentSession 大循环）
├── tui.ts                        # 【TUI 入口】`npm run tui` 启动入口
└── index.ts                      # 【CLI 外壳】终端单次与纯文本交互式大循环入口（自动加载 skills/）
skills/                           # 【技能目录】每个子目录放 SKILL.md 与可选附带脚本，CLI/TUI 自动发现
└── test/
    ├── SKILL.md                  # test 技能定义（YAML frontmatter + 执行说明）
    └── test.ts                   # 打印 Hello World 的示例 TypeScript 脚本
base/                             # 传统 4 工具对照组与长程 A/B 对比脚本
tests/
├── event.test.ts                 # 事件 Schema 校验、EventBus 屏障、BlockSnippet 聚合与 Feature 回滚单测
├── session.test.ts               # 外部事件驱动多轮大循环、KV Cache 复用与串行队列防并发单测
├── sandbox.test.ts               # 沙箱隔离、并发、超时、取消、内存/输出限制单测
├── skill.test.ts                 # SKILL.md 目录加载、多目录覆盖与 test 技能脚本端到端单测
├── logger.test.ts                # JSONL 事件日志特性落盘完整性与顺序一致性单测
├── resume.test.ts                # 磁盘恢复、崩溃残行修复、分叉续写与幂等重放单测
├── workflow.test.ts              # 极简 DAG 拓扑校验、并发调度、条件分支与 AgentRuntime 节点单测
├── tui.test.ts                   # pi-tui 思考流、工具卡片与中文流式 Markdown 渲染单测
└── agent.test.ts                 # 四层契约解耦、AgentLoop、流式消费与独立 SkillFeature 端到端单测
```

## 快速开始

```sh
cp .env.example .env      # 填写 KIMI_API_KEY（默认 kimi-code-plan-cn/k3.2-flash，思考强度 high）
npm install
npm run typecheck
npm test
npm run agent -- --list-models       # 查看所有已配置的云端商业模型（实时对接 models.dev）与本地模型
npm run agent -- --list-sessions     # 查看磁盘已持久化的历史会话（~/.myhelper/logs/*.jsonl）
npm run agent -- --resume=last       # 从最近一次历史会话恢复并续聊（加 --fork 分叉新日志）
npm run tui                          # 启动内置 pi-tui 交互界面（支持 /model 切换模型与 /resume 恢复会话）
npm run tui -- --resume=last         # 启动 TUI 并直接从磁盘恢复最近一次会话
npm run agent -- --cwd=. --verbose "检查 package.json，简要概括项目依赖与脚本"
npm run agent -- --model omlx/Qwen4-35B-A3B-oQ4e-mtp --reasoning-effort xhigh "使用本地 oMLX 模型运行"
npm run agent -- --cwd=. --verbose   # 不传任务文本即进入纯文本多轮交互式大循环（/exit 或 Ctrl+D 退出）
```

## 沙箱特性

- **纯 WASM 隔离**：每次 `run_js` 在复用 `Worker` 线程内创建全新的 QuickJS `Runtime` + `Context`（64 MiB 堆上限、1 MiB 栈上限），脚本之间全局变量与原型链完全隔离，无 Node `process` / `require` / `fetch`。
- **并发工具编排**：支持在单段脚本里用 `Promise.all` 并发调用 `tools.read` / `write` / `edit` / `bash` / `list` / `call`。
- **双重超时与取消保护**：QuickJS 内置中断器及时打断同步死循环，主线程定时器与 `AbortSignal` 兜底终止卡死 Worker 并联动清理运行中的 `bash` 进程组。
