// One token ledger for today, the heatmap window, and lifetime.
//
// Formulas checked against public source on 2026-11-07:
// - cc-switch v4.0.26 (farion1231/cc-switch, not a token-monitor dependency)
//   real total = fresh input + output + cache creation + cache read
//   https://github.com/farion1231/cc-switch/blob/v4.0.26/src-tauri/src/services/sql_helpers.rs
//   https://github.com/farion1231/cc-switch/blob/v4.0.26/src-tauri/src/services/usage_stats.rs
//   Session/proxy duplicates: same token counts within 600s are one event.
//   Rollup dates are the machine's local civil dates
//   (date(created_at,'unixepoch','localtime')); a complete local day is rolled
//   before its detail rows are deleted.
// - token-monitor v0.87.0 uses OS-local days and tokscale, not cc-switch.db.
//   https://github.com/Javis603/token-monitor/blob/v0.87.0/src/shared/history.js
//   Hit display shape cacheRead/(cacheRead+cacheMiss):
//   https://github.com/Javis603/token-monitor/blob/v0.87.0/src/electron/renderer/toolDetails.js
//
// Reasoning is not a cc-switch column. Codex total_tokens already includes
// whatever the CLI emitted. Qoder adds a separate reasoning field only when
// the event has one. Opencode's tokens_reasoning column is included.
const {
  addCivilDays,
  dayKey,
  osTimeZone,
  shiftCivilMonths,
  startOfDayMs
} = require('./token-time');

const LEDGER_VERSION = 2;
const PARSER_VERSION = 2;
const DEDUP_WINDOW_MS = 10 * 60 * 1000;
const SEMANTICS_LEGACY = 0;
const SEMANTICS_TOTAL = 1;
const SEMANTICS_FRESH = 2;
const CACHE_INCLUSIVE_APPS = new Set(['codex', 'gemini', 'grokbuild']);
const SESSION_SOURCES = new Set([
  'session_log', 'codex_session', 'gemini_session', 'opencode_session'
]);
const NATIVE_APPS = new Set(['codex', 'opencode', 'qoder', 'zed']);

const SOURCE_CATALOG = Object.freeze({
  'cc-switch': Object.freeze({
    repo: 'https://github.com/farion1231/cc-switch',
    version: 'v4.0.26',
    formulaUrl: 'https://github.com/farion1231/cc-switch/blob/v4.0.26/src-tauri/src/services/sql_helpers.rs',
    cache: 'included',
    cacheNote: 'fresh input + output + cache_creation + cache_read. semantics 2 keeps input; semantics 1 (codex/gemini/grokbuild) subtracts cache read and cache creation; legacy semantics 0 subtracts cache read only.',
    reasoning: 'not-separated',
    reasoningNote: 'v4.0.26 has no reasoning column. Counted only when an upstream writer folded reasoning into output_tokens.'
  }),
  codex: Object.freeze({
    repo: 'https://github.com/Javis603/token-monitor',
    version: 'v0.87.0',
    formulaUrl: 'https://github.com/Javis603/token-monitor/blob/v0.87.0/src/shared/providers/codex/localUsage.js',
    cache: 'included-in-total_tokens',
    cacheNote: 'Deltas of total_token_usage.total_tokens. cached_input_tokens is inside that total and is not added again. Miss = max(0, input delta - cached delta).',
    reasoning: 'via-total_tokens',
    reasoningNote: 'No extra reasoning add. reasoning_output_tokens is reported when present and stays inside total_tokens.'
  }),
  opencode: Object.freeze({
    cache: 'included',
    cacheNote: 'Session counters are exclusive: input + output + reasoning + cache_read + cache_write.',
    reasoning: 'included',
    reasoningNote: 'tokens_reasoning is part of the session total.',
    exactness: 'session snapshot is attributed to time_created and marked inexact unless request rows cover that session.'
  }),
  zed: Object.freeze({
    cache: 'included-when-present',
    cacheNote: 'Every *_tokens field except total_tokens is summed, so cache_read_input_tokens counts once.',
    reasoning: 'included-when-present',
    reasoningNote: 'A reasoning_*tokens field is included. Absence is not proof the total excluded reasoning.',
    exactness: 'The thread total is a cumulative snapshot placed on updated_at. The day is inexact.'
  }),
  qoder: Object.freeze({
    cache: 'included-inside-input',
    cacheNote: 'Anthropic-style: input_tokens already includes cache reads. cache_creation_input_tokens is added. cache reads are not added again.',
    reasoning: 'separate-field-when-present',
    reasoningNote: 'reasoning_tokens or reasoning_output_tokens is added only when that field is present. Otherwise reasoning is not in the total.'
  }),
  cursor: Object.freeze({
    cache: 'included',
    cacheNote: 'Dashboard aggregate is exclusive: input + output + cacheRead + cacheWrite.',
    reasoning: 'not-separated',
    reasoningNote: 'GetAggregatedUsageEvents has no reasoning field in this client. Historical days are not invented from a single window total.',
    exactness: 'Only a requested civil day that the API actually returned is counted. Other days stay missing and lifetime is partial.'
  })
});

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toMillis(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed < 1e12 ? Math.round(parsed * 1000) : Math.round(parsed);
}

