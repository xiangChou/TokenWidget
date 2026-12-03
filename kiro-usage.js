'use strict';

// Kiro 用量。没有公开的账单 API，桌面端和 kiro-cli 都是拿本机已经登录的
// 令牌去调 CodeWhisperer 的 Get-Usage-Limits（management.<region>.kiro.dev）。
// 这里只读本机凭据：访问令牌还有效就直接查；快过期才刷新，并写回原来的
// 登录文件，避免把 kiro-cli 的刷新令牌轮换掉之后却不落盘。

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { guardedRun, netError } = require('./net-guard');
const { resolveTimeZone } = require('./token-time');

const USER_AGENT = 'KiroCLI/3.7.1 os/win32 app/AmazonQ-For-CLI';
// 圆环满格对应的积分总量，和 Trae 的 creditTotal 一样是固定分母。
// 已用从接口的套餐、赠送、试用里加总，环按剩余 / 4500 填充。
const KIRO_CREDIT_TOTAL = 4500;
const EARLY_MS = 2 * 60 * 1000;
// Builder ID 账号没有自己的 profile，Kiro 自己用的就是这个服务 profile。
const BUILDER_ID_PROFILE = 'arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX';
const AUTH_KEYS = [
  ['kirocli:social:token', 'social'],
  ['kirocli:odic:token', 'idc'],
  ['kirocli:external-idp:token', 'external-idp']
];

// 进程内记住刚刷新出来的令牌。落盘失败时也不能再用旧的 refresh token，
// 否则下一次刷新会把 CLI 登出。
let held = null;

function cliDbPaths() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    path.join(local, 'Kiro-Cli', 'data.sqlite3'),
    path.join(roaming, 'kiro-cli', 'data.sqlite3'),
    path.join(home, '.local', 'share', 'kiro-cli', 'data.sqlite3'),
    path.join(home, 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3')
  ];
}

function ideTokenPath() {
  return path.join(os.homedir(), '.aws', 'sso', 'cache', 'kiro-auth-token.json');
}

function isRegion(value) {
  return typeof value === 'string'
    && value.length <= 32
    && /^[a-z]{2}(?:-[a-z0-9]+)+-\d{1,2}$/.test(value);
}

function kiroRegion(profile, fallback) {
  const fromArn = String(profile || '').split(':')[3] || '';
  if (isRegion(fromArn)) return fromArn;
  if (isRegion(fallback)) return fallback;
  return 'us-east-1';
}

function isProfileArn(value) {
  return typeof value === 'string'
    && value.startsWith('arn:aws:codewhisperer:')
    && isRegion(value.split(':')[3] || '')
    && value.length < 256;
}

function numberOf(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function readJson(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw);
  } catch (error) {
    console.warn(`[kiro-usage] cannot read ${file}: ${error.message}`);
    return null;
  }
}

function credentialFromRaw(raw, store, method) {
  if (!raw || typeof raw !== 'object') return null;
  const access = raw.access_token || raw.accessToken || '';
  if (!access) return null;
  const profile = raw.profile_arn || raw.profileArn || '';
  return {
    access,
    refresh: raw.refresh_token || raw.refreshToken || '',
    expires: Date.parse(raw.expires_at || raw.expiresAt || '') || 0,
    profile: isProfileArn(profile) ? profile : '',
    region: kiroRegion(profile, raw.region),
    provider: raw.provider || raw.authMethod || raw.auth_method || '',
    method,
    clientId: raw.client_id || raw.clientId || '',
    clientSecret: raw.client_secret || raw.clientSecret || '',
    tokenUrl: raw.token_endpoint || raw.tokenEndpoint || '',
    startUrl: raw.start_url || raw.startUrl || '',
    store
  };
}

function prefer(left, right) {
  if (!left?.access) return right || null;
  if (!right?.access) return left;
  return left.expires >= right.expires ? left : right;
}

