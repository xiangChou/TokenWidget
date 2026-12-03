// One enumeration of the Codex session files, shared by the two readers.
//
// The quota reader (usage-service.js) wants the newest handful of transcripts;
// the history reader (token-history.js) wants everything from the last five
// months. Both used to walk ~/.codex recursively on every five-minute pass, so
// the same directories were stat'ed twice per cycle. Enumerating once and
// caching briefly removes the duplicate walk and keeps the knowledge of the
// on-disk layout in one place.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const home = os.homedir();
const ROOTS = [
  path.join(home, '.codex', 'sessions'),
  path.join(home, '.codex', 'archived_sessions')
];

// Wide enough for the longest window any reader asks for, plus slack so a month
// boundary never cuts a reader short.
const SCAN_MONTHS = 6;
// Long enough to cover a refresh cycle, short enough that a session written
// seconds ago still turns up.
const CACHE_TTL_MS = 30 * 1000;

let cache = { recent: null, all: null };

function monthFloor() {
  const now = new Date();
  return now.getFullYear() * 12 + now.getMonth() - (SCAN_MONTHS - 1);
}

// Sessions are stored as <root>/YYYY/MM/DD. Pruning by month keeps the walk off
// directories that cannot hold a session inside the window, which matters on a
// machine that has been logging sessions for a year.
//
// Only a level that reads as a year, or as a month directly below a year, is
// pruned — and a month is recognised just once per branch, so the day directory
// below it (also numbered 1-31) is never mistaken for another month. Anything
// that does not parse is descended into without assumptions, so a different
// layout costs time and nothing else.
function walk(dir, floor, out, year, month) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const value = Number(entry.name);
      if (Number.isInteger(value) && value >= 1000 && value <= 9999 && year === null) {
        walk(full, floor, out, value, null);
      } else if (Number.isInteger(value) && value >= 1 && value <= 12 && year !== null && month === null) {
        if (floor === null || year * 12 + (value - 1) >= floor) walk(full, floor, out, year, value);
      } else {
        walk(full, floor, out, year, month);
      }
      continue;
    }
    if (!entry.name.endsWith('.jsonl')) continue;
    try {
      const stat = fs.statSync(full);
      out.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Unreadable, or gone between readdir and stat.
    }
  }
}

function listSessionFiles(options = {}) {
  const all = options.all === true;
  const roots = options.roots === undefined ? ROOTS : options.roots;
  const useCache = options.roots === undefined;
  const slot = all ? 'all' : 'recent';
  const now = Date.now();
  if (useCache && cache[slot] && now - cache[slot].at < CACHE_TTL_MS) return cache[slot].files;
  const floor = all ? null : monthFloor();
  const files = [];
  for (const root of roots) walk(root, floor, files, null, null);
  if (useCache) cache[slot] = { at: now, files };
  return files;
}

module.exports = { listSessionFiles };
