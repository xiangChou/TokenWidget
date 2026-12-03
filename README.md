# TokenWidget

A right-edge Windows desktop notch that shows remaining quota on AI subscriptions, plus a local token ledger and heatmap.

Windows 屏幕右边缘的桌面用量小组件：查看各家 AI 订阅剩余额度，并汇总本机 Token 账本与热力图。

## Features

- **Quota rings** for providers such as Cursor, DeepSeek, Trae, Qoder, and Kiro. The widget reads credentials already present on the machine; you do not sign in again inside the widget.
- **Token ledger and 5-month heatmap** from local logs (cc-switch, Codex transcripts, OpenCode, Zed, Qoder, Cursor).
- **Network guard** (`net-guard.js`) for outbound requests and external processes: concurrency limits, timeouts, cooldown, and per-provider pauses.
- Day boundary defaults to `Asia/Shanghai` and does not follow the OS timezone.

## Requirements

- Windows
- [Node.js](https://nodejs.org/) (the project was last developed on Node 24)
- npm

## Run

```bash
cd TokenWidget
npm install
copy usage-config.example.json usage-config.json
npm start
```

`npm start` and `npm run dev` launch Electron after clearing `ELECTRON_RUN_AS_NODE`. Do not invoke the Electron binary directly.

- Syntax check: `npm run check`
- Tests: `npm test`

## Configuration

Copy `usage-config.example.json` to `usage-config.json` and edit locally. `usage-config.json` is gitignored because it can contain machine-specific settings. The example file documents each provider:

- Cursor / Kiro: reuse official client or CLI login state already on the machine
- DeepSeek: `DEEPSEEK_API_KEY` or a key in `~/.codex-usage-tracker.json`
- Network: toggle all outbound calls, or block individual providers

Do not commit `usage-config.json`, `.cache/`, or local backups.

## Kiro

The repository includes `.kiro/` at the repo root (do not gitignore it):

- `steering/`: product, workflow, network guard, code conventions, and token-ledger rules
- `specs/`: feature specs for quota rings, the token ledger, and the network guard
- `hooks/`: agent hooks that protect local config, syntax-check saved JavaScript, and keep new files consistent with the project conventions

## License

MIT