function emptyBucket() {
  return { tokens: 0, read: 0, miss: 0, inexact: false, reasons: [] };
}

function addBucket(bucket, extra) {
  bucket.tokens += num(extra.tokens);
  bucket.read += num(extra.read);
  bucket.miss += num(extra.miss);
  if (extra.inexact) bucket.inexact = true;
  const reasons = [];
  if (extra.reason) reasons.push(extra.reason);
  if (Array.isArray(extra.reasons)) reasons.push(...extra.reasons);
  for (const reason of reasons) {
    if (reason && !bucket.reasons.includes(reason)) bucket.reasons.push(reason);
  }
  return bucket;
}

function freshInput(row) {
  const input = num(row.input);
  const read = num(row.cacheRead);
  const created = num(row.cacheWrite);
  const semantics = Number(row.semantics);
  const app = String(row.app || '');
  const mode = Number.isFinite(semantics) ? semantics : SEMANTICS_LEGACY;
  if (mode === SEMANTICS_FRESH) return input;
  if (CACHE_INCLUSIVE_APPS.has(app) && mode === SEMANTICS_TOTAL && input >= read + created) {
    return input - read - created;
  }
  if (CACHE_INCLUSIVE_APPS.has(app) && mode === SEMANTICS_LEGACY && input >= read) {
    return input - read;
  }
  return input;
}

function realTotal(row) {
  return freshInput(row) + num(row.output) + num(row.cacheWrite) + num(row.cacheRead);
}

function hitParts(row) {
  const fresh = freshInput(row);
  return {
    tokens: realTotal(row),
    read: num(row.cacheRead),
    miss: fresh + num(row.cacheWrite)
  };
}

function normModel(value) {
  return String(value || '').trim().toLowerCase();
}

function appsMatch(proxyApp, otherApp) {
  if (proxyApp === otherApp) return true;
  return proxyApp === 'claude-desktop' && otherApp === 'claude';
}

function modelsMatch(proxy, session) {
  const proxyModel = normModel(proxy.model);
  const sessionModel = normModel(session.model);
  if (proxyModel === sessionModel) return true;
  if (proxyModel === 'unknown' || sessionModel === 'unknown') return true;
  if (session.app === 'codex' && session.dataSource === 'codex_session') {
    const requestModel = normModel(proxy.requestModel);
    return Boolean(requestModel && requestModel !== 'unknown' && requestModel === sessionModel);
  }
  return false;
}

// effective_usage_log_filter compares raw columns, not the fresh-input total.
// cache_creation has two official exceptions; see usage_stats.rs.
function sessionImportMatches(proxy, session) {
  if (num(proxy.input) !== num(session.input)) return false;
  if (num(proxy.output) !== num(session.output)) return false;
  if (num(proxy.read) !== num(session.read)) return false;
  const proxyWrite = num(proxy.cacheWrite);
  const sessionWrite = num(session.cacheWrite);
  if (proxyWrite === sessionWrite) return true;
  if (sessionWrite === 0 && (
    session.dataSource === 'codex_session'
    || session.dataSource === 'gemini_session'
    || session.dataSource === 'opencode_session'
  )) return true;
  return proxyWrite === 0
    && Number(proxy.semantics) === SEMANTICS_LEGACY
    && session.dataSource === 'codex_session';
}

