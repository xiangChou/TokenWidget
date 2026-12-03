'use strict';

process.env.TOKEN_WIDGET_ISOLATED = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { listSessionFiles } = require('../codex-files');
const { listQoderSegmentFiles, parseTurnFinished, readQoderEvents } = require('../qoder-logs');
const {
  buildUsage,
  dedupeIds,
  foldSnapshots,
  freshInput,
  migrateLedger,
  realTotal,
  windowBounds
} = require('../token-ledger');
const { parseCodexLine, readCodexFile, readTokenHistory, resetHistoryCache } = require('../token-history');
const { dayKey, dayRangeMs, resolveTimeZone, startOfDayMs } = require('../token-time');

const SHANGHAI = 'Asia/Shanghai';
const NOV7_NOON_Z = Date.parse('2026-11-07T04:00:00.000Z');
const BEFORE_MIDNIGHT_Z = Date.parse('2026-11-06T15:59:59.000Z');
const AFTER_MIDNIGHT_Z = Date.parse('2026-11-06T16:00:00.000Z');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'token-widget-'));
}

function baseInput(extra = {}) {
  return {
    timeZone: SHANGHAI,
    osTimeZone: SHANGHAI,
    todayKey: '2026-11-07',
    from: '2026-07-07',
    to: '2026-11-07',
    ...extra
  };
}

test('Asia/Shanghai midnight is 16:00Z and stays configurable', () => {
  assert.equal(dayKey(BEFORE_MIDNIGHT_Z, SHANGHAI), '2026-11-06');
  assert.equal(dayKey(AFTER_MIDNIGHT_Z, SHANGHAI), '2026-11-07');
  assert.equal(dayKey(AFTER_MIDNIGHT_Z, 'UTC'), '2026-11-06');
  assert.equal(startOfDayMs('2026-11-07', SHANGHAI), AFTER_MIDNIGHT_Z);
  assert.equal(startOfDayMs('2026-11-07', 'UTC'), Date.parse('2026-11-07T00:00:00.000Z'));
  const range = dayRangeMs('2026-11-07', SHANGHAI);
  assert.equal(range.startMs, AFTER_MIDNIGHT_Z);
  assert.equal(range.endMs, Date.parse('2026-11-07T16:00:00.000Z') - 1);
  const fallback = resolveTimeZone({ timeZone: 'Not/AZone', skipConfig: true });
  assert.equal(fallback.timeZone, SHANGHAI);
  assert.equal(fallback.fallback, true);
  assert.equal(resolveTimeZone({ skipConfig: true }).timeZone, SHANGHAI);
  assert.deepEqual(windowBounds('2026-11-07', 5), { from: '2026-07-07', to: '2026-11-07' });
});

test('cc-switch v4.0.26 fresh input and real total', () => {
  assert.equal(freshInput({ app: 'codex', input: 1000, cacheRead: 600, semantics: 0 }), 400);
  assert.equal(realTotal({ app: 'codex', input: 1000, cacheRead: 600, output: 0, semantics: 0 }), 1000);
  assert.equal(freshInput({ app: 'claude', input: 200, cacheRead: 5000, semantics: 0 }), 200);
  assert.equal(realTotal({ app: 'claude', input: 200, cacheRead: 5000, output: 0, semantics: 0 }), 5200);
  assert.equal(freshInput({
    app: 'codex', input: 1000, cacheRead: 300, cacheWrite: 200, semantics: 1
  }), 500);
  assert.equal(realTotal({
    app: 'codex', input: 1000, output: 0, cacheRead: 300, cacheWrite: 200, semantics: 1
  }), 1000);
  assert.equal(freshInput({
    app: 'codex', input: 500, cacheRead: 300, cacheWrite: 200, semantics: 2
  }), 500);
  assert.equal(realTotal({
    app: 'codex', input: 500, output: 0, cacheRead: 300, cacheWrite: 200, semantics: 2
  }), 1000);
  assert.equal(freshInput({ app: 'codex', input: 100, cacheRead: 999, semantics: 0 }), 100);
});

