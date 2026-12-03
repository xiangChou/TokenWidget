# Kiroween 2026 提交文案草稿

把下面内容贴到 [Kiroween Devpost](https://kiroween.devpost.com/) 的提交表。官方截止为周五 14:00 PT（上海时间周六 06:00）。项目有提交期前已存在文件的资格风险，提交人已确认接受该风险。

## 建议组别

**Frankenstein**：把多个原本互不相关的本地用量来源（Cursor、DeepSeek、Trae、Qoder、Kiro、cc-switch、Codex、OpenCode、Zed）缝进同一个屏幕右缘小组件。

若更想强调界面完成度，也可改投 Costume Contest。一个项目只能参加一个主组别。

## Text description

TokenWidget is a Windows desktop notch that sits on the right edge of the screen. It shows remaining quota for AI subscriptions (Cursor, DeepSeek, Trae, Qoder, Kiro, and others) as rings, and it builds a local token ledger with a five-month heatmap from logs already on the machine (cc-switch, Codex transcripts, OpenCode, Zed, Qoder, Cursor).

The widget does not ask you to sign in again. It reuses credentials and login state already stored by the official clients and CLIs. All outbound requests and helper processes go through a network guard with concurrency limits, hard timeouts, backoff, and per-provider pauses, so a slow or failing provider cannot stall the rest of the UI.

It is a small Electron 38 app written in plain JavaScript (CommonJS), with no bundler. Run it with `npm install` and `npm start`.

TokenWidget 是贴在 Windows 屏幕右边缘的桌面小组件。它用圆环显示各家 AI 订阅的剩余额度，并读取本机已有日志，汇总 Token 账本和近 5 个月热力图。组件不会在内部再登录一次，而是复用官方客户端或 CLI 已经留下的登录态。所有外联和外部进程都走网络护栏，避免某一个服务商拖垮整个界面。

## How Kiro was used

The repository keeps Kiro artifacts at the repo root, and `.kiro` is not gitignored.

Steering documents in `/.kiro/steering/` describe the product split, start/check/test workflow, network-guard rules, CommonJS and IPC conventions, and token-ledger accounting rules. These files were already in the project before this submission was prepared.

Feature specs in `/.kiro/specs/` formalize the behavior that is already implemented:

- `quota-rings`: the desktop notch, quota rings, and the "today" stat cell
- `token-ledger`: the local ledger, five-month heatmap, timezone and dedupe rules
- `network-guard`: the mandatory path for outbound requests and external processes

These specs were added during submission preparation to capture the existing design in Kiro's requirements / design / tasks format. They were not used to generate the original application. All implementation tasks are marked complete. Future changes should keep the specs in sync.

Agent hooks in `/.kiro/hooks/` are also new. They exist so later Kiro sessions follow the same rules:

- do not edit `usage-config.json`, caches, backups, or credentials
- syntax-check JavaScript after the agent saves a file
- when a new `.js` file is created, update `npm run check` / `npm test` and stay on CommonJS
- when ledger files change, keep parser version, timezone, and isolated tests consistent

Kiro is also one of the providers shown in the quota rings (`kiro-usage.js`). The widget reads local Kiro CLI or IDE login state and calls the official usage-limits API. The repo does not include Kiro Crew, MCP, or property-based testing.

## Still needed before submit

- Public GitHub repository with this LICENSE visible, and `/.kiro` at the root (not gitignored)
- Public YouTube demo, under 3 minutes, showing the widget running on Windows
- Working app URL: for this desktop app, the public repo URL plus run instructions (and a Release download if one is published)
- Paste the description and Kiro write-up into the Devpost form, and select a category