function readCliDatabase(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(
      `SELECT key, value FROM auth_kv WHERE key IN (${AUTH_KEYS.map(() => '?').join(',')})`
    ).all(...AUTH_KEYS.map(([key]) => key));
    const found = [];
    for (const row of rows) {
      const spec = AUTH_KEYS.find(([key]) => key === row.key);
      let raw;
      try { raw = JSON.parse(row.value); } catch { continue; }
      const cred = credentialFromRaw(raw, { kind: 'sqlite', file, key: row.key }, spec[1]);
      if (cred) found.push(cred);
    }
    return found;
  } finally {
    db.close();
  }
}

function readCliCredentials(file) {
  if (!file || !fs.existsSync(file)) return [];
  try {
    return readCliDatabase(file);
  } catch (error) {
    console.warn(`[kiro-usage] direct read failed: ${error.message}`);
  }
  const copy = path.join(os.tmpdir(), `token-widget-kiro-${process.pid}.sqlite3`);
  try {
    fs.copyFileSync(file, copy);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.copyFileSync(file + suffix, copy + suffix); } catch { /* 没有 WAL 就跳过 */ }
    }
    return readCliDatabase(copy).map((cred) => ({
      ...cred,
      store: { kind: 'sqlite', file, key: cred.store.key }
    }));
  } catch (error) {
    console.warn(`[kiro-usage] cannot read ${file}: ${error.message}`);
    return [];
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(copy + suffix, { force: true }); } catch { /* 临时副本 */ }
    }
  }
}

function ideMethod(raw) {
  const method = String(raw.authMethod || raw.auth_method || '').toLowerCase();
  if (method.includes('external')) return 'external-idp';
  if (method === 'social' || (!raw.clientId && !raw.clientIdHash && !raw.clientSecret)) return 'social';
  return 'idc';
}

function attachIdeClient(raw, file) {
  if (raw.clientId || raw.clientSecret || !raw.clientIdHash) return raw;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(raw.clientIdHash)) return raw;
  const reg = readJson(path.join(path.dirname(file), `${raw.clientIdHash}.json`));
  if (!reg) return raw;
  return {
    ...raw,
    clientId: reg.clientId || reg.client_id || '',
    clientSecret: reg.clientSecret || reg.client_secret || ''
  };
}

function readIdeCredential() {
  const file = ideTokenPath();
  const raw = readJson(file);
  if (!raw) return null;
  return credentialFromRaw(attachIdeClient(raw, file), { kind: 'file', file }, ideMethod(raw));
}

function readFromDisk() {
  const found = [];
  for (const file of cliDbPaths()) found.push(...readCliCredentials(file));
  const ide = readIdeCredential();
  if (ide) found.push(ide);
  found.sort((a, b) => b.expires - a.expires);
  return found[0] || null;
}

function applyTokens(raw, cred) {
  const next = { ...raw };
  const camel = 'accessToken' in raw || 'refreshToken' in raw || 'expiresAt' in raw;
  const expiresAt = new Date(cred.expires).toISOString();
  if (camel) {
    next.accessToken = cred.access;
    next.refreshToken = cred.refresh;
    next.expiresAt = expiresAt;
    if (cred.profile) next.profileArn = cred.profile;
  } else {
    next.access_token = cred.access;
    next.refresh_token = cred.refresh;
    next.expires_at = expiresAt;
    if (cred.profile) next.profile_arn = cred.profile;
  }
  return next;
}

function saveSqlite(cred) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(cred.store.file);
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    const row = db.prepare('SELECT value FROM auth_kv WHERE key = ?').get(cred.store.key);
    if (!row?.value) return;
    const raw = JSON.parse(row.value);
    const disk = credentialFromRaw(raw, cred.store, cred.method);
    if (disk && disk.access !== cred.access && disk.expires > cred.expires) {
      held = disk;
      return;
    }
    db.prepare('UPDATE auth_kv SET value = ? WHERE key = ?')
      .run(JSON.stringify(applyTokens(raw, cred)), cred.store.key);
  } finally {
    db.close();
  }
}

function replaceFile(file, contents) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

function saveFile(cred) {
  const raw = readJson(cred.store.file);
  if (!raw) return;
  const disk = credentialFromRaw(raw, cred.store, cred.method);
  if (disk && disk.access !== cred.access && disk.expires > cred.expires) {
    held = disk;
    return;
  }
  replaceFile(cred.store.file, JSON.stringify(applyTokens(raw, cred), null, 2));
}

