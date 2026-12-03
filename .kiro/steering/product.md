---
inclusion: always
---

# 产品与技术栈

TokenWidget 是贴在 Windows 屏幕右边缘的桌面小组件（Electron 38，纯 JavaScript，CommonJS，无构建步骤），显示 AI 订阅服务的用量。

## 两大功能
1. **额度环**：Cursor、DeepSeek、Trae、Qoder、Kiro 等服务商的剩余额度或积分。
   - 文件：`usage-service.js`、`credits-service.js`、`kiro-usage.js`。
2. **Token 账本与热力图**：汇总本地日志（cc-switch、Codex transcript、Opencode、Zed、Qoder、Cursor）。
   - 文件：`token-ledger.js`（`buildUsage`）、`token-history.js`、`token-time.js`、`codex-files.js`、`opencode-db.js`、`qoder-logs.js`。
   - 磁盘缓存：`.cache/usage-ledger.json`。

## 进程结构
- `main.js`：主进程，IPC 处理（`usage:*`、`app:*`）。
- `preload.js`：唯一的主进程/渲染进程桥接层。
- `renderer/`：`index.html`、`app.js`、`styles.css`，不直接访问 Node。

## 依赖
- 运行时仅 `node-sqlite3-wasm`，开发依赖仅 `electron`。新增依赖需先说明理由。

## 语言
- 用户界面文案、代码注释、文档使用中文。标识符使用英文。