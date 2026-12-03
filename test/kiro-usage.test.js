'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const {
  parseKiroUsage,
  formatKiroDetail,
  formatKiroReset,
  kiroRegion,
  readCliCredentials
} = require('../kiro-usage');

const NOW = Date.parse('2026-11-29T09:00:00.000Z');

function payload(breakdown = {}) {
  return {
    subscriptionInfo: { subscriptionTitle: 'KIRO FREE' },
    nextDateReset: 1796083200,
    overageConfiguration: { overageStatus: 'DISABLED' },
    usageBreakdownList: [{
      resourceType: 'CREDIT',
      currentUsageWithPrecision: 0,
      usageLimitWithPrecision: 50,
      nextDateReset: 1796083200,
      bonuses: [{
        status: 'ACTIVE',
        currentUsage: 0.07,
        usageLimit: 4000,
        expiresAt: 1798790400
      }],
      ...breakdown
    }]
  };
}

test('usage is measured against a fixed total of 4500', () => {
  const parsed = parseKiroUsage(payload(), NOW);
  assert.equal(parsed.plan, 'Kiro Free');
  assert.equal(parsed.limit, 4500);
  assert.ok(Math.abs(parsed.used - 0.07) < 0.001);
  assert.ok(Math.abs(parsed.remaining - 4499.93) < 0.001);
  assert.ok(Math.abs(parsed.percent - (4499.93 / 4500) * 100) < 0.001);
  const detail = formatKiroDetail(parsed, formatKiroReset(parsed.resetSec, 'Asia/Shanghai'));
  assert.match(detail, /Kiro Free/);
  assert.match(detail, /已用 0\.07 \/ 4,500/);
  assert.match(detail, /12月1日 重置/);
});

test('expired and inactive bonuses are left out of the used total', () => {
  const parsed = parseKiroUsage(payload({
    bonuses: [
      { status: 'ACTIVE', currentUsage: 1, usageLimit: 100, expiresAt: 1 },
      { status: 'EXPIRED', currentUsage: 9, usageLimit: 500, expiresAt: 1798790400 }
    ]
  }), NOW);
  assert.equal(parsed.used, 0);
  assert.equal(parsed.limit, 4500);
  assert.equal(parsed.remaining, 4500);
  assert.equal(parsed.percent, 100);
});

test('usage past 4500 reports an empty ring', () => {
  const parsed = parseKiroUsage({
    usageBreakdownList: [{
      resourceType: 'CREDIT',
      currentUsageWithPrecision: 4600,
      usageLimitWithPrecision: 50
    }]
  }, NOW);
  assert.equal(parsed.used, 4600);
  assert.equal(parsed.remaining, 0);
  assert.equal(parsed.percent, 0);
});

test('an active free trial counts toward the same 4500 total', () => {
  const parsed = parseKiroUsage({
    subscriptionInfo: { subscriptionTitle: 'KIRO PRO' },
    usageBreakdownList: [{
      resourceType: 'CREDIT',
      currentUsage: 5,
      usageLimit: 100,
      freeTrialInfo: {
        freeTrialStatus: 'ACTIVE',
        currentUsageWithPrecision: 10,
        usageLimitWithPrecision: 20
      }
    }]
  }, NOW);
  assert.equal(parsed.plan, 'Kiro Pro');
  assert.equal(parsed.limit, 4500);
  assert.equal(parsed.used, 15);
  assert.ok(Math.abs(parsed.remaining - 4485) < 0.001);
  assert.ok(Math.abs(parsed.percent - (4485 / 4500) * 100) < 0.001);
});

test('a payload without a credit window is empty', () => {
  assert.equal(parseKiroUsage({ usageBreakdownList: [] }, NOW), null);
  assert.equal(parseKiroUsage({}, NOW), null);
});

test('region is taken from the profile ARN and a dotted label is rejected', () => {
  assert.equal(kiroRegion('arn:aws:codewhisperer:eu-central-1:1:profile/abc'), 'eu-central-1');
  assert.equal(
    kiroRegion('arn:aws:codewhisperer:us-east-1.evil.com:1:profile/abc', 'nope'),
    'us-east-1'
  );
  assert.equal(kiroRegion('', 'eu-central-1'), 'eu-central-1');
});

test('CLI login is read from auth_kv', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-usage-'));
  const file = path.join(dir, 'data.sqlite3');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run('kirocli:social:token', JSON.stringify({
    access_token: 'test-access',
    refresh_token: 'test-refresh',
    expires_at: '2026-11-29T09:52:36.000Z',
    provider: 'google',
    profile_arn: 'arn:aws:codewhisperer:us-east-1:1:profile/EXAMPLE'
  }));
  db.close();
  try {
    const [cred] = readCliCredentials(file);
    assert.equal(cred.method, 'social');
    assert.equal(cred.access, 'test-access');
    assert.equal(cred.region, 'us-east-1');
    assert.equal(cred.provider, 'google');
    assert.equal(cred.store.file, file);
    assert.equal(cred.store.key, 'kirocli:social:token');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
