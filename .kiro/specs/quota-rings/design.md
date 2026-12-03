# Design Document

## Overview

The quota-ring UI is an Electron 38 main process plus a sandboxed renderer. The main process reads local credentials and official APIs, then sends a compact snapshot to the renderer. The renderer never talks to Node or the network directly.

This design matches the current code. It was written on 2026-12-03 as a record of the existing architecture.

## Architecture

```mermaid
flowchart TD
  renderer["renderer/ app.js styles.css"] -->|preload IPC| preload["preload.js"]
  preload --> main["main.js fromWidget IPC"]
  main --> usage["usage-service.js"]
  usage --> credits["credits-service.js"]
  usage --> kiro["kiro-usage.js"]
  usage --> history["token-history.js readTodayUsage"]
  credits --> guard["net-guard.js"]
  kiro --> guard
  usage --> guard
  usage --> local["Local official login stores and usage-config.json"]
```

- `main.js` owns the window, theme, autostart, dragging, and IPC (`usage:refresh`, `usage:fingerprint`, `usage:tokens`, `app:*`, `window:*`).
- `preload.js` is the only bridge. New IPC must be added in `main.js` and `preload.js` together, and must be checked with `fromWidget(event)`.
- `usage-service.js` defines the provider list and orchestrates refresh. Provider ids and units live there so the renderer can draw one ring or stat cell per definition without hard-coding vendors.
- Outbound HTTP and external processes must go through `net-guard.js`. See the `network-guard` spec.

## Provider map

| id | UI name | Unit | Source |
| --- | --- | --- | --- |
| `cursor` | Cursor | percent | Local Cursor credential, official dashboard usage |
| `cursor-api` | Cursor API | percent | Same Cursor credential, API quota bucket |
| `deepseek` | DeepSeek | currency | API key, official balance API |
| `trae-credits` | Trae 积分 | credits, full ring 5000 | Local Trae credential |
| `kiro` | Kiro | credits, full ring 4500 (`KIRO_CREDIT_TOTAL`) | Local Kiro CLI or IDE login, Get-Usage-Limits |
| `qoder-today` | 今日 | tokens-today, `stat: true` | Cursor official daily aggregate plus local ledger (including Qoder logs) |

Network-guard keys used by these calls are `cursor`, `cursor-today`, `deepseek`, `trae`, and `kiro`. They are not always identical to the ring ids.

## Data flow

```mermaid
sequenceDiagram
  participant R as Renderer
  participant P as preload.js
  participant M as main.js
  participant U as usage-service
  participant G as net-guard
  R->>P: refreshUsage
  P->>M: usage:refresh
  M->>M: fromWidget
  M->>U: refreshAll
  U->>G: guardedFetch or guardedRun per provider
  G-->>U: value or error.reason
  U-->>M: snapshot
  M-->>R: rings, labels, today cell
```

## Error handling

- Missing files, empty fields, and parse errors in one source must not fail the whole refresh.
- Guard reasons (`paused`, `cooldown`, `busy`, `timeout`, `pending`) become short Chinese labels in the UI.
- Credentials stay out of logs and thrown messages.

## Testing

- `test/credits-cache.test.js` and `test/kiro-usage.test.js` cover cache and Kiro payload parsing.
- Run `npm run check` and `npm test`. Do not start the user's running Electron process while testing.