function withinWindow(leftAt, rightAt) {
  if (!Number.isFinite(leftAt) || !Number.isFinite(rightAt)) return false;
  return Math.abs(leftAt - rightAt) <= DEDUP_WINDOW_MS;
}

function eventDay(event, timeZone) {
  if (event.day) return event.day;
  if (!Number.isFinite(event.at)) return '';
  return dayKey(event.at, timeZone);
}

// Official effective_usage_log_filter: drop a session import when a successful
// proxy row within 600s has the same token counts. The proxy row stays.
function dedupeSessionImports(events) {
  const proxies = events.filter((event) => !SESSION_SOURCES.has(event.dataSource));
  const kept = proxies.slice();
  const used = new Set();
  for (const session of events) {
    if (!SESSION_SOURCES.has(session.dataSource)) continue;
    let matched = false;
    for (let index = 0; index < proxies.length; index += 1) {
      if (used.has(index)) continue;
      const proxy = proxies[index];
      const status = Number(proxy.status);
      const success = !Number.isFinite(status) || (status >= 200 && status < 300);
      if (!success) continue;
      if (!appsMatch(proxy.app, session.app)) continue;
      if (!sessionImportMatches(proxy, session)) continue;
      if (!withinWindow(proxy.at, session.at)) continue;
      if (!modelsMatch(proxy, session)) continue;
      used.add(index);
      matched = true;
      break;
    }
    if (!matched) kept.push(session);
  }
  return kept;
}

function dedupeIds(events) {
  const seen = new Set();
  const kept = [];
  for (const event of events) {
    const id = event.id ? String(event.id) : '';
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    kept.push(event);
  }
  return kept;
}

function logEvent(row) {
  const at = toMillis(row.at);
  if (!at) return null;
  const parts = hitParts(row);
  if (!(parts.tokens > 0)) return null;
  const id = row.requestId ? `cc:${row.requestId}` : '';
  return {
    source: 'cc-switch',
    app: String(row.app || ''),
    id,
    at,
    tokens: parts.tokens,
    input: num(row.input),
    read: parts.read,
    miss: parts.miss,
    output: num(row.output),
    cacheWrite: num(row.cacheWrite),
    semantics: Number.isFinite(Number(row.semantics)) ? Number(row.semantics) : SEMANTICS_LEGACY,
    dataSource: row.dataSource || 'proxy',
    sessionId: String(row.sessionId || ''),
    model: row.model || '',
    requestModel: row.requestModel || '',
    status: row.status,
    inexact: false
  };
}

