const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDecipheriv, createHash } = require('node:crypto');
const { dayKey, resolveTimeZone } = require('./token-time');
const { guardedFetch } = require('./net-guard');

// Remaining credits for the Trae credit ring, read from the IDE's own
// JWT + device id via the official entitlement endpoint.

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
const clampPercent = (value) => Math.max(0, Math.min(100, value));

const CACHE_MS = 2 * 60 * 1000;
// A failed read is only held briefly. The real retry policy (exponential
// backoff / circuit breaker) lives in net-guard, so a failure here must never
// pin a stale error for ten minutes while the network has already recovered.
const FAIL_CACHE_MS = 20 * 1000;
const cache = new Map();

// Single-flight + TTL. Force (manual click) bypasses the TTL but still joins an
// in-flight read, and never bypasses net-guard's cooldown / min interval.
// Loaders are required to resolve to a value instead of rejecting: a thrown
// loader used to leave no cache entry at all.
async function withCache(key, force, loader, ttl = CACHE_MS) {
  let entry = cache.get(key);
  if (!entry) {
    entry = { at: 0, value: null, pending: null };
    cache.set(key, entry);
  }
  if (entry.pending) return entry.pending;
  const isFailure = Boolean(entry.value && entry.value.ok === false);
  const freshFor = isFailure ? FAIL_CACHE_MS : ttl;
  if (!force && entry.value && Date.now() - entry.at < freshFor) return entry.value;
  entry.pending = (async () => {
    try {
      const value = await loader();
      entry.value = value;
      entry.at = Date.now();
      return value;
    } finally {
      entry.pending = null;
    }
  })();
  return entry.pending;
}

// ------------------------------------------------------------------- Trae ----

const TRAE_API = 'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage';

function readTraeStorage() {
  const files = [
    path.join(appData, 'Trae CN', 'User', 'globalStorage', 'storage.json'),
    path.join(appData, 'TRAE SOLO CN', 'User', 'globalStorage', 'storage.json'),
    path.join(appData, 'Trae', 'User', 'globalStorage', 'storage.json')
  ];
  for (const file of files) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // Try the next profile.
    }
  }
  return null;
}

// Trae's desktop client keeps its sign-in in storage.json, either as plain
// JSON or obfuscated with the client's fixed AES-128-CBC codec. Decoding it
// gives the client's own, device-bound access token — the one the IDE sends
// for its usage page. Read-only: nothing is written, printed or cached.
const TRAE_CODEC = {
  '746305100000': [
    82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
    31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125
  ],
  '123920200203': [
    191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
    246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170
  ]
};

function traeSalt(header) {
  const packed = TRAE_CODEC[header];
  if (!packed) return null;
  // The codec stores two 64-byte tables back to back; the salt is their XOR.
  return Buffer.from(packed.slice(0, 64).map((value, index) => value ^ packed[index + 64]));
}

