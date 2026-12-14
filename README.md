# myHelperCore

极简的 Code-Mode Agent Core：仅向模型暴露唯一的 `run_js` 工具，在独立 `Worker` 线程的 **QuickJS (WASM)** 沙箱中执行脚本，并通过消息桥接按需调用宿主工具。

## 目录结构

```text
src/
├── type/
│   ├── agent.ts          # Agent 配置、步骤与结果类型定义
│   └── tools.ts          # 宿主工具入参/出参与领域工具类型定义
├── index.ts              # CLI 入口
├── model.ts              # OpenAI-compatible / oMLX 模型接入（读取 .env）
├── metrics.ts            # 跨文件共享的运行指标辅助函数
├── agent.ts              # Agent 主循环、系统提示词与指标统计
├── tools.ts              # 宿主基础工具实现（read / write / edit / bash）
└── sandbox/
    ├── type/
    │   ├── protocol.ts   # 主线程 <-> Worker 通信协议类型
    │   └── runtime.ts    # QuickJS 沙箱运行期内部类型
    ├── runner.ts         # QuickJsRunner（懒加载 Worker、FIFO 调度、超时/取消、工具分发）
    └── worker.ts         # Worker 线程内运行 QuickJS WASM 沙箱
tests/
├── sandbox.test.ts       # 沙箱隔离、并发、超时、取消、内存/输出限制单测
└── agent.test.ts         # Agent 主循环与工具注册单测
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
