# Requirements Document

## Introduction

This feature spec documents the outbound network and process guard as it is already implemented in `net-guard.js`. It is a formal record of existing behavior, written on 2026-12-03, and complements `.kiro/steering/network-guard.md`. This spec was not used to generate the original application.

## Requirements

### Requirement 1: Single outbound path

**User Story:** As a user, I want every vendor call to share one guard, so that a slow or failing provider cannot stall the whole widget.

#### Acceptance Criteria

1. THE SYSTEM SHALL send all outbound HTTP through `guardedFetch` and all external processes through `guardedRun`.
2. THE SYSTEM SHALL NOT call `fetch()`, `child_process.spawn`, or `exec` directly for provider usage queries.
3. WHEN a new provider is added, THE SYSTEM SHALL register a stable guard key before making calls. Current keys are `cursor`, `cursor-today`, `deepseek`, `trae`, and `kiro`.

### Requirement 2: Switches, slots, timeouts, and cooldown

**User Story:** As a user, I want to pause all or some outbound calls, and I want hard limits, so that a hanging SDK or API cannot freeze the UI.

#### Acceptance Criteria

1. WHEN `usage-config.json` `network.enabled` is false, THE SYSTEM SHALL reject outbound work with reason `paused` and THE SYSTEM SHALL send no request.
2. WHEN a provider is listed in `network.blockedProviders`, THE SYSTEM SHALL reject only that provider with reason `paused`.
3. THE SYSTEM SHALL limit concurrent guarded work to a default of 3 slots, with a queue timeout (default 12 seconds) that fails with reason `busy` when no slot is free in time.
4. THE SYSTEM SHALL apply a hard timeout (default 10 seconds). WHEN the timeout fires, THE SYSTEM SHALL fail with reason `timeout`, and THE SYSTEM SHALL kill an entire spawned process tree (`taskkill /T /F`) rather than only the child process.
5. AFTER a failure, THE SYSTEM SHALL apply exponential cooldown from `failureCooldownMs` (default 60 seconds) up to `maxCooldownMs` (default 30 minutes). During cooldown THE SYSTEM SHALL fail with reason `cooldown` and THE SYSTEM SHALL NOT send a request.
6. THE SYSTEM SHALL enforce `minIntervalMs` (default 2000) only as a debounce. THE VALUE SHALL stay far below the renderer's 60-second poll interval so a normal refresh is not labeled 「冷却中」.

### Requirement 3: Predictable errors and configuration

**User Story:** As a developer, I want typed failure reasons and a documented config surface, so that the UI and future changes stay consistent.

#### Acceptance Criteria

1. THE SYSTEM SHALL attach `error.reason` as one of `paused`, `cooldown`, `busy`, `timeout`, or `pending` (and transport reasons such as `http` when a request runs and fails).
2. THE SYSTEM SHALL read guard settings from the `network` section of `usage-config.json`, with changes taking effect on the next refresh.
3. WHEN documenting new network fields, THE SYSTEM SHALL update `usage-config.example.json` and THE SYSTEM SHALL NOT edit the user's `usage-config.json`.