function rollupEvents(rows, timeZone, osZone) {
  const zoneMismatch = osZone && osZone !== timeZone;
  const events = [];
  for (const row of rows) {
    const day = String(row.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const parts = hitParts(row);
    if (!(parts.tokens > 0)) continue;
    events.push({
      source: 'cc-switch',
      app: String(row.app || ''),
      id: `rollup:${day}:${row.app || ''}:${row.identity || events.length}`,
      day,
      at: startOfDayMs(day, timeZone),
      tokens: parts.tokens,
      read: parts.read,
      miss: parts.miss,
      output: num(row.output),
      cacheWrite: num(row.cacheWrite),
      dataSource: 'rollup',
      inexact: zoneMismatch,
      reason: zoneMismatch ? 'rollup-date-is-os-local' : ''
    });
  }
  return events;
}

// Detail logs win a day when they exist. A larger rollup on that same day
// replaces them and is marked partial. Days with only a rollup stay rollups.
function combineLogsAndRollups(logEvents, rollupEventsList, timeZone) {
  const logDays = new Map();
  for (const event of logEvents) {
    const key = `${event.app}|${eventDay(event, timeZone)}`;
    logDays.set(key, (logDays.get(key) || 0) + event.tokens);
  }
  const rollupByKey = new Map();
  for (const event of rollupEventsList) {
    const key = `${event.app}|${event.day}`;
    const current = rollupByKey.get(key) || emptyBucket();
    addBucket(current, event);
    rollupByKey.set(key, current);
  }
  const replaced = new Set();
  const synthetic = [];
  for (const [key, rollup] of rollupByKey) {
    const logged = logDays.get(key) || 0;
    if (!logged) {
      const [app, day] = key.split('|');
      synthetic.push({
        source: 'cc-switch',
        app,
        id: `rollup-day:${key}`,
        day,
        at: startOfDayMs(day, timeZone),
        tokens: rollup.tokens,
        read: rollup.read,
        miss: rollup.miss,
        dataSource: 'rollup',
        inexact: rollup.inexact,
        reason: rollup.reasons[0] || ''
      });
      continue;
    }
    if (rollup.tokens > logged) {
      replaced.add(key);
      const [app, day] = key.split('|');
      synthetic.push({
        source: 'cc-switch',
        app,
        id: `rollup-day:${key}`,
        day,
        at: startOfDayMs(day, timeZone),
        tokens: rollup.tokens,
        read: rollup.read,
        miss: rollup.miss,
        dataSource: 'rollup',
        inexact: true,
        reason: 'rollup-exceeds-partial-logs'
      });
    }
  }
  const keptLogs = logEvents.filter((event) => {
    const key = `${event.app}|${eventDay(event, timeZone)}`;
    return !replaced.has(key);
  }).map((event) => {
    const key = `${event.app}|${eventDay(event, timeZone)}`;
    const rollup = rollupByKey.get(key);
    if (rollup && rollup.tokens !== logDays.get(key)) {
      return { ...event, inexact: true, reason: event.reason || 'logs-exceed-rollup' };
    }
    return event;
  });
  return keptLogs.concat(synthetic);
}

function matchIndexes(native, proxies) {
  const used = new Set();
  for (const event of native) {
    let best = -1;
    let bestDelta = Infinity;
    for (let index = 0; index < proxies.length; index += 1) {
      if (used.has(index)) continue;
      const proxy = proxies[index];
      if (num(event.tokens) !== num(proxy.tokens)) continue;
      if (!withinWindow(event.at, proxy.at)) continue;
      const delta = Math.abs(event.at - proxy.at);
      if (delta < bestDelta) {
        best = index;
        bestDelta = delta;
      }
    }
    if (best >= 0) used.add(best);
  }
  return used;
}

// Exact token+time matches are one event (the native one). A day that still
// has both sides and no exact match keeps the larger side and is inexact,
// which is the old per-day max, now labeled. A day with at least one exact
// match keeps native plus unmatched proxy rows.
function mergeNativeProxy(nativeEvents, proxyEvents, timeZone) {
  const byDay = new Map();
  const touch = (event, side) => {
    const day = eventDay(event, timeZone);
    if (!day) return;
    if (!byDay.has(day)) byDay.set(day, { native: [], proxy: [] });
    byDay.get(day)[side].push(event);
  };
  for (const event of nativeEvents) touch(event, 'native');
  for (const event of proxyEvents) touch(event, 'proxy');
  const days = new Map();
  for (const [day, group] of byDay) {
    const used = matchIndexes(group.native, group.proxy);
    const bucket = emptyBucket();
    if (used.size > 0) {
      for (const event of group.native) addBucket(bucket, event);
      group.proxy.forEach((event, index) => {
        if (!used.has(index)) addBucket(bucket, event);
      });
    } else if (group.native.length && group.proxy.length) {
      const nativeSum = group.native.reduce((sum, event) => sum + event.tokens, 0);
      const proxySum = group.proxy.reduce((sum, event) => sum + event.tokens, 0);
      const winner = nativeSum >= proxySum ? group.native : group.proxy;
      for (const event of winner) addBucket(bucket, event);
      bucket.inexact = true;
      if (!bucket.reasons.includes('unmatched-overlap-kept-max')) {
        bucket.reasons.push('unmatched-overlap-kept-max');
      }
    } else {
      for (const event of group.native.concat(group.proxy)) addBucket(bucket, event);
    }
    if (bucket.tokens > 0) days.set(day, bucket);
  }
  return days;
}

function foldSnapshots(snapshots, { partialPrefix = false } = {}) {
  const ordered = snapshots
    .filter((shot) => Number.isFinite(shot.at) && Number.isFinite(shot.total))
    .slice()
    .sort((left, right) => left.at - right.at || left.total - right.total);
  const increments = [];
  let previous = null;
  for (const shot of ordered) {
    if (previous && shot.at === previous.at && shot.total === previous.total) continue;
    const reset = Boolean(previous && shot.total < previous.total);
    if (!previous) {
      if (partialPrefix) {
        previous = shot;
        continue;
      }
    }
    const tokens = !previous || reset ? shot.total : shot.total - previous.total;
    const inputDelta = !previous || reset
      ? shot.input
      : Math.max(0, num(shot.input) - num(previous.input));
    const cachedDelta = !previous || reset
      ? shot.cached
      : Math.max(0, num(shot.cached) - num(previous.cached));
    if (tokens > 0) {
      increments.push({
        at: shot.at,
        tokens,
        read: cachedDelta,
        miss: Math.max(0, inputDelta - cachedDelta),
        inexact: Boolean(shot.inexact),
        reason: reset ? 'cumulative-reset' : (shot.reason || ''),
        id: shot.id || ''
      });
    }
    previous = shot;
  }
  return increments;
}

function codexEvents(sessions) {
  const events = [];
  for (const session of sessions) {
    const timed = (session.snapshots || []).filter((shot) => Number.isFinite(shot.at));
    const increments = foldSnapshots(timed, { partialPrefix: session.partialPrefix });
    const inexactFile = Boolean(session.partialPrefix || session.inexactMiddle);
    if (!timed.length && session.mtimeMs && session.finalTotal > 0) {
      events.push({
        source: 'codex',
        app: 'codex',
        id: `codex-mtime:${session.sessionId}`,
        at: session.mtimeMs,
        tokens: session.finalTotal,
        read: 0,
        miss: 0,
        inexact: true,
        reason: 'untimed-cumulative-on-mtime'
      });
      continue;
    }
    increments.forEach((increment, index) => {
      events.push({
        source: 'codex',
        app: 'codex',
        id: `codex:${session.sessionId}:${increment.at}:${index}`,
        at: increment.at,
        tokens: increment.tokens,
        read: increment.read,
        miss: increment.miss,
        inexact: inexactFile || increment.inexact,
        reason: increment.reason || (inexactFile ? 'partial-transcript' : '')
      });
    });
  }
  return dedupeIds(events);
}

function reconcileSessions(snapshots, requests, timeZone) {
  const bySession = new Map();
  for (const request of requests) {
    if (!request.sessionId) continue;
    if (!bySession.has(request.sessionId)) bySession.set(request.sessionId, []);
    bySession.get(request.sessionId).push(request);
  }
  const consumed = new Set();
  const kept = [];
  for (const snapshot of snapshots) {
    const related = snapshot.sessionId ? (bySession.get(snapshot.sessionId) || []) : [];
    if (!related.length) {
      kept.push({
        ...snapshot,
        inexact: true,
        reason: snapshot.reason || 'session-snapshot-on-created-day'
      });
      continue;
    }
    let requestSum = 0;
    for (const request of related) {
      consumed.add(request);
      requestSum += request.tokens;
      kept.push(request);
    }
    if (snapshot.tokens > requestSum) {
      kept.push({
        source: snapshot.source,
        app: snapshot.app,
        id: `${snapshot.id}:remainder`,
        at: snapshot.at,
        day: eventDay(snapshot, timeZone),
        tokens: snapshot.tokens - requestSum,
        read: 0,
        miss: 0,
        sessionId: snapshot.sessionId,
        inexact: true,
        reason: 'snapshot-exceeds-requests'
      });
    } else if (requestSum > snapshot.tokens) {
      for (const request of related) {
        request.inexact = true;
        request.reason = request.reason || 'requests-exceed-snapshot';
      }
    }
  }
  for (const request of requests) {
    if (!consumed.has(request)) kept.push(request);
  }
  return kept;
}

function opencodeSnapshot(row) {
  const at = toMillis(row.timeCreated);
  if (!at || !row.id) return null;
  const tokens = num(row.input) + num(row.output) + num(row.reasoning)
    + num(row.cacheRead) + num(row.cacheWrite);
  if (!(tokens > 0)) return null;
  return {
    source: 'opencode',
    app: 'opencode',
    id: `opencode:${row.id}`,
    sessionId: String(row.id),
    at,
    tokens,
    read: num(row.cacheRead),
    miss: num(row.input) + num(row.cacheWrite),
    inexact: true,
    reason: 'session-snapshot-on-created-day'
  };
}

function zedEvents(threads, timeZone) {
  const events = [];
  for (const thread of threads) {
    const at = toMillis(thread.at);
    if (!at) continue;
    const shots = (thread.snapshots || [])
      .filter((value) => Number.isFinite(value) && value >= 0)
      .map((total, index) => ({ at: at + index, total, input: 0, cached: 0 }));
    const increments = foldSnapshots(shots, { partialPrefix: false });
    const tokens = increments.reduce((sum, item) => sum + item.tokens, 0);
    if (!(tokens > 0)) continue;
    events.push({
      source: 'zed',
      app: 'zed',
      id: `zed:${thread.id}`,
      at,
      tokens,
      read: 0,
      miss: 0,
      inexact: true,
      reason: thread.zoneExplicit ? 'thread-cumulative-on-updated-day' : 'timestamp-without-zone'
    });
  }
  return dedupeIds(events);
}

function qoderEvents(turns) {
  return dedupeIds(turns.filter((turn) => turn && turn.tokens > 0 && Number.isFinite(turn.at)).map((turn) => ({
    source: 'qoder',
    app: 'qoder',
    id: turn.id,
    at: turn.at,
    tokens: turn.tokens,
    read: num(turn.read),
    miss: num(turn.miss),
    inexact: Boolean(turn.inexact),
    reason: turn.reason || ''
  })));
}

function cursorEvent(cursor, timeZone) {
  if (!cursor || !(num(cursor.tokens) > 0) || !cursor.day) return [];
  return [{
    source: 'cursor',
    app: 'cursor',
    id: `cursor:${cursor.day}`,
    day: cursor.day,
    at: startOfDayMs(cursor.day, timeZone),
    tokens: num(cursor.tokens),
    read: num(cursor.cacheRead),
    miss: num(cursor.cacheMiss),
    inexact: false,
    reason: ''
  }];
}

function daysOf(events, timeZone) {
  const days = new Map();
  for (const event of events) {
    const day = eventDay(event, timeZone);
    if (!day) continue;
    const bucket = days.get(day) || emptyBucket();
    addBucket(bucket, event);
    days.set(day, bucket);
  }
  return days;
}

function sumMap(dayMap, from, to) {
  const result = { tokens: 0, read: 0, miss: 0, lifetime: 0, inexact: false };
  for (const [day, bucket] of dayMap) {
    result.lifetime += bucket.tokens;
    if (day >= from && day <= to) {
      result.tokens += bucket.tokens;
      result.read += bucket.read;
      result.miss += bucket.miss;
      if (bucket.inexact) result.inexact = true;
    }
  }
  return result;
}

function mergeDayMaps(maps) {
  const merged = new Map();
  for (const map of maps) {
    for (const [day, bucket] of map) {
      const target = merged.get(day) || emptyBucket();
      addBucket(target, bucket);
      merged.set(day, target);
    }
  }
  return merged;
}

function buildUsage(input) {
  const timeZone = input.timeZone;
  const osZone = input.osTimeZone || osTimeZone();
  const logs = dedupeIds((input.ccSwitchLogs || []).map(logEvent).filter(Boolean));
  const dedupedLogs = dedupeSessionImports(logs);
  const rolls = rollupEvents(input.ccSwitchRollups || [], timeZone, osZone);
  const ccEvents = combineLogsAndRollups(dedupedLogs, rolls, timeZone);
  const proxyByApp = new Map();
  const rest = [];
  for (const event of ccEvents) {
    if (NATIVE_APPS.has(event.app)) {
      if (!proxyByApp.has(event.app)) proxyByApp.set(event.app, []);
      proxyByApp.get(event.app).push(event);
    } else {
      rest.push(event);
    }
  }

  const codex = mergeNativeProxy(
    codexEvents(input.codexSessions || []),
    proxyByApp.get('codex') || [],
    timeZone
  );
  const opencodeRequests = proxyByApp.get('opencode') || [];
  const opencodeNative = (input.opencodeSessions || []).map(opencodeSnapshot).filter(Boolean);
  const opencode = daysOf(reconcileSessions(opencodeNative, opencodeRequests, timeZone), timeZone);
  const qoder = mergeNativeProxy(
    qoderEvents(input.qoderEvents || []),
    proxyByApp.get('qoder') || [],
    timeZone
  );
  const zed = mergeNativeProxy(
    zedEvents(input.zedThreads || [], timeZone),
    proxyByApp.get('zed') || [],
    timeZone
  );
  const cursor = daysOf(cursorEvent(input.cursor, timeZone), timeZone);
  const ccSwitch = daysOf(rest, timeZone);
  const merged = mergeDayMaps([ccSwitch, codex, opencode, qoder, zed, cursor]);

  const from = input.from;
  const to = input.to;
  const todayKey = input.todayKey;
  const names = {
    ccSwitch, codex, opencode, qoder, zed, cursor
  };
  const sources = {};
  for (const [name, map] of Object.entries(names)) {
    sources[name] = sumMap(map, from, to);
  }
  const windowDays = [];
  let total = 0;
  let lifetime = 0;
  let peak = 0;
  let today = 0;
  let inexact = Boolean(input.schemaFallback || input.timeZoneFallback);
  const todayBySource = {};
  for (const [day, bucket] of merged) {
    lifetime += bucket.tokens;
    if (bucket.inexact) inexact = true;
    if (day >= from && day <= to) {
      total += bucket.tokens;
      if (bucket.tokens > peak) peak = bucket.tokens;
      windowDays.push({
        date: day,
        tokens: bucket.tokens,
        inexact: bucket.inexact,
        reasons: bucket.reasons.slice(0, 4)
      });
    }
    if (day === todayKey) today += bucket.tokens;
  }
  const todayCache = { read: 0, miss: 0, inexact: true };
  for (const [name, map] of Object.entries(names)) {
    const bucket = map.get(todayKey);
    todayBySource[name] = bucket?.tokens || 0;
    if (bucket?.inexact) inexact = true;
    if (bucket) {
      todayCache.read += bucket.read;
      todayCache.miss += bucket.miss;
    }
  }
  windowDays.sort((left, right) => left.date.localeCompare(right.date));
  const cursorPartial = !input.cursor || input.cursor.coverage === 'today-only';
  if (cursorPartial) inexact = inexact || Boolean(input.cursorHistoryMissing);

  return {
    timeZone,
    osTimeZone: osZone,
    from,
    to,
    todayKey,
    total,
    lifetime,
    today,
    peak,
    inexact,
    days: windowDays,
    sources,
    bySource: todayBySource,
    todayCache,
    coverage: SOURCE_CATALOG,
    schemaFallback: Boolean(input.schemaFallback),
    timeZoneFallback: Boolean(input.timeZoneFallback),
    cursorPartial: Boolean(input.cursorHistoryMissing)
  };
}

function migrateLedger(raw) {
  if (!raw || raw.version !== LEDGER_VERSION || raw.parserVersion !== PARSER_VERSION) {
    return {
      version: LEDGER_VERSION,
      parserVersion: PARSER_VERSION,
      files: {},
      migratedFrom: raw && raw.version !== undefined ? raw.version : null,
      rebuilt: true
    };
  }
  return {
    version: LEDGER_VERSION,
    parserVersion: PARSER_VERSION,
    files: raw.files && typeof raw.files === 'object' ? raw.files : {},
    migratedFrom: null,
    rebuilt: false
  };
}

function cachedFile(ledger, key, stat) {
  const entry = ledger?.files?.[key];
  if (!entry) return null;
  if (entry.parserVersion !== PARSER_VERSION) return null;
  if (entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) return null;
  return entry;
}

function windowBounds(todayKey, months) {
  return {
    from: shiftCivilMonths(todayKey, -(months - 1)),
    to: todayKey
  };
}

module.exports = {
  CACHE_INCLUSIVE_APPS,
  DEDUP_WINDOW_MS,
  LEDGER_VERSION,
  NATIVE_APPS,
  PARSER_VERSION,
  SEMANTICS_FRESH,
  SEMANTICS_LEGACY,
  SEMANTICS_TOTAL,
  SOURCE_CATALOG,
  addCivilDays,
  buildUsage,
  cachedFile,
  codexEvents,
  dedupeIds,
  dedupeSessionImports,
  foldSnapshots,
  freshInput,
  hitParts,
  migrateLedger,
  realTotal,
  reconcileSessions,
  windowBounds
};
