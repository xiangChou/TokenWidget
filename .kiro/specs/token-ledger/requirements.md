# Requirements Document

## Introduction

This feature spec documents the local token ledger and heatmap as they are already implemented. It is a formal record of existing behavior, written on 2026-12-03. Detailed accounting rules also live in `.kiro/steering/token-ledger.md` and `docs/token-accounting-audit-20261107.md`. This spec was not used to generate the original application.

## Requirements

### Requirement 1: Unified ledger window

**User Story:** As a user who works in several AI tools, I want one ledger and heatmap for local usage, so that I can see today and recent months in a single place.

#### Acceptance Criteria

1. THE SYSTEM SHALL build today, the heatmap window, and lifetime totals with `token-ledger.js` `buildUsage`.
2. THE SYSTEM SHALL use a heatmap window of 5 calendar months ending on "today" in the configured timezone.
3. THE SYSTEM SHALL make `today` equal the bucket for the current day key.
4. THE SYSTEM SHALL make the sum of `bySource` equal `today`.
5. THE SYSTEM SHALL include local sources for cc-switch, Codex transcripts, OpenCode, Zed, Qoder, and Cursor when those logs exist.

### Requirement 2: Timezone day boundary

**User Story:** As a user in China, I want usage days to follow a stable timezone, so that "today" does not jump when the OS timezone changes.

#### Acceptance Criteria

1. THE SYSTEM SHALL resolve the timezone in this order: call options, `TOKEN_WIDGET_TIMEZONE`, `usage-config.json` `timezone`, `%USERPROFILE%\.codex-usage-tracker.json`, then `Asia/Shanghai`.
2. THE SYSTEM SHALL NOT follow the operating-system timezone when none of those values is set.
3. WHEN a configured timezone is invalid, THE SYSTEM SHALL fall back to `Asia/Shanghai` and mark the result with a timezone fallback / inexact flag rather than inventing timestamps.

### Requirement 3: Honest accounting

**User Story:** As a user, I want totals that follow a documented token definition and that admit approximation, so that I can trust the heatmap.

#### Acceptance Criteria

1. THE SYSTEM SHALL compute a real total as fresh input + output + cache creation + cache read, following the per-source tables in the audit document.
2. THE SYSTEM SHALL count a request id only once, and THE SYSTEM SHALL dedupe rename copies and replay rows by event id.
3. WHEN a native local log and a cc-switch proxy row fall within 600 seconds and have the same token counts, THE SYSTEM SHALL keep the native side only.
4. WHEN a value cannot be known exactly, THE SYSTEM SHALL mark it approximate (inexact) and THE SYSTEM SHALL NOT invent dates or numbers.
5. WHEN the parse definition changes, THE SYSTEM SHALL bump `parserVersion`, discard the old ledger, and THE SYSTEM SHALL NOT add old-cache totals to the new definition.
6. THE SYSTEM SHALL read user logs and databases as read-only.

### Requirement 4: Isolated tests

**User Story:** As a developer, I want tests that never touch my real home-directory logs, so that running `npm test` cannot alter or depend on live data.

#### Acceptance Criteria

1. WHEN tests run, THE SYSTEM SHALL set `TOKEN_WIDGET_ISOLATED=1` and use fixture paths.
2. THE SYSTEM SHALL NOT read the developer's real `~/.cc-switch`, `~/.codex`, `~/.qoder`, Zed, or OpenCode databases during tests.
