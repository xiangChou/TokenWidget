const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { fetchTraeCredits, fetchTraeTodayCredits } = require('./credits-service');
const { fetchKiroUsage, KIRO_CREDIT_TOTAL } = require('./kiro-usage');
const { guardedFetch, configureNetwork } = require('./net-guard');
const { dayKey, dayRangeMs, resolveTimeZone } = require('./token-time');
const { readTodayUsage } = require('./token-history');

// All providers are read from official sources or local stores the user already
// has on this machine — no browser sign-in window and no scraping.
// - Cursor    : local desktop/CLI credential -> official DashboardService gRPC endpoint
// - DeepSeek  : official public REST API with an API key
// - 今日      : Cursor Dashboard 日聚合 + 本机账本里的当日用量（含 Qoder 日志）
// - Kiro      : 本机 Kiro CLI / IDE 登录态 -> Get-Usage-Limits
// accent     = 深色玻璃上的环/标色（亮色相）
// accentLight = 同一色相在白底上的可读版本：压暗 + 提饱和。
// 两者必须成对提供；renderer 把它们一起写进 CSS 变量，由主题挑一个用，
// 所以切主题不需要重绘环。
const providers = [
  {
    id: 'cursor',
    name: 'Cursor',
    accent: '#b6f36b',
    accentLight: '#4f7f1a',
    source: 'local-credential',
    unit: 'percent'
  },
  {
    // Cursor 的 API 额度桶是另一个环：紫罗兰比柠檬更亮更饱和，缩小后仍分得开。
    id: 'cursor-api',
    name: 'Cursor API',
    accent: '#c084fc',
    accentLight: '#7c22ce',
    source: 'local-credential',
    unit: 'percent'
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    // 琥珀：和柠檬、紫罗兰、青绿、玫瑰错开。
    accent: '#f5a524',
    accentLight: '#a95c07',
    source: 'api-key',
    unit: 'currency'
  },
  {
    id: 'trae-credits',
    name: 'Trae 积分',
    accent: '#2dd4bf',
    accentLight: '#0f766e',
    source: 'local-credential',
    unit: 'credits',
    creditTotal: 5000
  },
  {
    // 玫瑰：和琥珀、紫罗兰、青绿都错开。满环是 4500 积分，按剩余占比填充。
    id: 'kiro',
    name: 'Kiro',
    accent: '#fb7185',
    accentLight: '#be123c',
    source: 'local-credential',
    unit: 'credits',
    creditTotal: KIRO_CREDIT_TOTAL
  },
  {
    // 今日用量：Cursor 官方日聚合 + 本机 Qoder 日用量。stat 格：不画环，
    // 只有标题 + 数值（对齐对方 rail 的 stat cell 形态）。
    id: 'qoder-today',
    name: '今日',
    accent: '#38bdf8',
    accentLight: '#0284c7',
    source: 'mixed',
    unit: 'tokens-today',
    stat: true
  }
];

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

// User-level config file. Kept compatible with the sibling TokenLab project.
const configPath = path.join(home, '.codex-usage-tracker.json');
// Widget-local overrides (optional).
const localConfigPath = path.join(__dirname, 'usage-config.json');
// Remembers the highest observed balance so a ring can show a ratio without config.
const balanceBaselinePath = path.join(__dirname, '.cache', 'balance.json');

const clamp = (value) => Math.max(0, Math.min(100, value));

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    let raw = fs.readFileSync(file, 'utf8');
    // Some editors write UTF-8 BOMs, which JSON.parse rejects outright. The
    // marker is detected rather than declared, so the flag callers used to pass
    // is gone.
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (error) {
    console.warn(`[usage-service] cannot read ${file}: ${error.message}`);
    return null;
  }
}

function loadConfig() {
  const merged = { ...(readJson(configPath) || {}) };
  const local = readJson(localConfigPath);
  if (local) {
    for (const [key, value] of Object.entries(local)) {
      if (key.startsWith('_')) continue;
      merged[key] = { ...(merged[key] || {}), ...value };
    }
  }
  return merged;
}

// ---------------------------------------------------------------- Cursor ----