function decodeTraeAuth(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (text.startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  try {
    const buffer = Buffer.from(text, 'base64');
    const salt = traeSalt(buffer.subarray(0, 6).toString('hex'));
    if (!salt || buffer.length <= 102) return null;
    const key = createHash('sha512')
      .update(Buffer.concat([
        createHash('sha512').update(buffer.subarray(6, 38)).digest(),
        salt
      ]))
      .digest();
    const decipher = createDecipheriv('aes-128-cbc', key.subarray(0, 16), key.subarray(16, 32));
    const out = Buffer.concat([decipher.update(buffer.subarray(38)), decipher.final()]);
    if (out.length < 64) return null;
    const body = out.subarray(64);
    if (!createHash('sha512').update(body).digest().equals(out.subarray(0, 64))) return null;
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

async function loadTraeCredits() {
  const storage = readTraeStorage();
  const client = decodeTraeAuth(storage?.['iCubeAuthInfo://icube.cloudide']);
  const token = typeof client?.token === 'string' ? client.token : '';
  if (!token) {
    return { ok: false, reason: 'need-login', message: '未找到 Trae 登录态，请先登录 Trae CN 客户端' };
  }

  // The IDE sends exactly these headers for this endpoint; extra device or
  // uid headers make the gateway reject the request.
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Cloud-IDE-JWT ${token}`
  };

  let response;
  try {
    response = await guardedFetch(TRAE_API, {
      method: 'POST',
      headers,
      body: JSON.stringify({ require_usage: true, req_source: 0 }),
      signal: AbortSignal.timeout(20_000)
    }, { key: 'trae' });
  } catch (error) {
    return {
      ok: false,
      reason: error.reason || 'http',
      message: `Trae 接口连接失败：${error.message}`
    };
  }
  if (!response.ok) {
    let code = '';
    let message = '';
    try {
      const body = await response.text();
      const parsed = JSON.parse(body);
      code = parsed?.code ?? parsed?.error?.code ?? '';
      message = parsed?.message ?? parsed?.error?.message ?? '';
    } catch {
      // Keep the status-only message.
    }
    const suffix = [code, message].filter(Boolean).join(' ').slice(0, 120);
    return {
      ok: false,
      reason: response.status === 401 || response.status === 403 ? 'expired' : 'http',
      message: `Trae 接口返回 ${response.status}${suffix ? `：${suffix}` : ''}`
    };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, reason: 'parse', message: 'Trae 额度返回无法解析' };
  }

  const packs = data?.user_entitlement_pack_list ?? data?.data?.user_entitlement_pack_list ?? [];
  let limit = 0;
  let used = 0;
  let unlimited = false;
  for (const pack of packs) {
    const base = pack?.entitlement_base_info ?? {};
    const packLimit = Number(base?.quota?.credits_limit);
    if (!Number.isFinite(packLimit)) continue;
    const packUsed = Number(pack?.usage?.credits_amount) || 0;
    if (packLimit === -1) unlimited = true;
    else if (packLimit >= 0) limit += packLimit;
    if (packUsed > 0) used += packUsed;
  }
  if (!packs.length || (!limit && !unlimited)) {
    return { ok: false, reason: 'no-data', message: 'Trae 未返回积分额度' };
  }
  const remaining = unlimited ? null : Math.max(0, limit - used);
  // consumed_amount is the account's lifetime credit consumption (monotonic);
  // it is what the daily delta below is measured on.
  const consumed = Number(data?.usage_summary?.consumed_amount) || used;
  const todayUsed = recordTraeDaily(consumed);
  return {
    ok: true,
    value: { limit, used, remaining, unlimited, packs: packs.length, todayUsed }
  };
}

// -------------------------------------------------------------- trae daily ---
// Trae 的官方接口没有按天的用量明细：积分计费模型下客户端只能拿到单调递增的
// 累计消耗（consumed_amount）。今日用量用差值法——每天首次成功读取记为基
// 线，之后每次刷新算 consumed − baseline。快照落盘到 .cache，应用重启也能
// 接上同一天的基线；日期边界用 token-time 的时区口径，与今日格一致。
const TRAE_DAILY_PATH = path.join(__dirname, '.cache', 'trae-daily.json');
let traeDailyMemory = null;

function recordTraeDaily(consumed) {
  const zone = resolveTimeZone();
  const day = dayKey(Date.now(), zone.timeZone);
  let snap = traeDailyMemory;
  if (!snap || snap.day !== day) {
    // A new local day: try the file for a persisted baseline of this same day
    // (app restarted mid-day), otherwise this read IS today's baseline.
    try {
      const stored = JSON.parse(fs.readFileSync(TRAE_DAILY_PATH, 'utf8'));
      if (stored && stored.day === day) snap = stored;
    } catch { /* absent or unreadable: fall through to a fresh baseline */ }
    if (!snap || snap.day !== day) snap = { day, baseline: consumed };
  }
  snap.day = day;
  snap.consumed = consumed;
  traeDailyMemory = snap;
  try {
    fs.mkdirSync(path.dirname(TRAE_DAILY_PATH), { recursive: true });
    fs.writeFileSync(TRAE_DAILY_PATH, JSON.stringify(snap));
  } catch { /* best effort: memory keeps the session's baseline */ }
  return Math.max(0, Math.round((consumed - snap.baseline) * 100) / 100);
}

// --------------------------------------------------------------- providers ---

async function fetchTraeCredits({ total = 5000, force = false } = {}) {
  const loaded = await withCache('trae', force, loadTraeCredits);
  if (!loaded.ok) return loaded;
  const value = loaded.value;
  const remaining = value.unlimited ? 100 : clampPercent(((value.remaining || 0) / total) * 100);
  return {
    ok: true,
    remaining,
    detail: value.unlimited
      ? '不限量积分'
      : `已用 ${formatCredits(value.used)} · ${value.packs} 个额度包`,
    meta: {
      credits: {
        remaining: value.remaining,
        total: value.limit,
        used: value.used,
        unlimited: value.unlimited
      }
    },
    resetLabel: '已同步'
  };
}

function formatCredits(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return String(Math.round(number));
}

// The today cell wants Trae's daily credit consumption without firing an
// extra request: this rides the same in-flight/cached read as the ring (the
// shared withCache key), so a refresh costs one Trae call in total.
async function fetchTraeTodayCredits() {
  const loaded = await withCache('trae', false, loadTraeCredits);
  if (!loaded.ok) return loaded;
  const todayUsed = Number(loaded.value.todayUsed) || 0;
  return { ok: true, todayUsed };
}

module.exports = { fetchTraeCredits, fetchTraeTodayCredits, withCache };
