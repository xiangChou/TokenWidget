# Implementation Plan

These tasks describe work that is already implemented. They were marked complete on 2026-12-03 when this spec was added as a record of the existing feature. Do not re-implement them unless a later change requires it.

- [x] 1. Define the Electron shell and IPC boundary
  - Window placement on the right edge, drag persistence, theme, and autostart live in `main.js`.
  - Expose only `preload.js` APIs; reject non-widget IPC with `fromWidget`.
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_

- [x] 2. Define providers and refresh orchestration
  - Provider list and units in `usage-service.js`, including the 今日 stat cell.
  - Isolated per-provider failure so one ring can fail without blocking the others.
  - _Requirements: 2.1, 2.2, 2.7, 4.1_

- [x] 3. Read official local credentials and usage APIs
  - Cursor, DeepSeek, Trae, and Kiro readers reuse on-machine login state or an API key.
  - No in-widget browser login; no credentials in logs.
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 2.3, 2.4, 2.5, 2.6_

- [x] 4. Render rings and status labels
  - Renderer draws one ring or stat cell per provider definition.
  - Map network-guard reasons to short Chinese labels.
  - Poll on an interval of about 60 seconds.
  - _Requirements: 2.1, 2.2, 4.2, 4.3_

- [x] 5. Add tests and syntax checks
  - Credits cache and Kiro usage tests, plus `npm run check` entries for the new modules.
  - _Requirements: 3.5, 4.1_
