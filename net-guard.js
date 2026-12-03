'use strict';

// 第三方联网护栏。所有出站查询（Cursor / DeepSeek / Trae / Qoder SDK）都必须
// 从这里走。一次刷新会同时问好几个服务商，其中 Qoder 还要拉起一个重量级的
// SDK 守护进程；没有闸门时，网络抖动会让这些请求反复超时、重试、排队，把
// 连接池和整机内存一起吃光。
//
// 五道闸门：
//  1) 总开关 / 按服务商开关：可一键完全停掉外联。
//  2) 全局并发槽：同时最多 N 个出站操作，排队也有上限。
//  3) 硬超时：任何请求或子进程都有明确上限，不会永久挂住。
//  4) 失败熔断：连续失败指数退避，冷却期内连请求都不发。
//  5) 最小间隔：手动连点也不会重复拉起重型 SDK 子进程。

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULTS = {
  enabled: true,
  maxConcurrent: 3,
  timeoutMs: 10_000,
  // Only a debounce for rapid double-clicks. It must stay far below the
  // renderer's 60 s watch cadence: a larger value rejects perfectly normal
  // refreshes and every ring renders empty with a "cooldown" label.
  minIntervalMs: 2_000,
  failureCooldownMs: 60_000,
  maxCooldownMs: 30 * 60_000,
  queueTimeoutMs: 12_000,
  blockedProviders: []
};

const settings = { ...DEFAULTS };
const state = new Map();
let active = 0;
const waiters = [];

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min
    ? Math.min(number, max)
    : fallback;
}

// 由 usage-service 每轮刷新时传入合并后的配置；模块自身也会在加载时读一次，
// 这样单独 require credits-service 的场景同样受保护。
function configureNetwork(config) {
  const raw = config?.network && typeof config.network === 'object' ? config.network : {};
  if (typeof raw.enabled === 'boolean') settings.enabled = raw.enabled;
  settings.maxConcurrent = Math.round(clampNumber(raw.maxConcurrent, settings.maxConcurrent, 1, 8));
  settings.timeoutMs = clampNumber(raw.timeoutMs, settings.timeoutMs, 1000, 120_000);
  settings.minIntervalMs = clampNumber(raw.minIntervalMs, settings.minIntervalMs, 0, 60 * 60_000);
  settings.failureCooldownMs = clampNumber(raw.failureCooldownMs, settings.failureCooldownMs, 1000, 60 * 60_000);
  settings.maxCooldownMs = clampNumber(
    raw.maxCooldownMs, settings.maxCooldownMs, settings.failureCooldownMs, 24 * 60 * 60_000
  );
  settings.queueTimeoutMs = clampNumber(raw.queueTimeoutMs, settings.queueTimeoutMs, 1000, 120_000);
  if (Array.isArray(raw.blockedProviders)) {
    settings.blockedProviders = raw.blockedProviders.map(String);
  }
  return networkStatus();
}

function loadInitialConfig() {
  for (const file of [
    path.join(os.homedir(), '.codex-usage-tracker.json'),
    path.join(__dirname, 'usage-config.json')
  ]) {
    try {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(text);
      if (data?.network) configureNetwork({ network: data.network });
    } catch {
      // 配置缺失或写坏时用默认值，护栏本身不能成为启动失败的原因。
    }
  }
}

function entryFor(key) {
  let entry = state.get(key);
  if (!entry) {
    entry = { failures: 0, cooldownUntil: 0, lastStart: 0, lastError: '' };
    state.set(key, entry);
  }
  return entry;
}

function netError(message, reason = 'http') {
  const error = new Error(message);
  error.reason = reason;
  return error;
}

