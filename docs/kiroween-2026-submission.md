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

Kiro steering documents live at `/.kiro/steering/` in the repo root:

- `product.md`: what the widget is, the quota-ring vs ledger split, and the Electron process layout
- `workflow.md`: how to start, check, and test the app, and which local files must not be touched
- `network-guard.md`: the mandatory path for outbound requests and external processes, including timeouts and cooldown rules learned the hard way
- `code-conventions.md`: CommonJS-only stack, preload IPC isolation, and fault-tolerant reads
- `token-ledger.md`: how today / heatmap / lifetime totals are computed, timezone handling, and test isolation

This submission uses Kiro steering to keep later changes consistent with those rules. The repo does not currently include Kiro specs or agent hooks. Kiro is also one of the providers shown in the quota rings (`kiro-usage.js`), reading local Kiro CLI or IDE login state and the official usage-limits API.

## Still needed before submit

- Public GitHub repository with this LICENSE visible, and `/.kiro` at the root (not gitignored)
- Public YouTube demo, under 3 minutes, showing the widget running on Windows
- Working app URL: for this desktop app, the public repo URL plus run instructions (and a Release download if one is published)
- Paste the description and Kiro write-up into the Devpost form, and select a category