// Recent Cursor desktop builds encrypt cursorAuth/accessToken at rest with
// Electron safeStorage. The vscdb value is `cursor-safe-storage:v1:` plus the
// base64 of encryptString(jwt). Sending that ciphertext as a Bearer token is
// what produced the widget's ERROR_NOT_LOGGED_IN / 登录失效 state.
const CURSOR_SAFE_STORAGE_PREFIX = 'cursor-safe-storage:v1:';
const CURSOR_OSCRYPT_PREFIX = 'v10';
const CURSOR_DPAPI_PREFIX = 'DPAPI';

let cursorOsCryptKeyCache = null;

function isEncryptedCursorToken(value) {
  return typeof value === 'string' && value.startsWith(CURSOR_SAFE_STORAGE_PREFIX);
}

function decodeJwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return null;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function isUsableCursorSessionToken(value) {
  if (typeof value !== 'string') return false;
  const token = value.trim();
  if (!token || isEncryptedCursorToken(token) || token.split('.').length !== 3) return false;
  const payload = decodeJwtPayload(token);
  if (payload?.exp && Date.now() >= Number(payload.exp) * 1000) return false;
  return true;
}

// The DPAPI unwrap spawns PowerShell, which used to run via execFileSync and
// froze the whole Electron main process for the duration of every refresh —
// the widget's drag/hover timers all stall behind it ("卡死"). The plaintext
// is cached per sealed value and the spawn itself is now async, so only the
// first refresh pays for the decryption and nothing blocks the event loop.
const cursorTokenDecrypts = new Map();

async function unsealCursorToken(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (!isEncryptedCursorToken(trimmed)) return trimmed;
  if (cursorTokenDecrypts.has(trimmed)) return cursorTokenDecrypts.get(trimmed);
  try {
    const token = await decryptCursorSafeStorage(trimmed);
    if (cursorTokenDecrypts.size > 8) cursorTokenDecrypts.clear();
    cursorTokenDecrypts.set(trimmed, token);
    return token;
  } catch (error) {
    // Failures are not cached: a transient PowerShell glitch must not pin a
    // dead token for the whole session.
    console.warn(`[usage-service] cannot decrypt Cursor desktop token: ${error.message}`);
    return null;
  }
}

async function pickCursorToken(raw, origin) {
  const token = await unsealCursorToken(raw);
  return isUsableCursorSessionToken(token) ? { token, origin } : null;
}