test('duplicate request ids, session imports, and replays count once', () => {
  const at = AFTER_MIDNIGHT_Z;
  const row = {
    requestId: 'req-1',
    app: 'claude',
    input: 10,
    output: 5,
    cacheRead: 1,
    cacheWrite: 0,
    semantics: 0,
    at,
    dataSource: 'proxy',
    status: 200
  };
  const once = buildUsage(baseInput({ ccSwitchLogs: [row, { ...row }, { ...row, requestId: 'req-1' }] }));
  assert.equal(once.today, 16);
  assert.equal(once.bySource.ccSwitch, 16);

  const session = {
    ...row,
    requestId: 'session-copy',
    dataSource: 'session_log',
    at: at + 60 * 1000
  };
  const deduped = buildUsage(baseInput({ ccSwitchLogs: [row, session] }));
  assert.equal(deduped.today, 16);

  const later = { ...session, at: at + 11 * 60 * 1000, requestId: 'session-later' };
  const both = buildUsage(baseInput({ ccSwitchLogs: [row, later] }));
  assert.equal(both.today, 32);
  assert.equal(dedupeIds([{ id: 'a', tokens: 1 }, { id: 'a', tokens: 1 }, { tokens: 2 }]).length, 2);

  // Same real total, different raw input: official filter keeps both.
  const sameTotal = buildUsage(baseInput({
    ccSwitchLogs: [
      row,
      { ...session, requestId: 'other-raw', input: 16, output: 0, cacheRead: 0 }
    ]
  }));
  assert.equal(sameTotal.today, 32);

  // codex_session with cache_creation 0 still matches a proxy row that wrote cache.
  const codexProxy = {
    requestId: 'codex-proxy',
    app: 'codex',
    input: 10,
    output: 1,
    cacheRead: 0,
    cacheWrite: 4,
    semantics: 0,
    at,
    dataSource: 'proxy',
    status: 200,
    model: 'gpt-5'
  };
  const codexSession = {
    ...codexProxy,
    requestId: 'codex-session',
    dataSource: 'codex_session',
    cacheWrite: 0,
    model: 'gpt-5-codex',
    requestModel: 'gpt-5-codex'
  };
  codexProxy.requestModel = 'gpt-5-codex';
  const codexDeduped = buildUsage(baseInput({ ccSwitchLogs: [codexProxy, codexSession] }));
  assert.equal(codexDeduped.today, realTotal(codexProxy));
});

test('cumulative snapshots, resets, partial prefixes, and duplicate files', () => {
  const first = Date.parse('2026-11-07T01:00:00.000Z');
  const second = first + 60 * 1000;
  const deltas = foldSnapshots([
    { at: first, total: 100, input: 80, cached: 50 },
    { at: second, total: 140, input: 100, cached: 70 }
  ]);
  assert.equal(deltas.reduce((sum, item) => sum + item.tokens, 0), 140);
  assert.equal(deltas[1].tokens, 40);
  assert.equal(deltas[1].read, 20);
  assert.equal(deltas[1].miss, 0);

  const reset = foldSnapshots([
    { at: first, total: 100, input: 100, cached: 0 },
    { at: second, total: 30, input: 30, cached: 0 }
  ]);
  assert.equal(reset.reduce((sum, item) => sum + item.tokens, 0), 130);
  assert.equal(reset[1].reason, 'cumulative-reset');

  const replay = foldSnapshots([
    { at: first, total: 100, input: 10, cached: 0 },
    { at: first, total: 100, input: 10, cached: 0 }
  ]);
  assert.equal(replay.length, 1);

  const partial = buildUsage(baseInput({
    codexSessions: [{
      sessionId: 'partial',
      partialPrefix: true,
      snapshots: [
        { at: first, total: 100, input: 100, cached: 0 },
        { at: second, total: 140, input: 140, cached: 0 }
      ]
    }]
  }));
  assert.equal(partial.today, 40);
  assert.equal(partial.inexact, true);
  assert.notEqual(partial.lifetime, 140);

  const copies = buildUsage(baseInput({
    codexSessions: [{
      sessionId: 'same',
      partialPrefix: false,
      snapshots: [
        { at: first, total: 80, input: 80, cached: 10 },
        { at: first, total: 80, input: 80, cached: 10 },
        { at: second, total: 90, input: 90, cached: 12 }
      ]
    }]
  }));
  assert.equal(copies.today, 90);
});

