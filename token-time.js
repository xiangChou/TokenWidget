// Civil dates for the usage ledger.
//
// token-monitor v0.87.0 stamps days with the OS local calendar
// (src/shared/history.js localDayKey). This widget's default boundary is
// midnight Asia/Shanghai, and usage-config.json / TOKEN_WIDGET_TIMEZONE can
// select another IANA zone. Day keys are YYYY-MM-DD in that zone.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() }).format(0);
    return true;
  } catch {
    return false;
  }
}

function readTimeZoneField(file) {
  try {
    if (!file || !fs.existsSync(file)) return '';
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const value = JSON.parse(raw)?.timezone;
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function configTimeZone() {
  const home = process.env.USERPROFILE || os.homedir();
  const local = readTimeZoneField(path.join(__dirname, 'usage-config.json'));
  if (local) return local;
  return readTimeZoneField(path.join(home, '.codex-usage-tracker.json'));
}

// explicit option, then env, then config, then Asia/Shanghai.
// An invalid requested zone is not applied; fallback is reported.
function resolveTimeZone(options = {}) {
  const candidates = [];
  if (options.timeZone) candidates.push(options.timeZone);
  if (!options.skipConfig) {
    if (options.envTimeZone !== undefined) {
      if (options.envTimeZone) candidates.push(options.envTimeZone);
    } else if (process.env.TOKEN_WIDGET_TIMEZONE) {
      candidates.push(process.env.TOKEN_WIDGET_TIMEZONE);
    }
    const configured = options.configTimeZone !== undefined
      ? options.configTimeZone
      : configTimeZone();
    if (configured) candidates.push(configured);
  }
  for (const candidate of candidates) {
    if (isValidTimeZone(candidate)) {
      return { timeZone: candidate.trim(), fallback: false };
    }
  }
  return { timeZone: DEFAULT_TIMEZONE, fallback: candidates.length > 0 };
}

function osTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

// Constructing an Intl.DateTimeFormat costs ~0.1-1ms; a ledger rebuild calls
// dayKey thousands of times (once per event, plus the startOfDayMs binary
// searches), so a per-call formatter froze the main process for ~1.5s per
// refresh. Formatters are immutable once built — one per zone is enough.
const zoneFormatters = new Map();

function zoneFormatter(timeZone) {
  let fmt = zoneFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    zoneFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function zoneParts(ms, timeZone) {
  const fmt = zoneFormatter(timeZone);
  const bag = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') bag[part.type] = part.value;
  }
  let hour = Number(bag.hour);
  if (hour === 24) hour = 0;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour,
    minute: Number(bag.minute),
    second: Number(bag.second)
  };
}

// dayKey is the hot path (every ledger event plus the startOfDayMs binary
// searches). A date-only format() is ~3x faster than formatToParts with time
// fields, and en-US always renders MM/DD/YYYY with these options.
const dayFormatters = new Map();

function dayKey(ms, timeZone = DEFAULT_TIMEZONE) {
  let fmt = dayFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    dayFormatters.set(timeZone, fmt);
  }
  const [month, day, year] = fmt.format(new Date(ms)).split('/');
  return `${year}-${month}-${day}`;
}

function addCivilDays(key, delta) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + delta)).toISOString().slice(0, 10);
}

function shiftCivilMonths(key, deltaMonths) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + deltaMonths, day)).toISOString().slice(0, 10);
}

function zoneOffsetMs(ms, timeZone) {
  const parts = zoneParts(ms, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - ms;
}

// First millisecond whose civil date in `timeZone` is `key`.
function startOfDayMs(key, timeZone = DEFAULT_TIMEZONE) {
  const [year, month, day] = key.split('-').map(Number);
  const utcMidnight = Date.UTC(year, month - 1, day);
  let guess = utcMidnight - zoneOffsetMs(utcMidnight, timeZone);
  let lo = guess - 36 * 3600000;
  let hi = guess + 36 * 3600000;
  while (dayKey(lo, timeZone) >= key) lo -= 24 * 3600000;
  while (dayKey(hi, timeZone) < key) hi += 24 * 3600000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid, timeZone) < key) lo = mid;
    else hi = mid;
  }
  return hi;
}

function dayRangeMs(key, timeZone = DEFAULT_TIMEZONE) {
  const start = startOfDayMs(key, timeZone);
  const end = startOfDayMs(addCivilDays(key, 1), timeZone);
  return { startMs: start, endMs: end - 1 };
}

module.exports = {
  DEFAULT_TIMEZONE,
  addCivilDays,
  dayKey,
  dayRangeMs,
  isValidTimeZone,
  osTimeZone,
  resolveTimeZone,
  shiftCivilMonths,
  startOfDayMs,
  zoneParts
};
