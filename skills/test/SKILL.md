---
name: test
description: 运行 test 技能附带的 test.ts 脚本，输出 Hello World
---

当需要执行或验证 `test` 技能时，请按以下步骤操作：

1. 查看本技能目录（见 `<skill>` 标签上的 `dir` 属性），其中包含附带脚本 `test.ts`。
2. 在 `run_js` 中通过 `tools.bash` 执行 `node "<dir>/test.ts"`。
3. 确认 `exitCode === 0` 且标准输出包含 `Hello World` 后，将脚本实际输出简洁汇报给用户。