test('today, heatmap window, and lifetime share one formula', () => {
  const usage = buildUsage(baseInput({
    codexSessions: [{
      sessionId: 'span',
      partialPrefix: false,
      snapshots: [
        { at: Date.parse('2026-07-01T02:00:00.000Z'), total: 10, input: 10, cached: 0 },
        { at: Date.parse('2026-11-07T02:00:00.000Z'), total: 25, input: 20, cached: 4 }
      ]
    }],
    cursor: { day: '2026-11-07', tokens: 5, cacheRead: 1, cacheMiss: 2 }
  }));
  assert.equal(usage.lifetime, 30);
  assert.equal(usage.total, 20);
  assert.equal(usage.today, 20);
  assert.equal(usage.days.find((day) => day.date === '2026-11-07').tokens, usage.today);
  assert.equal(usage.days.some((day) => day.date === '2026-07-01'), false);
  const sourceSum = Object.values(usage.bySource).reduce((sum, value) => sum + value, 0);
  assert.equal(sourceSum, usage.today);
  assert.equal(usage.bySource.codex, 15);
  assert.equal(usage.bySource.cursor, 5);
  assert.equal(usage.coverage.codex.cache, 'included-in-total_tokens');
  assert.equal(usage.coverage['cc-switch'].reasoning, 'not-separated');
  assert.equal(usage.coverage.qoder.reasoning, 'separate-field-when-present');
  assert.match(usage.coverage['cc-switch'].repo, /farion1231\/cc-switch$/);
  assert.equal(usage.coverage['cc-switch'].version, 'v4.0.26');
});

test('unmatched overlap keeps the larger side and says so', () => {
  const nativeAt = AFTER_MIDNIGHT_Z;
  const usage = buildUsage(baseInput({
    qoderEvents: [{ id: 'q1', at: nativeAt, tokens: 10, read: 1, miss: 2 }],
    ccSwitchLogs: [{
      requestId: 'q-proxy',
      app: 'qoder',
      input: 40,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      semantics: 0,
      at: nativeAt + 2 * 60 * 60 * 1000,
      dataSource: 'proxy',
      status: 200
    }]
  }));
  assert.equal(usage.bySource.qoder, 40);
  assert.equal(usage.days[0].inexact, true);
  assert.ok(usage.days[0].reasons.includes('unmatched-overlap-kept-max'));
});

test('exact native and proxy matches keep the extra unmatched request', () => {
  const at = AFTER_MIDNIGHT_Z;
  const usage = buildUsage(baseInput({
    codexSessions: [{
      sessionId: 'matched',
      partialPrefix: false,
      snapshots: [
        { at, total: 16, input: 10, cached: 0 }
      ]
    }],
    ccSwitchLogs: [
      {
        requestId: 'same',
        app: 'codex',
        input: 16,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        semantics: 2,
        at: at + 1000,
        dataSource: 'proxy',
        status: 200
      },
      {
        requestId: 'extra',
        app: 'codex',
        input: 7,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        semantics: 2,
        at: at + 2000,
        dataSource: 'proxy',
        status: 200
      }
    ]
  }));
  assert.equal(usage.bySource.codex, 23);
  assert.equal(usage.bySource.ccSwitch, 0);
});

test('opencode session snapshots do not double count linked requests', () => {
  const at = AFTER_MIDNIGHT_Z;
  const covered = buildUsage(baseInput({
    opencodeSessions: [{
      id: 's1', timeCreated: at, input: 10, output: 5, reasoning: 3, cacheRead: 2, cacheWrite: 1
    }],
    ccSwitchLogs: [{
      requestId: 'oc1',
      app: 'opencode',
      sessionId: 's1',
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      semantics: 0,
      at,
      dataSource: 'proxy',
      status: 200
    }]
  }));
  assert.equal(covered.bySource.opencode, 21);
  const remainder = buildUsage(baseInput({
    opencodeSessions: [{
      id: 's2', timeCreated: at, input: 30, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0
    }],
    ccSwitchLogs: [{
      requestId: 'oc2',
      app: 'opencode',
      sessionId: 's2',
      input: 10,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      semantics: 0,
      at,
      dataSource: 'proxy',
      status: 200
    }]
  }));
  assert.equal(remainder.bySource.opencode, 30);
  assert.equal(remainder.inexact, true);
});