async function decryptCursorSafeStorage(sealed) {
  const blob = Buffer.from(sealed.slice(CURSOR_SAFE_STORAGE_PREFIX.length), 'base64');
  if (blob.length < CURSOR_OSCRYPT_PREFIX.length + 12 + 16) {
    throw new Error('ciphertext too short');
  }
  if (blob.subarray(0, CURSOR_OSCRYPT_PREFIX.length).toString() !== CURSOR_OSCRYPT_PREFIX) {
    throw new Error(`unsupported os_crypt prefix ${blob.subarray(0, 3).toString()}`);
  }
  const key = await loadCursorOsCryptKey();
  const nonce = blob.subarray(3, 15);
  const tag = blob.subarray(blob.length - 16);
  const ciphertext = blob.subarray(15, blob.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

async function loadCursorOsCryptKey() {
  const localStatePath = path.join(appData, 'Cursor', 'Local State');
  const mtimeMs = fs.statSync(localStatePath).mtimeMs;
  if (cursorOsCryptKeyCache?.mtimeMs === mtimeMs) return cursorOsCryptKeyCache.key;
  const encoded = readJson(localStatePath)?.os_crypt?.encrypted_key;
  if (typeof encoded !== 'string' || !encoded) {
    throw new Error('Cursor Local State missing os_crypt.encrypted_key');
  }
  const wrapped = Buffer.from(encoded, 'base64');
  const prefix = wrapped.subarray(0, CURSOR_DPAPI_PREFIX.length).toString();
  if (prefix !== CURSOR_DPAPI_PREFIX) {
    throw new Error(`unexpected os_crypt wrapping ${prefix}`);
  }
  // Single-flight: both Cursor fetches in one refresh race through here, and
  // sharing one promise keeps the DPAPI spawn at exactly one per Local State
  // change instead of one per caller. The cache slot holds the promise until
  // it resolves, then swaps in the raw key.
  const keyPromise = dpapiUnprotectCurrentUser(wrapped.subarray(CURSOR_DPAPI_PREFIX.length))
    .then((key) => {
      if (key.length !== 32) throw new Error(`os_crypt key length ${key.length}`);
      cursorOsCryptKeyCache = { mtimeMs, key };
      return key;
    })
    .catch((error) => {
      if (cursorOsCryptKeyCache?.mtimeMs === mtimeMs
          && typeof cursorOsCryptKeyCache.key?.then === 'function') {
        cursorOsCryptKeyCache = null;
      }
      throw error;
    });
  cursorOsCryptKeyCache = { mtimeMs, key: keyPromise };
  return keyPromise;
}

async function dpapiUnprotectCurrentUser(blob) {
  if (process.platform !== 'win32') {
    throw new Error(`Cursor token DPAPI unwrap is Windows-only (got ${process.platform})`);
  }
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$blob = [Convert]::FromBase64String('${blob.toString('base64')}')`,
    '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($plain)'
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', encoded
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 1024 * 1024
  });
  const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop();
  if (!line) throw new Error('DPAPI unwrap returned empty');
  return Buffer.from(line, 'base64');
}

// Cursor stores its session in several places depending on which client signed in.
// Preference order mirrors what the desktop app and the CLI actually write.
async function findCursorAccessToken() {
  // 1) Desktop app: state.vscdb -> ItemTable -> cursorAuth/accessToken
  const vscdb = path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  if (fs.existsSync(vscdb)) {
    const picked = await pickCursorToken(readVscdbValue(vscdb, 'cursorAuth/accessToken'), 'state.vscdb');
    if (picked) return picked;
  }

  // 2) Cursor CLI / agent: auth.json { accessToken, refreshToken }
  for (const file of [
    path.join(appData, 'Cursor', 'auth.json'),
    path.join(home, '.cursor', 'auth.json'),
    path.join(home, '.config', 'cursor', 'auth.json')
  ]) {
    const data = readJson(file);
    const picked = await pickCursorToken(data?.accessToken || data?.cursor?.access, file);
    if (picked) return picked;
  }

  // 3) Desktop app: plain-text global storage fallbacks
  for (const file of [
    path.join(appData, 'Cursor', 'User', 'globalStorage', 'storage.json'),
    path.join(appData, 'Cursor', 'storage.json'),
    path.join(home, '.cursor', 'storage.json')
  ]) {
    const data = readJson(file);
    const picked = await pickCursorToken(data?.cursorAuth?.accessToken, file);
    if (picked) return picked;
  }

  return null;
}

// Reads one key from a VS Code-style SQLite state database without native deps.
// Node's built-in SQLite (node:sqlite) is used first; the pure-WASM fallback keeps
// this working if the built-in module is unavailable.
function readVscdbValue(file, key) {
  const query = 'SELECT value FROM ItemTable WHERE key = ? LIMIT 1';

  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare(query).get(key);
      if (row?.value != null) return String(row.value);
    } finally {
      db.close();
    }
  } catch (error) {
    if (!/Cannot find module|not supported|ExperimentalWarning/i.test(String(error.message))) {
      // Real read failure (locked/corrupt DB) — fall through to the WASM reader.
      console.warn(`[usage-service] node:sqlite read failed: ${error.message}`);
    }
  }

  try {
    // The WASM build rejects the live file while Cursor holds it open, so read a copy.
    const { Database } = require('node-sqlite3-wasm');
    const tmpDir = path.join(os.tmpdir(), 'token-widget-vscdb');
    fs.mkdirSync(tmpDir, { recursive: true });
    const copy = path.join(tmpDir, `state-${process.pid}.vscdb`);
    fs.copyFileSync(file, copy);
    try {
      const db = new Database(copy, { readOnly: true });
      try {
        const rows = db.all(query, [key]);
        if (rows?.[0]?.value != null) return String(rows[0].value);
      } finally {
        db.close();
      }
    } finally {
      try { fs.unlinkSync(copy); } catch { /* best effort */ }
    }
  } catch (error) {
    console.warn(`[usage-service] sqlite fallback failed: ${error.message}`);
  }

  return null;
}

// The desktop app records the plan tier locally, which matches the official portal.
function readCursorPlanFromVscdb() {
  const vscdb = path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  if (!fs.existsSync(vscdb)) return null;
  const tier = readVscdbValue(vscdb, 'cursorAuth/stripeMembershipType');
  if (!tier) return null;
  return {
    pro: 'Pro',
    pro_plus: 'Pro+',
    ultra: 'Ultra',
    team: 'Team',
    free: 'Free'
  }[String(tier).toLowerCase()] || null;
}

// GetCurrentPeriodUsage returns every amount in cents.
// One billing response carries both Cursor buckets, so it is fetched once and
// normalised here; the two rings below only format it.
async function fetchCursorPeriod() {
  const credential = await findCursorAccessToken();
  if (!credential) {
    return { ok: false, reason: 'need-login', message: '未检测到本机 Cursor 登录信息' };
  }

  const response = await guardedFetch(
    'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credential.token}`,
        'Connect-Protocol-Version': '1',
        'Content-Type': 'application/json'
      },
      body: '{}',
      signal: AbortSignal.timeout(15000)
    },
    { key: 'cursor' }
  );

  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: 'expired', message: 'Cursor 登录已失效，请重新登录客户端' };
  }
  if (!response.ok) {
    return { ok: false, reason: 'http', message: `接口返回 HTTP ${response.status}` };
  }

  const payload = await response.json();
  const planUsage = payload?.planUsage;
  if (!planUsage) {
    return { ok: false, reason: 'parse', message: '响应缺少 planUsage' };
  }

  const limitCents = Number(planUsage.limit ?? 0);
  const usedCents = Number(planUsage.used ?? planUsage.includedSpend ?? planUsage.totalSpend ?? 0);
  const remainingCents = Number(planUsage.remaining ?? 0);
  const serverPercent = Number(planUsage.totalPercentUsed);

  // Ultra plans omit `remaining`, so fall back to deriving usage from the limit.
  let used = 0;
  if (usedCents > 0) used = usedCents;
  else if (limitCents > 0 && remainingCents > 0) used = limitCents - remainingCents;
  else if (limitCents > 0 && Number.isFinite(serverPercent)) used = (limitCents * serverPercent) / 100;

  const usedPercent = Number.isFinite(serverPercent)
    ? serverPercent
    : limitCents > 0
      ? (used / limitCents) * 100
      : 0;

  // The user's own plan override is applied by the ring that formats this, so the
  // local tier name is enough here.
  const planLabel = readCursorPlanFromVscdb() || planLabelForLimit(limitCents / 100);

  return {
    ok: true,
    planLabel,
    usedCents: used,
    limitCents,
    usedPercent,
    // The plan is split into an Auto/Composer bucket and an API bucket.
    autoPercentUsed: Number(planUsage.autoPercentUsed),
    apiPercentUsed: Number(planUsage.apiPercentUsed),
    cycleEnd: toIso(payload?.billingCycleEnd)
  };
}

