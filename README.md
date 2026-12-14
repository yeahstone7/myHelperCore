# myHelperCore

极简的 Code-Mode Agent Core：仅向模型暴露唯一的 `run_js` 工具，在独立 `Worker` 线程的 **QuickJS (WASM)** 沙箱中执行脚本，并通过消息桥接按需调用宿主工具。

## 目录结构

```text
src/
├── contract/                 # 【全局契约层】纯抽象接口与架构规范（零运行时代码，全仓最高稳定层）
│   ├── README.md             # 完整架构文档、三层闭环时序、契约约束与多场景扩展指南
│   ├── index.ts              # 契约统一类型出口
│   ├── context.ts            # 原材料契约：AgentContext、StepMaterial、AgentPromptInput
│   ├── producer.ts           # 生产层契约：AgentProducer
│   ├── consumer.ts           # 消费层契约：StreamConsumer、StreamChunk、ToolExecutionRecord 等
│   ├── agent.ts              # 统一运行配置与标准结果契约：RunAgentOptions、AgentRunResult 等
│   └── tools.ts              # 外部领域工具与宿主原语契约：DomainToolSpec 等
├── context/                  # 【原材料层】提示词、工具 Schema 与对话历史（零副作用）
│   ├── type/context.ts       # 具体实现的局部构造配置
│   ├── conversation.ts       # 通用对话上下文（prepare / commit）
│   └── code-mode.ts          # Code-Mode 系统提示词与 run_js Schema
├── producer/                 # 【生产层】内置 AgentLoop、单步流式推理与指标汇总
│   ├── type/producer.ts      # 具体实现的配置与内部运行态类型
│   └── agent-loop.ts         # AiSdkAgentProducer（仅向内依赖 src/contract/）
├── consumer/                 # 【消费层】一切由模型输出驱动的展示与执行副作用
│   ├── type/consumer.ts      # 具体消费者的局部构造配置
│   ├── composite.ts          # 组合广播与结果聚合消费者
│   ├── console.ts            # 终端 stdout/stderr 全事件打印消费者
│   ├── tool-call.ts          # 通用工具调用消费者
│   ├── run-js.ts             # RunJsConsumer（沙箱执行消费与生命周期管理）
│   └── sandbox/              # QuickJS WASM Worker 隔离沙箱
│       ├── type/
│       │   ├── protocol.ts   # 主线程 <-> Worker 通信协议类型
│       │   └── runtime.ts    # QuickJS 沙箱运行期内部类型
│       ├── runner.ts         # QuickJsRunner（懒加载 Worker、FIFO 调度、超时/取消、工具分发）
│       └── worker.ts         # Worker 线程内运行 QuickJS WASM 沙箱
├── agent.ts                  # 极薄装配入口 runAgent（组装三层运行）
├── index.ts                  # CLI 入口
├── model.ts                  # OpenAI-compatible / oMLX 模型接入（读取 .env）
├── metrics.ts                # 跨文件共享的运行指标辅助函数
└── tools.ts                  # 宿主基础工具实现（read / write / edit / bash）
tests/
├── sandbox.test.ts           # 沙箱隔离、并发、超时、取消、内存/输出限制单测
└── agent.test.ts             # 三层契约解耦、AgentLoop 与流式消费单测
```

## 快速开始

```sh
cp .env.example .env      # 按需填写 OMLX_BASE_URL / OMLX_API_KEY / OMLX_MODEL
npm install
npm run typecheck
npm test
npm run agent -- --cwd=. --verbose "检查 package.json，简要概括项目依赖与脚本"
```

## 沙箱特性

- **纯 WASM 隔离**：每次 `run_js` 在复用 `Worker` 线程内创建全新的 QuickJS `Runtime` + `Context`（64 MiB 堆上限、1 MiB 栈上限），脚本之间全局变量与原型链完全隔离，无 Node `process` / `require` / `fetch`。
- **并发工具编排**：支持在单段脚本里用 `Promise.all` 并发调用 `tools.read` / `write` / `edit` / `bash` / `list` / `call`。
- **双重超时与取消保护**：QuickJS 内置中断器及时打断同步死循环，主线程定时器与 `AbortSignal` 兜底终止卡死 Worker 并联动清理运行中的 `bash` 进程组。
