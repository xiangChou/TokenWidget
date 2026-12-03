'use strict';

process.env.TOKEN_WIDGET_ISOLATED = '1';

const assert = require('node:assert/strict');
const test = require('node:test');
const { withCache } = require('../credits-service');

// withCache is the performance guarantee behind the credit rings: a 60 s
// refresh cadence and rapid double-clicks must not each fire a fresh HTTP
// request. These pin single-flight + TTL so a regression that re-introduces
// per-click network calls (and the lag that comes with it) fails here.
// Unique keys keep the shared module cache isolated between tests.
let cacheKeySeq = 0;
const cacheKey = () => `credits-cache-test-${cacheKeySeq++}`;

test('withCache reuses a fresh value without re-invoking the loader', async () => {
  let calls = 0;
  const loader = async () => { calls += 1; return { ok: true, n: calls }; };
  const key = cacheKey();
  const a = await withCache(key, false, loader);
  const b = await withCache(key, false, loader);
  assert.equal(calls, 1);
  assert.equal(a, b);
});

test('withCache shares one in-flight read across concurrent and forced callers', async () => {
  let calls = 0;
  let settle;
  const loader = () => { calls += 1; return new Promise((resolve) => { settle = resolve; }); };
  const key = cacheKey();
  const p1 = withCache(key, false, loader);
  const p2 = withCache(key, false, loader);
  const p3 = withCache(key, true, loader); // a double-click mid-flight joins, not duplicates
  assert.equal(calls, 1);
  settle({ ok: true });
  const [a, b, c] = await Promise.all([p1, p2, p3]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal(a, c);
});

test('withCache force re-reads once the previous read has settled', async () => {
  let calls = 0;
  const loader = async () => { calls += 1; return { ok: true, n: calls }; };
  const key = cacheKey();
  await withCache(key, false, loader);
  assert.equal(calls, 1);
  const b = await withCache(key, true, loader);
  assert.equal(calls, 2);
  assert.equal(b.n, 2);
});

test('withCache re-reads after the success TTL expires', async (t) => {
  let calls = 0;
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const loader = async () => { calls += 1; return { ok: true, n: calls }; };
  const key = cacheKey();
  await withCache(key, false, loader);
  assert.equal(calls, 1);
  now += 2 * 60 * 1000 + 1;
  await withCache(key, false, loader);
  assert.equal(calls, 2);
});

test('withCache holds a failure only briefly before retrying', async (t) => {
  let calls = 0;
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const loader = async () => { calls += 1; return { ok: false, reason: 'http' }; };
  const key = cacheKey();
  await withCache(key, false, loader);
  assert.equal(calls, 1);
  now += 20 * 1000 + 1;
  await withCache(key, false, loader);
  assert.equal(calls, 2);
});