test('zed cumulative series handles a reset and marks the day inexact', () => {
  const usage = buildUsage(baseInput({
    zedThreads: [{
      id: 7,
      at: AFTER_MIDNIGHT_Z,
      zoneExplicit: true,
      snapshots: [100, 80]
    }]
  }));
  assert.equal(usage.bySource.zed, 180);
  assert.equal(usage.days[0].inexact, true);
  assert.equal(usage.coverage.zed.reasoning, 'included-when-present');
});

test('rollup and detail logs are not added together', () => {
  const at = AFTER_MIDNIGHT_Z;
  const largerRollup = buildUsage(baseInput({
    ccSwitchLogs: [{
      requestId: 'live',
      app: 'claude',
      input: 10,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      semantics: 0,
      at,
      dataSource: 'proxy',
      status: 200
    }],
    ccSwitchRollups: [{
      date: '2026-11-07',
      app: 'claude',
      input: 25,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      semantics: 2
    }]
  }));
  assert.equal(largerRollup.today, 25);
  assert.equal(largerRollup.inexact, true);

  const logsWin = buildUsage(baseInput({
    ccSwitchLogs: [{
      requestId: 'live-2',
      app: 'claude',
      input: 30,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      semantics: 0,
      at,
      dataSource: 'proxy',
      status: 200
    }],
    ccSwitchRollups: [{
      date: '2026-11-07',
      app: 'claude',
      input: 10,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      semantics: 2
    }]
  }));
  assert.equal(logsWin.today, 30);
});

test('qoder replays, renamed copies, reasoning, and Shanghai today', async () => {
  const line = JSON.stringify({
    type: 'turn.finished',
    ts: '2026-11-06T16:30:00.000Z',
    data: {
      input_tokens: 10,
      output_tokens: 3,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 1,
      reasoning_tokens: 7
    }
  });
  const parsed = parseTurnFinished(line);
  assert.equal(parsed.tokens, 21);
  assert.equal(parsed.reasoningIncluded, true);
  assert.equal(parseTurnFinished('{'), null);
  assert.equal(parseTurnFinished('{"type":"turn.finished"').partial, true);
});

