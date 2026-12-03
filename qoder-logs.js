// Qoder CLI/desktop writes one JSONL segment per run under
// ~/.qoder/logs/sessions/<project>/<session>/segments/*.jsonl.
// The same run file is copied into every session folder that shared the process,
// so every copy is scanned; events are keyed by turn id (or a hash of the turn)
// so renamed copies and replayed lines cannot be summed twice.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { dayKey, resolveTimeZone, startOfDayMs } = require('./token-time');

const home = os.homedir();

function qoderLogsRoot() {
  return path.join(home, '.qoder', 'logs', 'sessions');
}

function timeZoneOf(options = {}) {
  return resolveTimeZone({
    timeZone: options.timeZone,
    skipConfig: options.skipConfig
  }).timeZone;
}

function startOfLocalMonth(now = new Date(), timeZone) {
  const zone = timeZone || timeZoneOf();
  const key = `${dayKey(now.getTime(), zone).slice(0, 7)}-01`;
  return startOfDayMs(key, zone);
}

const yieldTick = () => new Promise((resolve) => setImmediate(resolve));

// The recursive directory walk (one readdir per node) is the expensive half of
// a listing. It runs async and yields every few directories so a cold scan
// never parks the Electron main thread — drag/hover stay responsive while the
// tree is walked. The path list is cached briefly and shared single-flight (the
// 10s fingerprint tick and the 5-minute refresh must not each re-walk), while
// per-file stats stay fresh so a changed file is detected on the very next call.
const WALK_TTL_MS = 30 * 1000;
let walkCache = new Map();
const walkPending = new Map();

async function walkSegmentPaths(root) {
  const paths = [];
  const stack = [root];
  let sinceYield = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.jsonl')) paths.push({ full, name: entry.name });
    }
    if (++sinceYield >= 8) {
      sinceYield = 0;
      await yieldTick();
    }
  }
  return paths;
}

