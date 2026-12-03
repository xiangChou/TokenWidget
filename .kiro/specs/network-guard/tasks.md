# Implementation Plan

These tasks describe work that is already implemented. They were marked complete on 2026-12-03 when this spec was added as a record of the existing feature. Do not re-implement them unless a later change requires it.

- [x] 1. Implement the shared guard API
  - Export `guardedFetch`, `guardedRun`, `configureNetwork`, `networkStatus`, and typed `error.reason` values.
  - _Requirements: 1.1, 1.2, 3.1_

- [x] 2. Enforce switches, slots, timeout, cooldown, and min interval
  - Apply the documented defaults and kill a timed-out process tree on Windows.
  - Keep `minIntervalMs` as a debounce below the 60-second UI poll.
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6_

- [x] 3. Route existing providers through the guard
  - Use keys `cursor`, `cursor-today`, `deepseek`, `trae`, and `kiro`.
  - _Requirements: 1.3_

- [x] 4. Document the `network` config in the example file only
  - Update `usage-config.example.json`; do not edit the user's `usage-config.json`.
  - _Requirements: 3.2, 3.3_
