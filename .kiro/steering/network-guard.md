---
inclusion: always
---

# 网络与外部进程规范

所有出站请求和外部进程必须经过 `net-guard.js`。

- 请求用 `guardedFetch`，外部进程用 `guardedRun`。不要直接调用 `fetch()`、`child_process.spawn` 或 `exec`。
- 护栏提供：总开关、按服务商开关、全局并发槽（默认 3）、硬超时（默认 10s，Qoder 25s）、失败指数退避熔断（60s 到 30min）、最小间隔、排队超时。
- 错误带 `error.reason`（`paused`、`cooldown`、`busy`、`timeout`、`pending`），界面据此显示圆环标签。
- 服务商 key 固定为：`cursor`、`cursor-today`、`deepseek`、`trae`、`qoder`、`kiro`。新增服务商先登记 key。
- 配置在 `usage-config.json` 的 `network` 段，下一轮刷新生效。`enabled:false` 停止全部外联，`blockedProviders` 单独停用服务商。

## 必须遵守的经验
- `minIntervalMs` 必须远小于渲染进程 60s 的轮询间隔，否则护栏会把正常刷新判为冷却，圆环变空。默认 2000，只防连点。
- 重型查询（Qoder SDK 会拉起约 600MB 守护进程）不能拖住其他圆环。使用 `Promise.race` 加宽限时间，超时返回 `reason:'pending'`，后台结果留给下一轮。
- 超时后杀掉整个进程树（`taskkill /T /F`），不要只杀子进程。
- 超时不是瞬时错误，不要立刻重试。
- 缓存使用单飞加 TTL。失败结果只短时间缓存（约 20s），退避交给护栏。
- 超时、冷却、排队、读取失败时沿用上次成功读数并标「缓存」。`paused`、未登录、缺 Key、登录失效、无记录不兜底。
- 同步系统调用（如 `reg query`）要加缓存，不要在每轮刷新里重复执行。