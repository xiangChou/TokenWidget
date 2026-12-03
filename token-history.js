// Token history for the logo panel and the today cell.
//
// Every view uses buildUsage() in token-ledger.js: the same day key, the same
// cache/reasoning rules, and the same duplicate/reset handling. The heatmap
// window is the civil month span. Lifetime is every day that span's formula
// produced, including days outside the window. Today is that ledger's row for
// the current civil date.
//
// cc-switch is https://github.com/farion1231/cc-switch v4.0.26. token-monitor
// v0.87.0 (https://github.com/Javis603/token-monitor) does not read this
// database; its engine is tokscale. Native Codex/Opencode/Qoder/Zed rows are
// kept and reconciled with the proxy instead of being dropped.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { listSessionFiles } = require('./codex-files');
const { opencodeDbPath, opencodeSessionSource } = require('./opencode-db');
const { listQoderSegmentFiles, readQoderEvents } = require('./qoder-logs');
const { dayKey, osTimeZone, resolveTimeZone } = require('./token-time');
const {
  PARSER_VERSION,
  buildUsage,
  cachedFile,
  migrateLedger,
  windowBounds
} = require('./token-ledger');

const home = os.homedir();
const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
const DEFAULT_CC_SWITCH_DB = path.join(home, '.cc-switch', 'cc-switch.db');
const DEFAULT_ZED_DB = path.join(localAppData, 'Zed', 'threads', 'threads.db');
const DEFAULT_LEDGER = path.join(__dirname, '.cache', 'usage-ledger.json');
const MONTHS = 5;
const SESSION_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

let memory = null;
// Per-source caches: a Codex session change must not re-read the 31 MB
// cc-switch database. Each source is keyed by its own file signature.
let sourceCache = { cc: null, codex: null, opencode: null, zed: null };
let cursorNote = null;
// Within this window of the last rebuild, non-forced calls return the cached
// result without re-walking the session tree. Double-click and the 60 s poll
// both land here; the cursor overlay is still applied fresh on every call.
const REBUILD_THROTTLE_MS = 45_000;
let lastRebuildAt = 0;

function sessionIdOf(file) {
  const match = path.basename(file).match(SESSION_UUID);
  return match ? match[0].toLowerCase() : path.basename(file);
}

function forEachLine(file, visit) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(256 * 1024);
    let pending = Buffer.alloc(0);
    let pos = 0;
    while (pos < size) {
      const count = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!count) break;
      pos += count;
      pending = Buffer.concat([pending, buf.subarray(0, count)]);
      let start = 0;
      for (let index = 0; index < pending.length; index += 1) {
        if (pending[index] !== 10) continue;
        let end = index;
        if (end > start && pending[end - 1] === 13) end -= 1;
        visit(pending.toString('utf8', start, end));
        start = index + 1;
      }
      pending = pending.subarray(start);
    }
    if (pending.length) visit(pending.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function parseCodexLine(line) {
  if (!line || !line.includes('token_count')) return null;
  try {
    const record = JSON.parse(line);
    const info = record?.payload?.info?.total_token_usage || record?.payload?.total_token_usage;
    if (!info || typeof info !== 'object') return null;
    const total = Number(info.total_tokens);
    if (!Number.isFinite(total)) return { bad: true };
    const at = Date.parse(record.timestamp || record.payload?.timestamp || '');
    return {
      at: Number.isFinite(at) ? at : null,
      total,
      input: Number(info.input_tokens) || 0,
      cached: Number(info.cached_input_tokens) || 0,
      output: Number(info.output_tokens) || 0,
      hasReasoning: info.reasoning_output_tokens != null || info.reasoning_tokens != null
    };
  } catch {
    return { bad: true };
  }
}

function readCodexFile(file) {
  const snapshots = [];
  let partialPrefix = false;
  let seenGood = false;
  let inexactMiddle = false;
  let finalTotal = 0;
  forEachLine(file, (line) => {
    if (!line.trim()) return;
    const parsed = parseCodexLine(line);
    if (!parsed) return;
    if (parsed.bad) {
      if (!seenGood) partialPrefix = true;
      else inexactMiddle = true;
      return;
    }
    seenGood = true;
    if (parsed.total > finalTotal) finalTotal = parsed.total;
    snapshots.push(parsed);
  });
  return { snapshots, partialPrefix, inexactMiddle, finalTotal };
}

function loadLedger(file) {
  try {
    if (!file || !fs.existsSync(file)) return migrateLedger(null);
    return migrateLedger(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return migrateLedger(null);
  }
}

function saveLedger(file, ledger) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    version: ledger.version,
    parserVersion: ledger.parserVersion,
    files: ledger.files
  }));
  if (fs.existsSync(file)) fs.unlinkSync(file);
  fs.renameSync(tmp, file);
}

