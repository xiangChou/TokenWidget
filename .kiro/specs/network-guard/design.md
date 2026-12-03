# Design Document

## Overview

`net-guard.js` is a process-wide gate in front of every vendor query. A refresh asks several providers at once. Without a gate, retries and heavy helper processes can exhaust sockets and memory. The guard provides a global switch, per-provider blocks, a concurrency pool, hard timeouts, failure cooldown, and a short minimum interval.

This design matches the current code. It was written on 2026-12-03 as a record of the existing architecture.

## Architecture

```mermaid
sequenceDiagram
  participant U as usage or credits or kiro
  participant G as net-guard
  participant N as Official API or process
  U->>G: guardedFetch or guardedRun(key)
  G->>G: enabled, blockedProviders, cooldown, minInterval, slot
  alt rejected
    G-->>U: error.reason paused, cooldown, or busy
  else accepted
    G->>N: request or process with timeout signal
    alt timeout
      G->>N: kill process tree if one was started
      G-->>U: error.reason timeout
    else ok or http error
      N-->>G: result
      G-->>U: value or transport error
    end
  end
```

## Defaults

From `net-guard.js`: `enabled: true`, `maxConcurrent: 3`, `timeoutMs: 10000`, `minIntervalMs: 2000`, `failureCooldownMs: 60000`, `maxCooldownMs: 1800000`, `queueTimeoutMs: 12000`, `blockedProviders: []`.

Public API: `guardedFetch`, `guardedRun`, `configureNetwork`, `networkStatus`, `netError`.

## Error handling

- Timeout is not a transient blip. Do not immediately retry the same key; let cooldown work.
- Failed results may be cached briefly by callers (about 20 seconds). Backoff itself belongs to the guard.
- Heavy work that cannot finish inside the budget should fail with `pending` and leave a background result for the next refresh, rather than blocking other rings. Only implement that path where the current code already does so.

## Testing

Guard behavior is covered indirectly by provider tests and by manual checks of ring labels. New guard rules should get focused tests under `test/` and a `node --check` entry in `package.json`.