function loadCursorPeriod(shared) {
  if (!shared.cursorPeriod) shared.cursorPeriod = fetchCursorPeriod();
  return shared.cursorPeriod;
}

async function fetchCursorUsage(config, shared) {
  const period = await loadCursorPeriod(shared);
  if (!period.ok) return period;
  const planLabel = period.planLabel
    || (config?.cursor?.planLabel)
    || planLabelForLimit(period.limitCents / 100);
  return {
    ok: true,
    remaining: clamp(100 - period.usedPercent),
    detail: `${planLabel} · $${(period.usedCents / 100).toFixed(2)} / $${(period.limitCents / 100).toFixed(2)}`,
    meta: {
      planLabel,
      usedUsd: period.usedCents / 100,
      limitUsd: period.limitCents / 100,
      cycleEnd: period.cycleEnd
    }
  };
}

// The API bucket is a separate allowance from the plan percentage, which is why
// it gets its own ring instead of being folded into the first one.
async function fetchCursorApiUsage(shared) {
  const period = await loadCursorPeriod(shared);
  if (!period.ok) return period;
  const used = period.apiPercentUsed;
  if (!Number.isFinite(used)) {
    return { ok: false, reason: 'parse', message: '接口未返回 API 用量' };
  }
  const reset = period.cycleEnd ? new Date(period.cycleEnd) : null;
  const resetText = reset && reset.getTime() > Date.now()
    ? ` · ${reset.getMonth() + 1}/${reset.getDate()} 重置`
    : '';
  return {
    ok: true,
    remaining: clamp(100 - used),
    detail: `API 额度 · 已用 ${used.toFixed(0)}%${resetText}`,
    meta: { apiPercentUsed: used, cycleEnd: period.cycleEnd }
  };
}

