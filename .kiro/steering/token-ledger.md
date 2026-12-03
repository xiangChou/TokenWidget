---
inclusion: fileMatch
fileMatchPattern: "{token-*.js,codex-files.js,opencode-db.js,qoder-logs.js,test/token-accounting.test.js}"
---

# Token 账本规范

详细依据见 `docs/token-accounting-audit-20261107.md`。

- 今日、热力图窗口、lifetime 都由 `token-ledger.js` 的 `buildUsage` 生成。窗口是 5 个公历月，终点为配置时区的今天。
- `today` 等于今天日键的格子，`bySource` 相加必须等于 `today`。
- 日界由 `token-time.js` 决定。优先级：调用参数、`TOKEN_WIDGET_TIMEZONE`、`usage-config.json` 的 `timezone`、`%USERPROFILE%\.codex-usage-tracker.json`，最后 `Asia/Shanghai`。不要跟随系统时区。
- 真实总量 = fresh input + output + cache creation + cache read。各来源的缓存与 reasoning 口径不同，改动前先读审计文档的对应表格，不要凭印象合并。
- 去重：同一请求 id 只计一次，改名副本和重放行靠事件 id 去重。本机日志与 cc-switch 代理行在 600 秒内 token 数相同时只保留本机侧。
- 无法精确的数据必须标近似（approximate 标记），不要编造日期或数值。
- 改变解析口径时提升 `parserVersion`。旧账本整份丢弃，不与新口径相加。
- 读取用户数据一律只读。
- 测试必须设置 `TOKEN_WIDGET_ISOLATED=1` 并传 fixture 路径，不能读取用户真实的 `~/.cc-switch`、`~/.codex`、`~/.qoder`、Zed 或 Opencode 数据库。