function saveCredential(cred) {
  if (cred?.store?.kind === 'sqlite') saveSqlite(cred);
  else if (cred?.store?.kind === 'file') saveFile(cred);
}

function authHeaders(cred, json = false) {
  const headers = {
    Authorization: `Bearer ${cred.access}`,
    Accept: 'application/json',
    'User-Agent': USER_AGENT
  };
  if (json) headers['Content-Type'] = 'application/json';
  if (cred.method === 'external-idp') headers.tokentype = 'EXTERNAL_IDP';
  return headers;
}

function expiredResult() {
  return { ok: false, reason: 'expired', message: 'Kiro 登录已失效，请重新打开 Kiro 登录' };
}

async function readBody(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : {}; } catch { return null; }
}

async function refreshCredential(cred, signal) {
  let url;
  let init;
  if (cred.method === 'idc') {
    if (!cred.clientId || !cred.clientSecret) {
      const error = new Error('Kiro 登录已失效，请重新打开 Kiro 登录');
      error.reason = 'expired';
      throw error;
    }
    url = `https://oidc.${cred.region}.amazonaws.com/token`;
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({
        clientId: cred.clientId,
        clientSecret: cred.clientSecret,
        refreshToken: cred.refresh,
        grantType: 'refresh_token'
      })
    };
  } else if (cred.method === 'external-idp') {
    let tokenUrl;
    try { tokenUrl = new URL(cred.tokenUrl); } catch { tokenUrl = null; }
    if (!tokenUrl || tokenUrl.protocol !== 'https:') {
      const error = new Error('Kiro 登录已失效，请重新打开 Kiro 登录');
      error.reason = 'expired';
      throw error;
    }
    url = tokenUrl.toString();
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: cred.clientId || '',
      refresh_token: cred.refresh
    });
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': USER_AGENT },
      body: form.toString()
    };
  } else {
    url = `https://prod.${cred.region}.auth.desktop.kiro.dev/refreshToken`;
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ refreshToken: cred.refresh })
    };
  }
  const response = await fetch(url, { ...init, signal });
  const body = await readBody(response);
  if (response.status === 400 || response.status === 401 || response.status === 403 || !body) {
    const error = new Error('Kiro 登录已失效，请重新打开 Kiro 登录');
    error.reason = 'expired';
    throw error;
  }
  if (!response.ok) {
    throw netError(`Kiro 登录刷新失败 HTTP ${response.status}`, 'http');
  }
  const access = body.accessToken || body.access_token || '';
  if (!access) {
    const error = new Error('Kiro 登录已失效，请重新打开 Kiro 登录');
    error.reason = 'expired';
    throw error;
  }
  const expiresIn = Number(body.expiresIn || body.expires_in);
  const profile = body.profileArn || body.profile_arn || cred.profile;
  return {
    ...cred,
    access,
    refresh: body.refreshToken || body.refresh_token || cred.refresh,
    expires: Date.now() + (expiresIn > 0 ? expiresIn : 3600) * 1000,
    profile: isProfileArn(profile) ? profile : cred.profile,
    region: kiroRegion(profile, cred.region)
  };
}

async function refreshInto(cred, signal) {
  const latest = prefer(held, readFromDisk()) || cred;
  if (latest.expires - Date.now() > EARLY_MS) return { ok: true, cred: latest };
  if (!latest.refresh) return expiredResult();
  let next;
  try {
    next = await refreshCredential(latest, signal);
  } catch (error) {
    if (error.reason === 'expired') return expiredResult();
    throw error;
  }
  held = next;
  try {
    saveCredential(next);
  } catch (error) {
    console.warn(`[kiro-usage] refreshed token kept in memory: ${error.message}`);
  }
  return { ok: true, cred: held };
}

function isBuilder(cred) {
  const provider = String(cred.provider || '').toLowerCase();
  if (provider.includes('builder')) return true;
  return cred.startUrl === 'https://view.awsapps.com/start';
}

