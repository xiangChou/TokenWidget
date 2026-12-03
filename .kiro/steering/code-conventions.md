---
inclusion: always
---

# 代码约定

- CommonJS（`require` / `module.exports`），不引入 TypeScript、打包器或框架。
- 沿用现有文件的缩进、引号和命名风格。不做无关的重构。
- 渲染进程只通过 `preload.js` 暴露的接口与主进程通信。新增 IPC 要同时改 `main.js`、`preload.js`，并在 `main.js` 用 `fromWidget(event)` 校验来源。
- 校验所有来自渲染进程和外部接口的输入。凭据、Token、API Key 不写入代码、日志或错误信息。
- 读取外部数据（SQLite、日志、JSON）时容错：文件缺失、格式异常、字段为空都不能让整个刷新失败，单个来源失败只影响自己的圆环。
- 用户界面状态用简短中文标签，例如「已暂停」「冷却中」「读取中」「缓存」。
- 新增或修改行为时同步补测试。测试放在 `test/`，使用 `node:test`。