# Implementation Plan

These tasks describe work that is already implemented. They were marked complete on 2026-12-03 when this spec was added as a record of the existing feature. Do not re-implement them unless a later change requires it.

- [x] 1. Centralize timezone and day-key helpers
  - Implement resolution order and `Asia/Shanghai` default in `token-time.js`.
  - _Requirements: 2.1, 2.2, 2.3_

- [x] 2. Implement `buildUsage` as the single roll-up
  - Today, 5-month window, lifetime, `bySource`, inexact flags, and parser-version migration.
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 3.1, 3.4, 3.5_

- [x] 3. Read local sources as read-only and merge them
  - cc-switch, Codex, OpenCode, Zed, Qoder, and Cursor, with id and native/proxy dedupe.
  - _Requirements: 1.5, 3.2, 3.3, 3.6_

- [x] 4. Cache the ledger safely
  - Store `.cache/usage-ledger.json` and discard it when `parserVersion` changes.
  - _Requirements: 3.5_

- [x] 5. Add isolated accounting tests
  - `test/token-accounting.test.js` with `TOKEN_WIDGET_ISOLATED=1` and fixtures.
  - _Requirements: 4.1, 4.2_