async function resolveProfile(cred, signal) {
  if (cred.profile) return cred.profile;
  if (isBuilder(cred)) return BUILDER_ID_PROFILE;
  const response = await fetch(`https://management.${cred.region}.kiro.dev/List-Available-Profiles`, {
    method: 'POST',
    headers: authHeaders(cred, true),
    body: '{}',
    signal
  });
  if (!response.ok) return '';
  const body = await readBody(response);
  const arn = (body?.profiles || []).find((item) => isProfileArn(item?.arn))?.arn;
  return arn || '';
}

function usageUrl(cred, host) {
  const params = new URLSearchParams({
    origin: 'KIRO_CLI',
    profileArn: cred.profile,
    resourceType: 'CREDIT',
    isEmailRequired: 'false'
  });
  return `https://${host}/Get-Usage-Limits?${params}`;
}

function fallbackUrl(cred) {
  const params = new URLSearchParams({
    origin: 'KIRO_CLI',
    profileArn: cred.profile,
    resourceType: 'CREDIT',
    isEmailRequired: 'false'
  });
  return `https://codewhisperer.${cred.region}.amazonaws.com/getUsageLimits?${params}`;
}

function planTitle(title) {
  const text = String(title || '').trim();
  if (!text) return 'Kiro';
  return text.toLowerCase().split(/\s+/).filter(Boolean).map((word) => (
    word === 'kiro' ? 'Kiro' : word.charAt(0).toUpperCase() + word.slice(1)
  )).join(' ');
}

function sumBonuses(bonuses, now) {
  let used = 0;
  let limit = 0;
  for (const bonus of Array.isArray(bonuses) ? bonuses : []) {
    if (String(bonus?.status || '').toUpperCase() !== 'ACTIVE') continue;
    const expires = Number(bonus?.expiresAt);
    if (Number.isFinite(expires) && expires > 0 && expires * 1000 <= now) continue;
    const bonusLimit = numberOf(bonus.usageLimitWithPrecision ?? bonus.usageLimit);
    if (!(bonusLimit > 0)) continue;
    limit += bonusLimit;
    used += numberOf(bonus.currentUsageWithPrecision ?? bonus.currentUsage);
  }
  return { used, limit };
}

function activeTrial(trial) {
  if (!trial || String(trial.freeTrialStatus || '').toUpperCase() !== 'ACTIVE') {
    return { used: 0, limit: 0 };
  }
  const limit = numberOf(trial.usageLimitWithPrecision ?? trial.usageLimit);
  if (!(limit > 0)) return { used: 0, limit: 0 };
  return {
    used: numberOf(trial.currentUsageWithPrecision ?? trial.currentUsage),
    limit
  };
}

function parseKiroUsage(payload, now = Date.now(), total = KIRO_CREDIT_TOTAL) {
  const list = Array.isArray(payload?.usageBreakdownList) ? payload.usageBreakdownList : [];
  const item = list.find((row) => String(row?.resourceType || '').toUpperCase() === 'CREDIT')
    || list.find((row) => numberOf(row?.usageLimitWithPrecision ?? row?.usageLimit) > 0
      || numberOf(row?.currentUsageWithPrecision ?? row?.currentUsage) > 0);
  if (!item) return null;
  const limit = total > 0 ? total : KIRO_CREDIT_TOTAL;
  const planUsed = numberOf(item.currentUsageWithPrecision ?? item.currentUsage);
  const bonus = sumBonuses(item.bonuses, now);
  const trial = activeTrial(item.freeTrialInfo);
  const used = planUsed + bonus.used + trial.used;
  const remaining = Math.max(0, limit - used);
  return {
    plan: planTitle(payload?.subscriptionInfo?.subscriptionTitle),
    used,
    limit,
    remaining,
    percent: Math.max(0, Math.min(100, (remaining / limit) * 100)),
    resetSec: numberOf(item.nextDateReset ?? payload?.nextDateReset),
    overage: String(payload?.overageConfiguration?.overageStatus || '').toUpperCase()
  };
}

function formatAmount(value) {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 100) / 100;
  if (Math.abs(rounded - Math.round(rounded)) < 0.001) {
    return Math.round(rounded).toLocaleString('zh-CN');
  }
  return rounded.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