async function listQoderSegmentFiles(sinceMs = 0, root = qoderLogsRoot()) {
  const now = Date.now();
  let paths;
  const hit = walkCache.get(root);
  if (hit && now - hit.at < WALK_TTL_MS) {
    paths = hit.paths;
  } else {
    let pending = walkPending.get(root);
    if (!pending) {
      pending = (async () => {
        try {
          const walked = (root && fs.existsSync(root)) ? await walkSegmentPaths(root) : [];
          if (walkCache.size > 16) walkCache.clear();
          walkCache.set(root, { at: Date.now(), paths: walked });
          return walked;
        } finally {
          walkPending.delete(root);
        }
      })();
      walkPending.set(root, pending);
    }
    paths = await pending;
  }
  const files = [];
  for (let index = 0; index < paths.length; index += 1) {
    const entry = paths[index];
    try {
      const stat = fs.statSync(entry.full);
      if (!(sinceMs && stat.mtimeMs < sinceMs)) {
        files.push({ file: entry.full, name: entry.name, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    } catch { /* skipped while the writer holds the file */ }
    if (index % 64 === 63) await yieldTick();
  }
  return files;
}

function reasoningTokens(data) {
  if (!data || typeof data !== 'object') return { tokens: 0, included: false };
  if (data.reasoning_tokens != null && Number.isFinite(Number(data.reasoning_tokens))) {
    return { tokens: Number(data.reasoning_tokens), included: true };
  }
  if (data.reasoning_output_tokens != null && Number.isFinite(Number(data.reasoning_output_tokens))) {
    return { tokens: Number(data.reasoning_output_tokens), included: true };
  }
  return { tokens: 0, included: false };
}

function parseTurnFinished(line) {
  if (!line || !line.includes('"turn.finished"')) return null;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return { partial: true };
  }
  if (event?.type !== 'turn.finished' || !event.data) return null;
  const when = toMillis(event.ts);
  if (!when) return { partial: true };
  const input = Number(event.data.input_tokens) || 0;
  const output = Number(event.data.output_tokens) || 0;
  const cacheRead = Number(event.data.cache_read_input_tokens) || 0;
  const cacheCreate = Number(event.data.cache_creation_input_tokens) || 0;
  const reasoning = reasoningTokens(event.data);
  // Anthropic-style: input_tokens already includes cache hits.
  const tokens = input + output + cacheCreate + reasoning.tokens;
  const miss = Math.max(0, input - cacheRead);
  const explicit = event.turn_id || event.id || event.data.id || event.data.turn_id || event.data.turnId;
  const id = explicit
    ? `qoder:${explicit}`
    : `qoder:${crypto.createHash('sha256').update([
      event.ts, input, output, cacheRead, cacheCreate, reasoning.tokens
    ].join('|')).digest('hex')}`;
  return {
    id,
    at: when,
    tokens,
    read: cacheRead,
    miss,
    reasoningIncluded: reasoning.included,
    inexact: false
  };
}

function toMillis(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : null;
}

let qoderCache = null;
let fileTurnCache = new Map();

// Reading every changed segment used to be one long synchronous pass on the
// Electron main process; a cold scan parked drag/hover handling for its whole
// duration. The read is async now and yields between files, so the event loop
// keeps breathing while the scan walks.
async function readQoderEvents(options = {}) {
  const root = options.root || qoderLogsRoot();
  const exists = Boolean(root && fs.existsSync(root));
  if (!exists) return { events: [], missing: true, partial: false, files: 0, reasoningIncluded: 'absent' };
  const files = options.files || await listQoderSegmentFiles(0, root);
  const signature = `${root}|${files.map((entry) => `${entry.size}:${Math.round(entry.mtimeMs)}:${entry.file}`).join('|')}`;
  if (!options.force && qoderCache && qoderCache.signature === signature) return qoderCache.value;

  const nextFileTurnCache = new Map();
  const events = [];
  const seen = new Set();
  let partial = false;
  let reasoningSeen = 0;
  let reasoningMissing = 0;
  for (let index = 0; index < files.length; index += 1) {
    const entry = files[index];
    const stamp = `${entry.size}:${Math.round(entry.mtimeMs)}`;
    const cached = options.force ? null : fileTurnCache.get(entry.file);
    let turns;
    let filePartial;
    if (cached && cached.stamp === stamp) {
      turns = cached.turns;
      filePartial = cached.partial;
    } else {
      turns = [];
      filePartial = false;
      let text;
      try {
        text = fs.readFileSync(entry.file, 'utf8');
      } catch {
        filePartial = true;
      }
      if (text !== undefined) {
        for (const line of text.split(/\r?\n/)) {
          if (!line) continue;
          if (!line.includes('"turn.finished"')) continue;
          const turn = parseTurnFinished(line);
          if (!turn) continue;
          if (turn.partial) {
            filePartial = true;
            continue;
          }
          turns.push(turn);
        }
      }
    }
    nextFileTurnCache.set(entry.file, { stamp, turns, partial: filePartial });
    partial = partial || filePartial;
    for (const turn of turns) {
      if (seen.has(turn.id)) continue;
      seen.add(turn.id);
      if (turn.reasoningIncluded) reasoningSeen += 1;
      else reasoningMissing += 1;
      events.push(turn);
    }
    if (index % 4 === 3) await yieldTick();
  }
  fileTurnCache = nextFileTurnCache;
  let reasoningIncluded = 'absent';
  if (reasoningSeen && !reasoningMissing) reasoningIncluded = 'included';
  else if (reasoningSeen) reasoningIncluded = 'partial';
  const value = { events, missing: false, partial, files: files.length, reasoningIncluded };
  qoderCache = { signature, value };
  return value;
}

module.exports = {
  listQoderSegmentFiles,
  parseTurnFinished,
  qoderLogsRoot,
  readQoderEvents,
  startOfLocalMonth
};