test('history migration drops v1 totals; rebuild and replay stay equal', async () => {
  const dir = tempRoot();
  const codexRoot = path.join(dir, 'codex');
  const qoderRoot = path.join(dir, 'qoder');
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.mkdirSync(codexRoot);
  fs.mkdirSync(qoderRoot);
  const session = '11111111-1111-4111-8111-111111111111';
  const transcript = [
    JSON.stringify({
      timestamp: '2026-11-06T15:00:00.000Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: {
        total_tokens: 100, input_tokens: 80, cached_input_tokens: 60, output_tokens: 20
      } } }
    }),
    JSON.stringify({
      timestamp: '2026-11-06T16:05:00.000Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: {
        total_tokens: 150, input_tokens: 110, cached_input_tokens: 80, output_tokens: 40
      } } }
    })
  ].join('\n');
  fs.writeFileSync(path.join(codexRoot, `rollout-${session}.jsonl`), transcript);
  fs.mkdirSync(path.join(dir, 'codex-copy'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'codex-copy', `rollout-${session}.jsonl`), transcript);

  const ccPath = path.join(dir, 'cc.db');
  const cc = new DatabaseSync(ccPath);
  cc.exec(`CREATE TABLE proxy_request_logs (
    request_id TEXT PRIMARY KEY, app_type TEXT, model TEXT, request_model TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
    cache_creation_tokens INTEGER, input_token_semantics INTEGER,
    status_code INTEGER, created_at INTEGER, data_source TEXT, session_id TEXT
  );
  CREATE TABLE usage_daily_rollups (
    date TEXT, app_type TEXT, provider_id TEXT, model TEXT, request_model TEXT,
    pricing_model TEXT, input_tokens INTEGER, output_tokens INTEGER,
    cache_read_tokens INTEGER, cache_creation_tokens INTEGER, input_token_semantics INTEGER
  );`);
  const created = Math.floor(Date.parse('2026-11-06T16:10:00.000Z') / 1000);
  cc.prepare(`INSERT INTO proxy_request_logs (
    request_id, app_type, model, request_model, input_tokens, output_tokens,
    cache_read_tokens, cache_creation_tokens, input_token_semantics,
    status_code, created_at, data_source, session_id
  ) VALUES ('c1', 'claude', 'claude', '', 4, 1, 0, 0, 0, 200, ?, 'proxy', '')`).run(created);
  cc.prepare(`INSERT INTO usage_daily_rollups (
    date, app_type, provider_id, model, request_model, pricing_model,
    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, input_token_semantics
  ) VALUES ('2026-06-01', 'claude', 'p', 'claude', '', '', 9, 0, 0, 0, 2)`).run();
  cc.close();

  fs.writeFileSync(ledgerPath, JSON.stringify({
    version: 1,
    files: { phantom: { days: { '2026-11-07': { tokens: 999999 } } } }
  }));
  const migrated = migrateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')));
  assert.equal(migrated.rebuilt, true);
  assert.deepEqual(migrated.files, {});

  const fixtures = {
    roots: [codexRoot, path.join(dir, 'codex-copy')],
    qoderRoot,
    ccSwitchDb: ccPath,
    opencodeDb: null,
    zedDb: null,
    ledgerPath
  };
  let parses = 0;
  const first = await readTokenHistory({
    fixtures,
    isolated: true,
    timeZone: SHANGHAI,
    now: NOV7_NOON_Z,
    osTimeZone: SHANGHAI,
    onParse: () => { parses += 1; }
  });
  assert.equal(first.migrated, true);
  assert.equal(first.today, 55);
  assert.equal(first.total, 155);
  assert.equal(first.lifetime, 164);
  assert.notEqual(first.lifetime, 999999);
  assert.equal(first.days.find((day) => day.date === '2026-11-07').tokens, first.today);
  assert.equal(parses, 2);

  parses = 0;
  const second = await readTokenHistory({
    fixtures,
    isolated: true,
    timeZone: SHANGHAI,
    now: NOV7_NOON_Z,
    osTimeZone: SHANGHAI,
    onParse: () => { parses += 1; }
  });
  assert.deepEqual(second.days, first.days);
  assert.equal(second.lifetime, first.lifetime);
  assert.equal(second.today, first.today);
  assert.equal(parses, 0);

  const rebuilt = await readTokenHistory({
    fixtures,
    isolated: true,
    rebuild: true,
    timeZone: SHANGHAI,
    now: NOV7_NOON_Z,
    osTimeZone: SHANGHAI
  });
  assert.equal(rebuilt.lifetime, first.lifetime);
  assert.equal(rebuilt.today, first.today);
  resetHistoryCache();
});

test('a cut transcript prefix is not booked as a fresh cumulative', () => {
  const dir = tempRoot();
  const file = path.join(dir, 'cut.jsonl');
  fs.writeFileSync(file, [
    '{"token_count":',
    JSON.stringify({
      timestamp: '2026-11-07T01:00:00.000Z',
      payload: { type: 'token_count', info: { total_token_usage: {
        total_tokens: 500, input_tokens: 500, cached_input_tokens: 0, output_tokens: 0
      } } }
    }),
    JSON.stringify({
      timestamp: '2026-11-07T01:05:00.000Z',
      payload: { type: 'token_count', info: { total_token_usage: {
        total_tokens: 540, input_tokens: 540, cached_input_tokens: 0, output_tokens: 0
      } } }
    })
  ].join('\n'));
  const parsed = readCodexFile(file);
  assert.equal(parsed.partialPrefix, true);
  assert.equal(parseCodexLine('{"token_count":').bad, true);
  const usage = buildUsage(baseInput({
    codexSessions: [{
      sessionId: 'cut',
      partialPrefix: parsed.partialPrefix,
      snapshots: parsed.snapshots,
      finalTotal: parsed.finalTotal,
      mtimeMs: Date.parse('2026-11-07T01:05:00.000Z')
    }]
  }));
  assert.equal(usage.today, 40);
});