function rememberFile(ledger, key, stat, payload) {
  ledger.files[key] = {
    parserVersion: PARSER_VERSION,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ...payload
  };
}

async function codexSessions(roots, ledger, options) {
  const files = listSessionFiles({ all: true, roots });
  const grouped = new Map();
  for (let index = 0; index < files.length; index += 1) {
    const entry = files[index];
    let parsed = null;
    const cached = options.rebuild ? null : cachedFile(ledger, entry.file, entry);
    if (cached?.snapshots) {
      parsed = cached;
    } else {
      options.onParse?.(entry.file);
      try {
        const fresh = readCodexFile(entry.file);
        parsed = fresh;
        rememberFile(ledger, entry.file, entry, {
          snapshots: fresh.snapshots,
          partialPrefix: fresh.partialPrefix,
          inexactMiddle: fresh.inexactMiddle,
          finalTotal: fresh.finalTotal
        });
      } catch {
        parsed = { snapshots: [], partialPrefix: true, inexactMiddle: false, finalTotal: 0, missing: true };
      }
    }
    const sessionId = sessionIdOf(entry.file);
    if (!grouped.has(sessionId)) {
      grouped.set(sessionId, {
        sessionId,
        snapshots: [],
        partialPrefix: true,
        inexactMiddle: false,
        finalTotal: 0,
        mtimeMs: 0,
        complete: false
      });
    }
    const group = grouped.get(sessionId);
    group.snapshots.push(...(parsed.snapshots || []));
    group.inexactMiddle = group.inexactMiddle || Boolean(parsed.inexactMiddle);
    group.finalTotal = Math.max(group.finalTotal, parsed.finalTotal || 0);
    group.mtimeMs = Math.max(group.mtimeMs, entry.mtimeMs || 0);
    if (!parsed.partialPrefix) group.complete = true;
    // Yield often enough that a cold boot scan never parks the main process
    // for more than a few files' worth of reading.
    if (index % 3 === 2) await new Promise((resolve) => setImmediate(resolve));
  }
  for (const group of grouped.values()) {
    group.partialPrefix = !group.complete && group.snapshots.some((shot) => shot && shot.bad !== true);
    if (group.complete) group.partialPrefix = false;
  }
  return [...grouped.values()];
}

function openReadonly(file) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file, { readOnly: true });
}

const yieldTick = () => new Promise((resolve) => setImmediate(resolve));