function planLabelForLimit(limitUsd) {
  if (limitUsd >= 380) return 'Ultra';
  if (limitUsd >= 65) return 'Pro+';
  if (limitUsd >= 18) return 'Pro';
  return 'Cursor';
}

function localDayBounds(now = new Date()) {
  const timeZone = resolveTimeZone().timeZone;
  const day = dayKey(now.getTime(), timeZone);
  return { ...dayRangeMs(day, timeZone), day, timeZone };
}

function sumCursorTokenRows(payload) {
  const rows = Array.isArray(payload?.aggregations) ? payload.aggregations : [];
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  if (rows.length) {
    for (const row of rows) {
      input += Number(row.inputTokens) || 0;
      output += Number(row.outputTokens) || 0;
      cacheRead += Number(row.cacheReadTokens) || 0;
      cacheWrite += Number(row.cacheWriteTokens) || 0;
    }
  } else {
    input = Number(payload?.totalInputTokens) || 0;
    output = Number(payload?.totalOutputTokens) || 0;
    cacheRead = Number(payload?.totalCacheReadTokens) || 0;
    cacheWrite = Number(payload?.totalCacheWriteTokens) || 0;
  }
  // Cursor 的 input 不含 cacheRead，和 Qoder 的 inclusive 口径对齐时要把四项都加上。
  return { tokens: input + output + cacheRead + cacheWrite, cacheRead, cacheMiss: Math.max(0, input) };
}