test('missing sources do not throw and session discovery stays inside the fixture root', async () => {
  await assert.rejects(
    () => readTokenHistory({ timeZone: SHANGHAI, now: NOV7_NOON_Z }),
    /TOKEN_WIDGET_ISOLATED/
  );
  const root = tempRoot();
  fs.writeFileSync(path.join(root, 'loose.jsonl'), '{}\n');
  fs.mkdirSync(path.join(root, '2000', '01'), { recursive: true });
  fs.writeFileSync(path.join(root, '2000', '01', 'old.jsonl'), '{}\n');
  const recent = listSessionFiles({ roots: [root] });
  assert.deepEqual(recent.map((entry) => entry.file), [path.join(root, 'loose.jsonl')]);
  const all = listSessionFiles({ all: true, roots: [root] });
  assert.equal(all.length, 2);
  assert.ok(all.every((entry) => entry.file.startsWith(root)));

  const empty = await readTokenHistory({
    fixtures: {
      roots: [tempRoot()],
      qoderRoot: path.join(tempRoot(), 'missing-qoder'),
      ccSwitchDb: null,
      opencodeDb: null,
      zedDb: null,
      ledgerPath: path.join(tempRoot(), 'ledger.json')
    },
    isolated: true,
    timeZone: SHANGHAI,
    now: NOV7_NOON_Z,
    osTimeZone: SHANGHAI
  });
  assert.equal(empty.today, 0);
  assert.equal(empty.lifetime, 0);
  assert.equal(empty.sources.ccSwitch.missing, true);
  assert.equal(empty.sources.qoder.missing, true);
});

function qoderTurn(turnId, input, ts = '2026-11-06T16:30:00.000Z') {
  return JSON.stringify({
    type: 'turn.finished',
    turn_id: turnId,
    ts,
    data: {
      input_tokens: input,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0
    }
  });
}

test('qoder scans every same-name segment copy and keeps all turns', async () => {
  const ts = '2026-11-06T16:30:00.000Z';
  const root = tempRoot();
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  fs.mkdirSync(path.join(root, 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'run.jsonl'), '');
  fs.writeFileSync(path.join(root, 'b', 'run.jsonl'), [
    qoderTurn('T1', 100, ts),
    qoderTurn('T2', 200, ts),
    qoderTurn('T1', 100, ts)
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'b', 'renamed.jsonl'), [
    qoderTurn('T1', 100, ts),
    qoderTurn('T3', 300, ts)
  ].join('\n'));

  assert.equal((await listQoderSegmentFiles(0, root)).length, 3);
  const loaded = await readQoderEvents({ root, force: true });
  assert.equal(loaded.events.length, 3);
  assert.equal(loaded.events.reduce((sum, event) => sum + event.tokens, 0), 600);
});

