# Design Document

## Overview

The ledger is a pure roll-up over local logs. `token-history.js` discovers and caches file reads; `token-ledger.js` `buildUsage` is the only place that produces today, the 5-month window, and lifetime totals. Timezone math lives in `token-time.js`.

This design matches the current code (ledger version 2, parser version 2). It was written on 2026-12-03 as a record of the existing architecture.

## Architecture

```mermaid
flowchart TD
  history["token-history.js collect"] --> codex["codex-files.js"]
  history --> opencode["opencode-db.js"]
  history --> qoder["qoder-logs.js"]
  history --> cc["cc-switch logs and rollups"]
  history --> zed["Zed threads"]
  history --> cursor["Cursor overlay"]
  history --> ledger["token-ledger.js buildUsage"]
  time["token-time.js dayKey and day bounds"] --> ledger
  history --> cache[".cache/usage-ledger.json"]
  ledger --> ui["usage:tokens and 今日 cell"]
```

## Accounting rules

- Day keys come from `token-time.js`, not from the OS clock's zone.
- `realTotal` is fresh input + output + cache creation + cache read. Source-specific cache and reasoning fields differ; change them only after reading the audit tables.
- Dedupe: unique request / event ids; native vs cc-switch proxy rows within 600 seconds with the same token counts keep the native row.
- Cursor history may be today-only. When coverage is partial, the result is marked inexact.
- `migrateLedger` drops a cached ledger when `version` or `parserVersion` does not match. Old and new definitions are never added together.

## Error handling

- Missing or unreadable logs yield empty contributions, not a failed refresh.
- Inexact data carries `inexact` and a short reason list. The UI may show an approximation cue, but it must not invent replacements.

## Testing

- `test/token-accounting.test.js` covers day bounds, source sums, dedupe, and parser-version invalidation.
- Tests must set `TOKEN_WIDGET_ISOLATED=1` and pass fixture paths.