// The 31MB cc-switch database is loaded whole on every static-source rebuild.
// `.all()` did that in one synchronous gulp on the main process; iterating in
// batches with a yield keeps the UI responsive while the same rows load.
async function ccSwitchInput(file) {
  if (!file || !fs.existsSync(file)) {
    return { logs: [], rollups: [], missing: !file, schemaFallback: false };
  }
  let db;
  try {
    db = openReadonly(file);
    let schemaFallback = false;
    let logs = await selectLogs(db, true);
    if (!logs) {
      schemaFallback = true;
      logs = await selectLogs(db, false) || [];
    }
    let rollups = await selectRollups(db, true);
    if (!rollups) {
      schemaFallback = true;
      rollups = await selectRollups(db, false) || [];
    }
    return { logs, rollups, missing: false, schemaFallback };
  } catch (error) {
    console.warn('[token-history] cc-switch read failed:', error.message);
    return { logs: [], rollups: [], missing: true, schemaFallback: true, error: error.message };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

const SQL_BATCH_YIELD = 500;

async function selectLogs(db, full) {
  const sql = full
    ? `SELECT request_id, COALESCE(app_type, '') AS app, input_tokens, output_tokens,
              cache_read_tokens, cache_creation_tokens,
              COALESCE(input_token_semantics, 0) AS semantics,
              status_code, created_at, COALESCE(data_source, 'proxy') AS data_source,
              COALESCE(session_id, '') AS session_id, COALESCE(model, '') AS model,
              COALESCE(request_model, '') AS request_model
       FROM proxy_request_logs`
    : `SELECT request_id, COALESCE(app_type, '') AS app, input_tokens, output_tokens,
              cache_read_tokens, cache_creation_tokens, created_at,
              COALESCE(model, '') AS model
       FROM proxy_request_logs`;
  try {
    const rows = [];
    let count = 0;
    for (const row of db.prepare(sql).iterate()) {
      rows.push({
        requestId: row.request_id,
        app: row.app,
        input: row.input_tokens,
        output: row.output_tokens,
        cacheRead: row.cache_read_tokens,
        cacheWrite: row.cache_creation_tokens,
        semantics: full ? row.semantics : 0,
        status: full ? row.status_code : null,
        at: row.created_at,
        dataSource: full ? row.data_source : 'proxy',
        sessionId: full ? row.session_id : '',
        model: row.model,
        requestModel: full ? row.request_model : ''
      });
      if (++count % SQL_BATCH_YIELD === 0) await yieldTick();
    }
    return rows;
  } catch {
    return null;
  }
}

async function selectRollups(db, full) {
  const sql = full
    ? `SELECT date, COALESCE(app_type, '') AS app, input_tokens, output_tokens,
              cache_read_tokens, cache_creation_tokens,
              COALESCE(input_token_semantics, 0) AS semantics,
              provider_id, model, request_model, pricing_model
       FROM usage_daily_rollups`
    : `SELECT date, COALESCE(app_type, '') AS app, input_tokens, output_tokens,
              cache_read_tokens, cache_creation_tokens
       FROM usage_daily_rollups`;
  try {
    const rows = [];
    let count = 0;
    for (const row of db.prepare(sql).iterate()) {
      rows.push({
        date: row.date,
        app: row.app,
        input: row.input_tokens,
        output: row.output_tokens,
        cacheRead: row.cache_read_tokens,
        cacheWrite: row.cache_creation_tokens,
        semantics: full ? row.semantics : 0,
        identity: [row.provider_id, row.model, row.request_model, row.pricing_model].filter(Boolean).join('|')
      });
      if (++count % SQL_BATCH_YIELD === 0) await yieldTick();
    }
    return rows;
  } catch {
    return null;
  }
}

async function opencodeSessions(file) {
  if (!file || !fs.existsSync(file)) return [];
  const readDb = async (db) => {
    const source = opencodeSessionSource(db);
    const rows = [];
    let count = 0;
    for (const row of db.prepare(
      `SELECT id, time_created, tokens_input, tokens_output, tokens_reasoning,
              tokens_cache_read, tokens_cache_write FROM ${source}`
    ).iterate()) {
      rows.push({
        id: row.id,
        timeCreated: row.time_created,
        input: row.tokens_input,
        output: row.tokens_output,
        reasoning: row.tokens_reasoning,
        cacheRead: row.tokens_cache_read,
        cacheWrite: row.tokens_cache_write
      });
      if (++count % SQL_BATCH_YIELD === 0) await yieldTick();
    }
    return rows;
  };
  try {
    const db = openReadonly(file);
    try {
      return await readDb(db);
    } finally {
      db.close();
    }
  } catch {
    try {
      const copy = path.join(os.tmpdir(), `token-widget-oc-history-${process.pid}.db`);
      fs.copyFileSync(file, copy);
      try {
        const db = openReadonly(copy);
        try {
          return await readDb(db);
        } finally {
          db.close();
        }
      } finally {
        try { fs.unlinkSync(copy); } catch { /* best effort */ }
      }
    } catch (error) {
      console.warn('[token-history] opencode read failed:', error.message);
      return [];
    }
  }
}

async function zedThreads(file, ledger, options) {
  if (!file || !fs.existsSync(file)) return [];
  let db;
  try {
    db = openReadonly(file);
    const threads = [];
    let count = 0;
    for (const row of db.prepare('SELECT rowid AS id, updated_at, data FROM threads').iterate()) {
      const key = `zed:${row.id}:${row.updated_at}`;
      const cached = options.rebuild ? null : ledger.files[key];
      if (cached?.zed) {
        threads.push(cached.zed);
        continue;
      }
      options.onParse?.(key);
      const parsed = parseZedBlob(row.data);
      const text = String(row.updated_at || '');
      const zoneExplicit = /Z$|[+-]\d{2}:?\d{2}$/.test(text) || typeof row.updated_at === 'number';
      const thread = {
        id: row.id,
        at: row.updated_at,
        zoneExplicit,
        snapshots: parsed.snapshots
      };
      ledger.files[key] = { parserVersion: PARSER_VERSION, size: 0, mtimeMs: 0, zed: thread };
      threads.push(thread);
      // zstdDecompressSync per uncached blob is the expensive row here.
      if (++count % 20 === 0) await yieldTick();
    }
    return threads;
  } catch (error) {
    console.warn('[token-history] Zed read failed:', error.message);
    return [];
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

function parseZedBlob(blob) {
  if (!blob) return { snapshots: [] };
  let text = '';
  try {
    text = require('node:zlib').zstdDecompressSync(blob).toString('latin1');
  } catch {
    return { snapshots: [] };
  }
  const snapshots = [];
  const pattern = /cumulative_token_usage":\{([^}]*)\}/g;
  for (const match of text.matchAll(pattern)) {
    let total = 0;
    for (const field of match[1].matchAll(/"([a-z_]*tokens)":(\d+)/g)) {
      if (field[1] === 'total_tokens') continue;
      total += Number(field[2]);
    }
    snapshots.push(total);
  }
  return { snapshots };
}

function fixtureOrDefault(options) {
  if (process.env.TOKEN_WIDGET_ISOLATED === '1' && !options.fixtures) {
    throw new Error('TOKEN_WIDGET_ISOLATED refuses default home paths');
  }
  const fixtures = options.fixtures;
  if (fixtures) {
    return {
      roots: fixtures.roots || [],
      qoderRoot: fixtures.qoderRoot || path.join(os.tmpdir(), 'token-widget-no-qoder'),
      ccSwitchDb: fixtures.ccSwitchDb || null,
      opencodeDb: fixtures.opencodeDb || null,
      zedDb: fixtures.zedDb || null,
      ledgerPath: fixtures.ledgerPath || null
    };
  }
  return {
    roots: undefined,
    qoderRoot: undefined,
    ccSwitchDb: DEFAULT_CC_SWITCH_DB,
    opencodeDb: opencodeDbPath(),
    zedDb: DEFAULT_ZED_DB,
    ledgerPath: DEFAULT_LEDGER
  };
}

async function signatureOf(paths, todayKey, timeZone) {
  // cursor 补充不参与签名：Cursor 官方日聚合每次刷新都会增长，若参与签名，
  // 每次刷新都会打穿 memory 缓存、触发整轮 buildUsage 重建——双击刷新时
  // 内存瞬间翻倍的元凶。cursor 现在以 overlay 方式叠加在缓存的 base 上。
  const stamp = (file) => {
    try {
      const stat = fs.statSync(file);
      return `${file}:${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch {
      return `${file}:missing`;
    }
  };
  const ccSig = paths.ccSwitchDb ? stamp(paths.ccSwitchDb) : 'cc:absent';
  const ocSig = paths.opencodeDb ? stamp(paths.opencodeDb) : 'oc:absent';
  const zedSig = paths.zedDb ? stamp(paths.zedDb) : 'zed:absent';
  const codexParts = [];
  try {
    for (const entry of listSessionFiles({ all: true, roots: paths.roots })) {
      codexParts.push(`${entry.file}:${entry.size}:${Math.round(entry.mtimeMs)}`);
    }
  } catch {
    codexParts.push('codex-unreadable');
  }
  const codexSig = codexParts.join('\n');
  const context = `${timeZone}|${todayKey}|qoderRoot:${String(paths.qoderRoot)}|roots:${(paths.roots || []).join('|')}`;
  const staticParts = [context, ccSig, ocSig, zedSig, codexSig];

  const qoderParts = [];
  let qoderFiles = [];
  try {
    qoderFiles = await listQoderSegmentFiles(0, paths.qoderRoot);
    for (const entry of qoderFiles) {
      qoderParts.push(`${entry.file}:${entry.size}:${Math.round(entry.mtimeMs)}`);
    }
  } catch {
    qoderParts.push('qoder-unreadable');
  }
  return {
    signature: [...staticParts, ...qoderParts].join('\n'),
    staticSignature: staticParts.join('\n'),
    qoderFiles,
    sourceSigs: { cc: ccSig, opencode: ocSig, zed: zedSig, codex: codexSig }
  };
}

// Cursor 日聚合是"仅今天"的增量补充，数值每次刷新都在涨。base 永远不含
// cursor，缓存签名也就与 cursor 无关；每次调用只做一层浅拷贝修补，把
// cursor 的量叠加到今天的合计/明细/热力图上，避免整轮重建。
function applyCursorOverlay(base, cursor, todayKey) {
  const tokens = Number(cursor?.tokens) || 0;
  if (!(tokens > 0)) return base;
  const day = cursor.day || todayKey;
  const isToday = day === todayKey;
  const inWindow = day >= base.from && day <= base.to;
  const days = base.days.slice();
  const index = days.findIndex((entry) => entry.date === day);
  if (index >= 0) {
    days[index] = { ...days[index], tokens: days[index].tokens + tokens };
  } else {
    days.push({ date: day, tokens, inexact: false, reasons: [] });
    days.sort((left, right) => left.date.localeCompare(right.date));
  }
  return {
    ...base,
    today: base.today + (isToday ? tokens : 0),
    total: base.total + (inWindow ? tokens : 0),
    lifetime: base.lifetime + tokens,
    days,
    sources: { ...base.sources, cursor: {
      tokens,
      read: Number(cursor.cacheRead) || 0,
      miss: Number(cursor.cacheMiss) || 0,
      lifetime: tokens,
      inexact: false
    } },
    bySource: { ...base.bySource, cursor: isToday ? tokens : 0 },
    todayCache: {
      ...base.todayCache,
      read: base.todayCache.read + (Number(cursor.cacheRead) || 0),
      miss: base.todayCache.miss + (Number(cursor.cacheMiss) || 0)
    }
  };
}

async function collect(options = {}) {
  const zone = resolveTimeZone({
    timeZone: options.timeZone,
    skipConfig: Boolean(options.fixtures) || options.skipConfig
  });
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const todayKey = dayKey(now, zone.timeZone);
  const bounds = windowBounds(todayKey, MONTHS);
  const paths = fixtureOrDefault(options);
  const cursor = options.cursor === undefined ? cursorNote : options.cursor;

  // Within the throttle window, return the cached base with a fresh cursor
  // overlay — no signature walk, no aggregation. Double-click and the 60 s
  // poll both land here; tests (fixtures/isolated) always bypass it.
  if (!options.force && !options.isolated && !options.fixtures && memory
    && Date.now() - lastRebuildAt < REBUILD_THROTTLE_MS
    && memory.todayKey === todayKey
    && memory.timeZone === zone.timeZone) {
    return applyCursorOverlay(memory.value, cursor, todayKey);
  }

  const sig = await signatureOf(paths, todayKey, zone.timeZone);
  if (!options.force && !options.isolated && memory
    && memory.signature === sig.signature
    && memory.todayKey === todayKey
    && memory.timeZone === zone.timeZone) {
    return applyCursorOverlay(memory.value, cursor, todayKey);
  }

  // Per-source cache: only re-read sources whose own file signature changed.
  // A new Codex session no longer forces a 31 MB cc-switch re-read.
  const canReuse = !options.force && !options.isolated && !options.rebuild
    && !options.onParse;
  const ccHit = canReuse && sourceCache.cc && sourceCache.cc.signature === sig.sourceSigs.cc;
  const codexHit = canReuse && sourceCache.codex && sourceCache.codex.signature === sig.sourceSigs.codex;
  const ocHit = canReuse && sourceCache.opencode && sourceCache.opencode.signature === sig.sourceSigs.opencode;
  const zedHit = canReuse && sourceCache.zed && sourceCache.zed.signature === sig.sourceSigs.zed;
  const anyMiss = !ccHit || !codexHit || !ocHit || !zedHit;

  // Drop the old assembled result and the stale source entries before reading
  // so old and new copies are never both on the heap.
  memory = null;
  if (!options.isolated) {
    if (!ccHit) sourceCache.cc = null;
    if (!codexHit) sourceCache.codex = null;
    if (!ocHit) sourceCache.opencode = null;
    if (!zedHit) sourceCache.zed = null;
  }
  const ledger = anyMiss ? loadLedger(paths.ledgerPath) : null;

  const cc = ccHit ? sourceCache.cc.data : await ccSwitchInput(paths.ccSwitchDb);
  const sessions = codexHit ? sourceCache.codex.data : await codexSessions(paths.roots, ledger, options);
  const opencode = ocHit ? sourceCache.opencode.data : await opencodeSessions(paths.opencodeDb);
  const zed = zedHit ? sourceCache.zed.data : await zedThreads(paths.zedDb, ledger, options);

  if (!options.isolated) {
    if (!ccHit) sourceCache.cc = { signature: sig.sourceSigs.cc, data: cc };
    if (!codexHit) sourceCache.codex = { signature: sig.sourceSigs.codex, data: sessions };
    if (!ocHit) sourceCache.opencode = { signature: sig.sourceSigs.opencode, data: opencode };
    if (!zedHit) sourceCache.zed = { signature: sig.sourceSigs.zed, data: zed };
  }

  const qoder = await readQoderEvents({
    root: paths.qoderRoot,
    files: sig.qoderFiles,
    timeZone: zone.timeZone,
    skipConfig: Boolean(options.fixtures) || options.skipConfig
  });
  const usage = buildUsage({
    timeZone: zone.timeZone,
    osTimeZone: options.osTimeZone || osTimeZone(),
    todayKey,
    from: bounds.from,
    to: bounds.to,
    ccSwitchLogs: cc.logs,
    ccSwitchRollups: cc.rollups,
    schemaFallback: cc.schemaFallback,
    timeZoneFallback: zone.fallback,
    codexSessions: sessions,
    opencodeSessions: opencode,
    zedThreads: zed,
    qoderEvents: qoder.events,
    // base 永远不含 cursor 补充；cursor 由 applyCursorOverlay 在返回前叠加。
    cursor: null,
    cursorHistoryMissing: false
  });
  usage.cursorPartial = true;
  usage.months = MONTHS;
  usage.updatedAt = new Date(now).toISOString();
  usage.migrated = anyMiss && ledger ? (ledger.rebuilt && ledger.migratedFrom !== null) : false;
  usage.qoderReasoning = qoder.reasoningIncluded;
  usage.sources.qoder.reasoning = qoder.reasoningIncluded;
  if (qoder.partial) usage.sources.qoder.inexact = true;
  if (qoder.missing) usage.sources.qoder.missing = true;
  if (cc.missing) usage.sources.ccSwitch.missing = true;
  if (ledger && (!codexHit || !zedHit)) saveLedger(paths.ledgerPath, ledger);
  const value = usage;
  if (!options.isolated) {
    memory = { signature: sig.signature, todayKey, timeZone: zone.timeZone, value };
    lastRebuildAt = Date.now();
  }
  return applyCursorOverlay(value, cursor, todayKey);
}

async function readTokenHistory(options = {}) {
  return collect(options);
}

async function readTodayUsage(options = {}) {
  if (options.cursor !== undefined) cursorNote = options.cursor;
  const usage = await collect({ ...options, cursor: options.cursor === undefined ? cursorNote : options.cursor });
  return {
    date: usage.todayKey,
    tokens: usage.today,
    bySource: usage.bySource,
    lifetime: usage.lifetime,
    total: usage.total,
    inexact: usage.inexact,
    timeZone: usage.timeZone,
    coverage: usage.coverage,
    cache: {
      ...(usage.todayCache || { read: 0, miss: 0, inexact: true }),
      note: '各来源的 miss 定义不同，合计命中率不是精确值。'
    },
    days: usage.days
  };
}

function resetHistoryCache() {
  memory = null;
  sourceCache = { cc: null, codex: null, opencode: null, zed: null };
  cursorNote = null;
  lastRebuildAt = 0;
}

module.exports = {
  MONTHS,
  parseCodexLine,
  readCodexFile,
  readTodayUsage,
  readTokenHistory,
  resetHistoryCache
};