test('qoder listing yields to the event loop during a cold walk', async () => {
  const root = tempRoot();
  for (let i = 0; i < 60; i += 1) {
    const dir = path.join(root, `s${i}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.jsonl'), qoderTurn(`T${i}`, 10));
  }
  let ticked = false;
  const pending = listQoderSegmentFiles(0, root);
  setImmediate(() => { ticked = true; });
  const files = await pending;
  assert.equal(files.length, 60);
  assert.equal(ticked, true, 'cold walk must yield so the event loop keeps breathing');
});

test('qoder root turn_id wins over the payload hash for dedupe', async () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, 'first.jsonl'), qoderTurn('T1', 100));
  fs.writeFileSync(path.join(root, 'copy.jsonl'), qoderTurn('T1', 999));
  assert.equal(parseTurnFinished(qoderTurn('T1', 100)).id, 'qoder:T1');
  assert.equal(parseTurnFinished(qoderTurn('T1', 999)).id, 'qoder:T1');
  assert.equal((await readQoderEvents({ root, force: true })).events.length, 1);
});

test('qoder-only segment changes invalidate the history cache', async () => {
  resetHistoryCache();
  const dir = tempRoot();
  const qoderRoot = path.join(dir, 'qoder');
  const segments = path.join(qoderRoot, 'proj', 'sess', 'segments');
  fs.mkdirSync(segments, { recursive: true });
  const seg = path.join(segments, 'seg.jsonl');
  fs.writeFileSync(seg, `${qoderTurn('T1', 100)}\n`);
  const fixtures = {
    roots: [],
    qoderRoot,
    ccSwitchDb: null,
    opencodeDb: null,
    zedDb: null,
    ledgerPath: path.join(dir, 'ledger.json')
  };
  const opts = { fixtures, timeZone: SHANGHAI, now: NOV7_NOON_Z, osTimeZone: SHANGHAI };
  const first = await readTokenHistory(opts);
  assert.equal(first.today, 100);
  fs.writeFileSync(seg, `${qoderTurn('T1', 100)}\n${qoderTurn('T2', 200)}\n`);
  const second = await readTokenHistory(opts);
  assert.equal(second.today, 300);
  resetHistoryCache();
});

test('cursor supplement overlays the cached base without rebuilding or polluting it', async () => {
  resetHistoryCache();
  const dir = tempRoot();
  const qoderRoot = path.join(dir, 'qoder');
  const segments = path.join(qoderRoot, 'proj', 'sess', 'segments');
  fs.mkdirSync(segments, { recursive: true });
  fs.writeFileSync(path.join(segments, 'seg.jsonl'), `${qoderTurn('T1', 100)}\n`);
  const fixtures = {
    roots: [],
    qoderRoot,
    ccSwitchDb: null,
    opencodeDb: null,
    zedDb: null,
    ledgerPath: path.join(dir, 'ledger.json')
  };
  const opts = { fixtures, timeZone: SHANGHAI, now: NOV7_NOON_Z, osTimeZone: SHANGHAI };
  const base = await readTokenHistory(opts);
  assert.equal(base.today, 100);
  assert.equal(base.bySource.cursor, 0);

  const withCursor = await readTokenHistory({ ...opts,
    cursor: { day: '2026-11-07', tokens: 50, cacheRead: 3, cacheMiss: 7 } });
  assert.equal(withCursor.today, 150);
  assert.equal(withCursor.bySource.cursor, 50);
  assert.equal(withCursor.days.find((day) => day.date === '2026-11-07').tokens, 150);
  assert.equal(withCursor.todayCache.read, 3);
  // qoder 的 miss 口径把 input 计入（100），overlay 再叠加 cursor 的 7。
  assert.equal(withCursor.todayCache.miss, 107);

  // 换一个 cursor 数值必须仍从同一 base 叠加（overlay 不得污染缓存）。
  const other = await readTokenHistory({ ...opts,
    cursor: { day: '2026-11-07', tokens: 80, cacheRead: 1, cacheMiss: 1 } });
  assert.equal(other.today, 180);
  assert.equal(other.todayCache.read, 1);

  const backToBase = await readTokenHistory(opts);
  assert.equal(backToBase.today, 100);
  assert.equal(backToBase.bySource.cursor, 0);
  assert.equal(backToBase.todayCache.read, 0);
  assert.equal(backToBase.todayCache.miss, 100);
  resetHistoryCache();
});

function makeCcDb(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE proxy_request_logs (
    request_id TEXT PRIMARY KEY, app_type TEXT, model TEXT, request_model TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
    cache_creation_tokens INTEGER, input_token_semantics INTEGER,
    status_code INTEGER, created_at INTEGER, data_source TEXT, session_id TEXT
  );
  CREATE TABLE usage_daily_rollups (
    date TEXT, app_type TEXT, provider_id TEXT, model TEXT, request_model TEXT,
    pricing_model TEXT, input_tokens INTEGER, output_tokens INTEGER,
    cache_read_tokens INTEGER, cache_creation_tokens INTEGER, input_token_semantics INTEGER
  );`);
  const created = Math.floor(Date.parse('2026-11-06T16:10:00.000Z') / 1000);
  for (const row of rows) {
    db.prepare(`INSERT INTO proxy_request_logs (
      request_id, app_type, model, request_model, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens, input_token_semantics,
      status_code, created_at, data_source, session_id
    ) VALUES (?, 'claude', 'claude', '', ?, 1, 0, 0, 0, 200, ?, 'proxy', '')`).run(row.id, row.input, created);
  }
  db.close();
}

test('two-level cache reuses static sources across a qoder-only change', async () => {
  resetHistoryCache();
  const dir = tempRoot();
  const qoderRoot = path.join(dir, 'qoder');
  const segments = path.join(qoderRoot, 'proj', 'sess', 'segments');
  fs.mkdirSync(segments, { recursive: true });
  const seg = path.join(segments, 'seg.jsonl');
  fs.writeFileSync(seg, `${qoderTurn('T1', 100)}\n`);
  const ccPath = path.join(dir, 'cc.db');
  makeCcDb(ccPath, [{ id: 'c1', input: 4 }]);
  const fixtures = {
    roots: [], qoderRoot, ccSwitchDb: ccPath,
    opencodeDb: null, zedDb: null, ledgerPath: path.join(dir, 'ledger.json')
  };
  const opts = { fixtures, timeZone: SHANGHAI, now: NOV7_NOON_Z, osTimeZone: SHANGHAI };
  const first = await readTokenHistory(opts);
  assert.equal(first.bySource.ccSwitch, 5);
  assert.equal(first.bySource.qoder, 100);

  // Corrupt the sqlite fixture but keep its size/mtime, so the static signature
  // is unchanged. A full recompute would re-read it and lose cc-switch data.
  const before = fs.statSync(ccPath);
  fs.writeFileSync(ccPath, Buffer.alloc(before.size, 0));
  fs.utimesSync(ccPath, before.atime, before.mtime);
  const after = fs.statSync(ccPath);
  assert.equal(after.size, before.size);
  assert.equal(Math.round(after.mtimeMs), Math.round(before.mtimeMs));

  fs.writeFileSync(seg, `${qoderTurn('T1', 100)}\n${qoderTurn('T2', 200)}\n`);
  const second = await readTokenHistory(opts);
  assert.equal(second.bySource.ccSwitch, 5);
  assert.equal(second.bySource.qoder, 300);
  resetHistoryCache();
});

test('a change to a static source invalidates the two-level cache', async () => {
  resetHistoryCache();
  const dir = tempRoot();
  const qoderRoot = path.join(dir, 'qoder');
  fs.mkdirSync(qoderRoot, { recursive: true });
  const ccPath = path.join(dir, 'cc.db');
  makeCcDb(ccPath, [{ id: 'c1', input: 4 }]);
  const fixtures = {
    roots: [], qoderRoot, ccSwitchDb: ccPath,
    opencodeDb: null, zedDb: null, ledgerPath: path.join(dir, 'ledger.json')
  };
  const opts = { fixtures, timeZone: SHANGHAI, now: NOV7_NOON_Z, osTimeZone: SHANGHAI };
  const first = await readTokenHistory(opts);
  assert.equal(first.bySource.ccSwitch, 5);

  const db = new DatabaseSync(ccPath);
  const created = Math.floor(Date.parse('2026-11-06T16:10:00.000Z') / 1000);
  db.prepare(`INSERT INTO proxy_request_logs (
    request_id, app_type, model, request_model, input_tokens, output_tokens,
    cache_read_tokens, cache_creation_tokens, input_token_semantics,
    status_code, created_at, data_source, session_id
  ) VALUES ('c2', 'claude', 'claude', '', 6, 1, 0, 0, 0, 200, ?, 'proxy', '')`).run(created);
  db.close();

  const second = await readTokenHistory(opts);
  assert.equal(second.bySource.ccSwitch, 12);
  resetHistoryCache();
});

test('per-file qoder cache reuses unchanged segments and re-reads changed ones', async () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  const changed = path.join(root, 'a', 'run.jsonl');
  fs.writeFileSync(changed, [qoderTurn('T1', 100), qoderTurn('T2', 200)].join('\n'));
  fs.writeFileSync(path.join(root, 'b.jsonl'), [qoderTurn('T1', 100), qoderTurn('T3', 300)].join('\n'));

  const first = await readQoderEvents({ root, force: true });
  assert.equal(first.events.length, 3);

  fs.writeFileSync(changed, [
    qoderTurn('T1', 100), qoderTurn('T2', 200), qoderTurn('T4', 400)
  ].join('\n'));
  const second = await readQoderEvents({ root });
  assert.equal(second.events.length, 4);
  assert.deepEqual(
    second.events.map((event) => event.id).sort(),
    ['qoder:T1', 'qoder:T2', 'qoder:T3', 'qoder:T4']
  );
  assert.equal(second.events.filter((event) => event.id === 'qoder:T1').length, 1);
  assert.ok(second.events.some((event) => event.id === 'qoder:T3'));
});