function assertAllowed(key, options = {}) {
  if (!settings.enabled) throw netError('第三方查询已在配置中暂停', 'paused');
  if (settings.blockedProviders.includes(key)) {
    throw netError('该服务商的联网查询已禁用', 'paused');
  }
  const entry = entryFor(key);
  const now = Date.now();
  if (now < entry.cooldownUntil) {
    const seconds = Math.ceil((entry.cooldownUntil - now) / 1000);
    throw netError(`服务商暂不可用，${seconds}s 后自动重试`, 'cooldown');
  }
  const minInterval = Number.isFinite(options.minIntervalMs)
    ? options.minIntervalMs
    : settings.minIntervalMs;
  if (entry.lastStart && now - entry.lastStart < minInterval) {
    const seconds = Math.ceil((minInterval - (now - entry.lastStart)) / 1000);
    throw netError(`查询过于频繁，${seconds}s 后可再试`, 'cooldown');
  }
}

function noteFailure(key, error) {
  const entry = entryFor(key);
  entry.failures += 1;
  const backoff = Math.min(
    settings.failureCooldownMs * 2 ** (entry.failures - 1),
    settings.maxCooldownMs
  );
  entry.cooldownUntil = Date.now() + backoff;
  entry.lastError = String(error?.message || error).slice(0, 160);
}

function acquireSlot() {
  if (active < settings.maxConcurrent) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      reject(netError('网络查询排队超时，请稍后重试', 'busy'));
    }, settings.queueTimeoutMs);
    waiters.push(waiter);
  });
}

function releaseSlot() {
  const next = waiters.shift();
  if (!next) {
    active = Math.max(0, active - 1);
    return;
  }
  clearTimeout(next.timer);
  // 把槽位直接转交给下一个等待者，active 不变。
  next.resolve();
}

function combineSignals(outer, inner) {
  if (!outer) return inner;
  if (!inner) return outer;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([outer, inner]);
  const controller = new AbortController();
  outer.addEventListener('abort', () => controller.abort(outer.reason), { once: true });
  inner.addEventListener('abort', () => controller.abort(inner.reason), { once: true });
  if (outer.aborted) controller.abort(outer.reason);
  return controller.signal;
}

// task(signal) 必须尊重 signal：fetch 用它取消请求，子进程用它杀进程树。
async function guardedRun(key, task, options = {}) {
  assertAllowed(key, options);
  await acquireSlot();
  try {
    // 排队期间可能有同 key 的操作已经跑过，拿到槽后重新确认。检查与写入
    // lastStart 在同一段同步代码里，不会被另一个调用插队。
    assertAllowed(key, options);
    const entry = entryFor(key);
    entry.lastStart = Date.now();

    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : settings.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let onAbort;
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(netError(
        timedOut ? `服务商响应超时（${Math.round(timeoutMs / 1000)}s）` : '查询已取消',
        timedOut ? 'timeout' : 'http'
      ));
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const value = await Promise.race([
        Promise.resolve().then(() => task(controller.signal)),
        abortPromise
      ]);
      entry.failures = 0;
      entry.cooldownUntil = 0;
      entry.lastError = '';
      return value;
    } catch (error) {
      noteFailure(key, error);
      throw error;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    }
  } finally {
    releaseSlot();
  }
}

async function guardedFetch(url, init = {}, options = {}) {
  let key = options.key;
  if (!key) {
    try { key = new URL(url).host; } catch { key = String(url).slice(0, 60); }
  }
  return guardedRun(key, async (signal) => {
    const response = await fetch(url, {
      ...init,
      signal: combineSignals(init.signal, signal)
    });
    // 5xx / 429 才熔断；401/403 交给调用方显示"登录失效"，重试也没有意义。
    if (response.status >= 500 || response.status === 429) {
      try { void response.body?.cancel?.().catch?.(() => {}); } catch { /* best effort */ }
      throw netError(`服务商返回 HTTP ${response.status}`, 'http');
    }
    return response;
  }, options);
}

function networkStatus() {
  return {
    enabled: settings.enabled,
    maxConcurrent: settings.maxConcurrent,
    active,
    queued: waiters.length,
    providers: Object.fromEntries([...state].map(([key, entry]) => [key, {
      failures: entry.failures,
      retryInMs: Math.max(0, entry.cooldownUntil - Date.now()),
      lastError: entry.lastError
    }]))
  };
}

loadInitialConfig();

module.exports = { guardedFetch, guardedRun, configureNetwork, networkStatus, netError };