async function fetchCursorTodayTokens() {
  const credential = await findCursorAccessToken();
  if (!credential) {
    return { ok: false, reason: 'need-login', tokens: 0, message: '未检测到本机 Cursor 登录信息' };
  }
  const { startMs, endMs } = localDayBounds();
  try {
    const response = await guardedFetch(
      'https://api2.cursor.sh/aiserver.v1.DashboardService/GetAggregatedUsageEvents',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.token}`,
          'Connect-Protocol-Version': '1',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          startDate: String(startMs),
          endDate: String(endMs)
        }),
        signal: AbortSignal.timeout(15000)
      },
      { key: 'cursor-today' }
    );
    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: 'expired', tokens: 0, message: 'Cursor 登录已失效' };
    }
    if (!response.ok) {
      return { ok: false, reason: 'http', tokens: 0, message: `接口返回 HTTP ${response.status}` };
    }
    const usage = sumCursorTokenRows(await response.json());
    const bounds = localDayBounds();
    return { ok: true, ...usage, day: bounds.day };
  } catch (error) {
    return { ok: false, reason: error.reason || 'http', tokens: 0, message: error.message };
  }
}

// 今日格的剩余比例用月预算做分母。配置 qoder.monthlyBudget，缺省 20 亿。
const QODER_DEFAULT_BUDGET = 2000000000;

function fmtTokens(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value === 0) return '0';
  return value >= 1e8 ? `${(value / 1e8).toFixed(1)}亿` : `${(value / 1e4).toFixed(1)}万`;
}

function qoderBudget(config) {
  const explicit = Number(config?.qoder?.monthlyBudget || config?.opencode?.monthlyBudget);
  return explicit > 0 ? explicit : QODER_DEFAULT_BUDGET;
}

// 今日格与热力图、累计总量共用 token-ledger。Cursor 日聚合只补它自己的那一天。
// 月预算只给这一格的剩余比例做分母，不再单独画 Qoder 圆环。
async function fetchTodayCombined(cursorToday, traeToday, config) {
  const cursorOk = Boolean(cursorToday?.ok);
  const budget = qoderBudget(config);
  // Trae bills in credits, not tokens, so its daily consumption rides along
  // as its own line instead of joining the token total.
  const traeCredits = traeToday?.ok && Number.isFinite(traeToday.todayUsed)
    ? traeToday.todayUsed
    : null;
  let ledger = null;
  try {
    ledger = await readTodayUsage({
      cursor: cursorOk ? {
        tokens: Number(cursorToday.tokens) || 0,
        cacheRead: Number(cursorToday.cacheRead) || 0,
        cacheMiss: Number(cursorToday.cacheMiss) || 0,
        day: cursorToday.day
      } : null
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'http',
      message: error.message
    };
  }
  const today = Number(ledger?.tokens) || 0;
  const cursorTokens = cursorOk ? (Number(cursorToday.tokens) || 0) : 0;
  const qoderTokens = Number(ledger?.bySource?.qoder) || 0;
  if (!cursorOk && today === 0 && ledger?.inexact !== true && !ledger) {
    return {
      ok: false,
      reason: cursorToday?.reason || 'no-data',
      message: cursorToday?.message || '暂无今日用量'
    };
  }
  return {
    ok: true,
    remaining: clamp(100 * (1 - today / budget)),
    connected: true,
    resetLabel: '已同步',
    detail: `合计 ${fmtTokens(today)}${ledger?.inexact ? ' · 近似' : ''}\n`
      + `Cursor ${cursorOk ? fmtTokens(cursorTokens) : '—'} · Qoder ${fmtTokens(qoderTokens)}`
      + (traeCredits === null ? '' : `\nTrae ${Math.round(traeCredits)} 积分`),
    meta: {
      today,
      cursor: cursorTokens,
      qoder: qoderTokens,
      budget,
      traeCredits,
      inexact: Boolean(ledger?.inexact),
      timeZone: ledger?.timeZone || null
    }
  };
}

// -------------------------------------------------------------- DeepSeek ----

async function fetchDeepSeekBalance(config) {
  const apiKey = config?.deepseek?.apiKey
    || process.env.DEEPSEEK_API_KEY
    || readJson(configPath)?.deepseek_api_key;

  if (!apiKey) {
    return { ok: false, reason: 'need-key', message: '未配置 DeepSeek API Key' };
  }

  try {
    const response = await guardedFetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    }, { key: 'deepseek' });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: 'expired', message: 'API Key 无效或已失效' };
    }
    if (!response.ok) {
      return { ok: false, reason: 'http', message: `接口返回 HTTP ${response.status}` };
    }
    const payload = await response.json();
    const info = payload?.balance_infos?.[0];
    if (!info) {
      return { ok: false, reason: 'parse', message: '响应缺少 balance_infos' };
    }

    const balance = Number(info.total_balance);
    const toppedUp = Number(info.topped_up_balance);
    const currency = info.currency || 'CNY';
    if (!Number.isFinite(balance)) {
      return { ok: false, reason: 'parse', message: '余额字段解析失败' };
    }

    // A raw balance is not a ratio. Resolve the reference total in priority order:
    // explicit budget -> recorded top-up -> highest observed balance.
    const explicit = Number(config?.deepseek?.budget ?? 0);
    let budget = explicit > 0 ? explicit : 0;
    let basis = explicit > 0 ? 'budget' : null;

    if (!budget && Number.isFinite(toppedUp) && toppedUp > 0) {
      budget = toppedUp;
      basis = 'topped-up';
    }
    if (!budget) {
      const baseline = readBalanceBaseline();
      if (baseline > 0) {
        budget = baseline;
        basis = 'peak';
      }
    }
    // Usage can only be measured against a total that is at least the current balance.
    if (budget > 0 && budget < balance) budget = balance;

    const remaining = budget > 0 ? clamp((balance / budget) * 100) : null;
    const basisNote = basis === 'peak' ? '（按历史峰值）' : basis === 'topped-up' ? '（累计充值）' : '';
    return {
      ok: true,
      remaining,
      detail: remaining === null
        ? `${currency} ${balance.toFixed(2)} 余额`
        : `${currency} ${balance.toFixed(2)} / ${budget.toFixed(2)}${basisNote}`,
      meta: { balance, toppedUp, currency, budget, basis, available: payload?.is_available }
    };
  } catch (error) {
    // Covers both a request that never came back and a body that is not JSON.
    return { ok: false, reason: error.reason || 'http', message: error.message };
  }
}

// Tracks the highest balance ever observed, used only when no better reference
// total (explicit budget or cumulative top-up) is available.
function readBalanceBaseline() {
  const data = readJson(balanceBaselinePath);
  const value = Number(data?.deepseek?.peakBalance ?? 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function recordBalance(balance) {
  const current = readBalanceBaseline();
  if (balance <= current) return;
  try {
    fs.mkdirSync(path.dirname(balanceBaselinePath), { recursive: true });
    fs.writeFileSync(
      balanceBaselinePath,
      JSON.stringify({ deepseek: { peakBalance: balance, updatedAt: new Date().toISOString() } }, null, 2),
      'utf8'
    );
  } catch { /* best effort */ }
}

// ------------------------------------------------------------------ 汇总 ----

function toIso(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

// Last successful reading per provider. A transient network failure or a
// circuit-breaker cooldown must not blank every ring at once: the widget keeps
// showing the last known numbers with a "缓存" badge until a fresh read lands.
const lastGood = new Map();

async function refreshAll({ force = false } = {}) {
  const config = loadConfig();
  // Re-apply the network guard on every pass so editing usage-config.json
  // takes effect without restarting the widget.
  configureNetwork(config);
  // Shared per pass: both Cursor rings read the same billing response, so the
  // request is made once.
  const shared = {};

  // 今日格并行拉 Cursor 日聚合与 Trae 今日积分（与积分环共享同一次请求）。
  const cursorTodayPromise = fetchCursorTodayTokens();
  const traeTodayPromise = fetchTraeTodayCredits();

  const results = await Promise.all(providers.map(async (provider) => {
    let result;
    try {
      if (provider.id === 'cursor') result = await fetchCursorUsage(config, shared);
      else if (provider.id === 'cursor-api') result = await fetchCursorApiUsage(shared);
      else if (provider.id === 'trae-credits') result = await fetchTraeCredits({ total: provider.creditTotal, force });
      else if (provider.id === 'kiro') result = await fetchKiroUsage();
      else if (provider.id === 'qoder-today') {
        result = await fetchTodayCombined(await cursorTodayPromise, await traeTodayPromise, config);
      }
      else {
        result = await fetchDeepSeekBalance(config);
        if (result.ok && Number.isFinite(result.meta?.balance)) recordBalance(result.meta.balance);
      }
    } catch (error) {
      result = { ok: false, reason: error.reason || 'http', message: error.message };
    }

    if (result.ok) {
      const good = {
        ...provider,
        remaining: result.remaining,
        detail: result.detail,
        meta: result.meta || null,
        // Providers may declare connected explicitly;
        // ratio providers derive it from having a ratio.
        connected: result.connected !== undefined ? result.connected : result.remaining !== null,
        error: null,
        resetLabel: result.resetLabel || (result.remaining === null ? '仅余额' : '已同步')
      };
      lastGood.set(provider.id, good);
      return good;
    }

    const labelMap = {
      'need-login': '未登录',
      'need-key': '待配 Key',
      expired: '登录失效',
      'no-data': '无记录',
      http: '读取失败',
      parse: '解析失败',
      paused: '已暂停',
      cooldown: '冷却中',
      busy: '排队中',
      timeout: '超时',
      pending: '读取中'
    };
    // 主动暂停 / 未登录 / 缺 Key / 登录失效是真实状态，不能用旧数值掩盖；
    // 其余（超时、冷却、排队、读取失败）一律沿用上一次成功读数。
    const fallbackAllowed = !['paused', 'need-login', 'need-key', 'expired', 'no-data']
      .includes(result.reason);
    const good = fallbackAllowed ? lastGood.get(provider.id) : null;
    if (good) {
      return { ...good, resetLabel: '缓存', error: null };
    }
    return {
      ...provider,
      remaining: null,
      detail: result.message,
      meta: null,
      connected: false,
      error: result.message,
      resetLabel: labelMap[result.reason] || '未连接'
    };
  }));

  return { updatedAt: new Date().toISOString(), providers: results };
}

module.exports = { refreshAll, providers, configPath, localConfigPath };
