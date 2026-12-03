# Requirements Document

## Introduction

This feature spec documents the TokenWidget desktop notch and quota rings as they are already implemented. It is a formal record of existing behavior, written on 2026-12-03 for later Kiro sessions and for the Kiroween submission. It was not used to generate the original application.

TokenWidget is a Windows right-edge desktop widget. It shows remaining quota for AI subscriptions the user already uses on the machine, without a second sign-in inside the widget.

## Requirements

### Requirement 1: Desktop notch

**User Story:** As a Windows user who juggles several AI subscriptions, I want a compact widget on the right edge of the screen, so that I can see remaining quota without opening each vendor's dashboard.

#### Acceptance Criteria

1. WHEN the application starts on Windows, THE SYSTEM SHALL show a desktop notch along the right edge of the current display.
2. WHEN the user drags the notch horizontally, THE SYSTEM SHALL move it along the top or right edge and persist the last position for the next launch.
3. WHEN the user chooses a light or dark theme, THE SYSTEM SHALL apply the theme without requiring the rings to be redrawn from scratch, using paired accent colors for dark and light backgrounds.
4. WHEN the user enables or disables open-at-login, THE SYSTEM SHALL update the Electron login item accordingly.
5. THE SYSTEM SHALL talk to the renderer only through `preload.js`. THE SYSTEM SHALL reject IPC that does not come from the widget window (`fromWidget`).

### Requirement 2: Quota rings and the today cell

**User Story:** As a user, I want one ring or cell per provider, so that I can compare remaining Cursor, Cursor API, DeepSeek, Trae, and Kiro quota at a glance, plus today's token use.

#### Acceptance Criteria

1. THE SYSTEM SHALL render rings for `cursor`, `cursor-api`, `deepseek`, `trae-credits`, and `kiro`.
2. THE SYSTEM SHALL render `qoder-today` (label: 今日) as a stat cell with a title and a value, not as a ring.
3. WHEN Cursor or Cursor API quota is available, THE SYSTEM SHALL express the ring as a remaining percentage.
4. WHEN DeepSeek balance is available, THE SYSTEM SHALL express the ring in currency units against the configured budget.
5. WHEN Trae credits are available, THE SYSTEM SHALL fill the ring from remaining credits against a full ring of 5000 credits.
6. WHEN Kiro credits are available, THE SYSTEM SHALL fill the ring from remaining credits against a full ring of 4500 credits, using plan credits plus unexpired bonus and trial credits as documented in `usage-config.example.json`.
7. WHEN today's usage is available, THE SYSTEM SHALL show today's token total in the 今日 cell.

### Requirement 3: Reuse local credentials

**User Story:** As a user who is already signed in to official clients, I want the widget to reuse that login state, so that I do not have to sign in again inside the widget.

#### Acceptance Criteria

1. THE SYSTEM SHALL NOT present a browser sign-in window or scrape a vendor dashboard in a browser.
2. WHEN Cursor credentials exist in the official desktop or CLI stores on the machine, THE SYSTEM SHALL use them to call the official Cursor usage endpoint.
3. WHEN a DeepSeek API key is present in `DEEPSEEK_API_KEY` or `~/.codex-usage-tracker.json`, THE SYSTEM SHALL use it to call the official DeepSeek balance API.
4. WHEN Trae or Kiro login state exists in the official local stores, THE SYSTEM SHALL use that state to call the official usage APIs (Kiro via Get-Usage-Limits).
5. THE SYSTEM SHALL NOT write credentials, tokens, or API keys into source, logs, or error messages.
6. WHEN a credential is missing or expired, THE SYSTEM SHALL show a short Chinese status (for example 「需要登录」 or Kiro's 「未检测到本机 Kiro 登录信息」 / 「Kiro 登录已失效，请重新打开 Kiro 登录」) and THE SYSTEM SHALL leave other providers unaffected.

### Requirement 4: Isolated refresh failures

**User Story:** As a user, I want one failing provider to stay isolated, so that the rest of the widget still updates.

#### Acceptance Criteria

1. WHEN a single provider cannot be read, THE SYSTEM SHALL keep refreshing the other providers and rings.
2. WHEN the network guard rejects or delays a call, THE SYSTEM SHALL show a short Chinese ring label that matches the reason, such as 「已暂停」「冷却中」「读取中」 or 「缓存」.
3. WHEN the renderer polls for updates, THE SYSTEM SHALL use a cadence of about 60 seconds, and THE SYSTEM SHALL NOT treat a normal poll as a cooldown event.