function formatKiroReset(seconds, timeZone = 'Asia/Shanghai') {
  const sec = Number(seconds);
  if (!(sec > 0)) return '已同步';
  let parts;
  try {
    parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      month: 'numeric',
      day: 'numeric'
    }).formatToParts(new Date(sec * 1000));
  } catch {
    return '已同步';
  }
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  if (!month || !day) return '已同步';
  return `${month}月${day}日 重置`;
}

function formatKiroDetail(parsed, resetLabel) {
  const lines = [
    parsed.plan || 'Kiro',
    `已用 ${formatAmount(parsed.used)} / ${formatAmount(parsed.limit)}`
  ];
  if (parsed.overage === 'ENABLED') lines.push('超额计费已开启');
  if (resetLabel) lines.push(resetLabel);
  return lines.join('\n');
}

function toKiroResult(payload) {
  const parsed = parseKiroUsage(payload);
  if (!parsed) return { ok: false, reason: 'no-data', message: 'Kiro 未返回积分额度' };
  const resetLabel = formatKiroReset(parsed.resetSec, resolveTimeZone().timeZone);
  return {
    ok: true,
    remaining: parsed.percent,
    detail: formatKiroDetail(parsed, resetLabel),
    meta: {
      credits: {
        remaining: parsed.remaining,
        total: parsed.limit,
        used: parsed.used,
        unlimited: false
      },
      plan: parsed.plan
    },
    resetLabel
  };
}

async function fetchUsagePayload(cred, signal) {
  const primary = await fetch(usageUrl(cred, `management.${cred.region}.kiro.dev`), {
    headers: authHeaders(cred),
    signal
  });
  if (primary.status !== 404) return primary;
  try { await primary.body?.cancel(); } catch { /* 改走备用地址 */ }
  return fetch(fallbackUrl(cred), { headers: authHeaders(cred), signal });
}

async function requestUsage(cred, signal, allowRefresh = true) {
  let current = cred;
  if (!current.profile) {
    const profile = await resolveProfile(current, signal);
    if (!profile) return { ok: false, reason: 'no-data', message: 'Kiro 登录里没有可用的 profile' };
    current = { ...current, profile };
    held = current;
  }
  const response = await fetchUsagePayload(current, signal);
  if (response.status === 401 && allowRefresh && current.refresh) {
    try { await response.body?.cancel(); } catch { /* 刷新后重试 */ }
    const refreshed = await refreshInto(current, signal);
    if (!refreshed.ok) return refreshed;
    return requestUsage(refreshed.cred, signal, false);
  }
  if (response.status === 401 || response.status >= 500 || response.status === 429 || !response.ok) {
    try { await response.body?.cancel(); } catch { /* 状态码已经够用 */ }
  }
  if (response.status === 401) return expiredResult();
  if (response.status >= 500 || response.status === 429) {
    throw netError(`Kiro 用量接口返回 HTTP ${response.status}`, 'http');
  }
  if (!response.ok) {
    return { ok: false, reason: 'http', message: `Kiro 用量接口返回 HTTP ${response.status}` };
  }
  const body = await readBody(response);
  if (!body) return { ok: false, reason: 'parse', message: 'Kiro 用量响应解析失败' };
  return toKiroResult(body);
}

async function fetchKiroUsage() {
  const existing = prefer(held, readFromDisk());
  if (!existing?.access) {
    return { ok: false, reason: 'need-login', message: '未检测到本机 Kiro 登录信息' };
  }
  try {
    return await guardedRun('kiro', async (signal) => {
      const ready = existing.expires - Date.now() > EARLY_MS
        ? { ok: true, cred: prefer(held, readFromDisk()) || existing }
        : await refreshInto(existing, signal);
      if (!ready.ok) return ready;
      return requestUsage(ready.cred, signal);
    });
  } catch (error) {
    return {
      ok: false,
      reason: error.reason || 'http',
      message: error.message || 'Kiro 用量读取失败'
    };
  }
}

module.exports = {
  fetchKiroUsage,
  parseKiroUsage,
  formatKiroDetail,
  formatKiroReset,
  kiroRegion,
  readCliCredentials,
  KIRO_CREDIT_TOTAL
};
