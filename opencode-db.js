// opencode's local session ledger. Newer builds (1.18+) write new sessions to
// session_v2; the legacy `session` table still holds everything created before
// the v1->v2 migration. Both readers share this schema knowledge so a fix lands
// in one place.
const path = require('node:path');
const os = require('node:os');

const home = os.homedir();

function opencodeDbPath() {
  const base = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, 'opencode', 'opencode.db');
}

function hasTable(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

// A FROM-clause source shaped like the legacy `session` table. session_v2 wins;
// legacy rows already migrated into it are skipped so no session counts twice.
function opencodeSessionSource(db) {
  const v2 = hasTable(db, 'session_v2');
  const v1 = hasTable(db, 'session');
  if (!v2 && !v1) throw new Error('opencode session table missing');
  if (!v2) return 'session';
  if (!v1) return 'session_v2';
  const columns = 'id, time_created, tokens_input, tokens_output, tokens_reasoning, '
    + 'tokens_cache_read, tokens_cache_write';
  return `(SELECT ${columns} FROM session_v2
    UNION ALL
    SELECT ${columns} FROM session
    WHERE id NOT IN (SELECT id FROM session_v2)) AS session`;
}

module.exports = { opencodeDbPath, opencodeSessionSource };
