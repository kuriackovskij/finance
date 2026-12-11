import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config, paths } from "./config.ts";

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(paths.db);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

const migrations: string[] = [
  /* 1 — initial schema */ `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE symbols (
    symbol      TEXT PRIMARY KEY,
    name        TEXT NOT NULL DEFAULT '',
    exchange    TEXT NOT NULL DEFAULT '',
    currency    TEXT NOT NULL DEFAULT 'USD',
    logo_url    TEXT,
    alert_above REAL,
    alert_below REAL,
    notes       TEXT NOT NULL DEFAULT '',
    pinned      INTEGER NOT NULL DEFAULT 0,
    source      TEXT NOT NULL DEFAULT 'manual',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE lots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol      TEXT NOT NULL,
    type        TEXT NOT NULL CHECK (type IN ('BUY','SELL')),
    shares      REAL NOT NULL CHECK (shares > 0),
    price       REAL NOT NULL CHECK (price >= 0),
    commission  REAL NOT NULL DEFAULT 0,
    traded_at   TEXT NOT NULL,
    notes       TEXT NOT NULL DEFAULT '',
    source      TEXT NOT NULL DEFAULT 'manual',
    external_id TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX lots_symbol ON lots(symbol, traded_at);

  CREATE TABLE daily_bars (
    symbol TEXT NOT NULL, date TEXT NOT NULL,
    o REAL, h REAL, l REAL, c REAL NOT NULL, v REAL,
    PRIMARY KEY (symbol, date)
  ) WITHOUT ROWID;

  CREATE TABLE portfolio_snapshots (
    ts INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    phase TEXT NOT NULL,
    market_value REAL NOT NULL,
    cost_basis REAL NOT NULL,
    unrealized REAL NOT NULL,
    day_change REAL NOT NULL,
    positions INTEGER NOT NULL
  );
  CREATE INDEX portfolio_snapshots_date ON portfolio_snapshots(date);

  CREATE TABLE analysis_jobs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    scope         TEXT NOT NULL CHECK (scope IN ('all','selected')),
    symbols_json  TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('pending','in_progress','completed','failed','cancelled')),
    note          TEXT NOT NULL DEFAULT '',
    agent         TEXT,
    error         TEXT,
    prompt_version TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    claimed_at    INTEGER,
    activity_at   INTEGER,
    completed_at  INTEGER
  );

  CREATE TABLE analyses (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id      INTEGER,
    kind        TEXT NOT NULL CHECK (kind IN ('symbol','portfolio')),
    symbol      TEXT,
    source      TEXT NOT NULL DEFAULT 'agent',
    model       TEXT,
    rating      TEXT,
    conviction  REAL,
    fair_value  REAL,
    price_at    REAL,
    summary     TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX analyses_symbol ON analyses(symbol, created_at DESC);
  CREATE INDEX analyses_kind ON analyses(kind, created_at DESC);

  CREATE TABLE alert_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    kind TEXT NOT NULL,
    threshold REAL NOT NULL,
    price REAL NOT NULL,
    created_at INTEGER NOT NULL,
    acknowledged INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE import_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mode TEXT NOT NULL,
    filename TEXT,
    summary_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // 2: which agent produced an analysis (the configured agent name, e.g. "Claude Code (opus, high effort) via pw-watch"),
  // separate from the model id the agent reports. Backfilled from the job that delivered it.
  `
  ALTER TABLE analyses ADD COLUMN agent TEXT;
  UPDATE analyses SET agent = (SELECT agent FROM analysis_jobs WHERE analysis_jobs.id = analyses.job_id) WHERE job_id IS NOT NULL;
  `,
  // 3: cash in the brokerage account. A ledger, not a single number, so every change is accountable. Balance = entries
  // in entry order; a 'set' entry (manual overwrite) resets the running balance to its value.
  `
  CREATE TABLE cash_ledger (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL CHECK (kind IN ('deposit','withdrawal','buy','sell','set')),
    amount     REAL,              -- signed change; NULL for 'set'
    balance    REAL,              -- the new balance for 'set'
    lot_id     INTEGER,           -- the trade this entry belongs to (buy debit, sell credit, withdrawal of proceeds)
    symbol     TEXT,
    at         TEXT NOT NULL,     -- effective date (ISO)
    note       TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX cash_ledger_lot ON cash_ledger(lot_id);
  -- Trades removed by a CSV import (merge or rebuild) or by deleting a symbol keep their cash entries (unlinked), so the
  -- balance never changes behind the user's back. The transaction editor deletes linked entries explicitly instead.
  CREATE TRIGGER lots_unlink_cash AFTER DELETE ON lots BEGIN
    UPDATE cash_ledger SET lot_id = NULL WHERE lot_id = OLD.id;
  END;
  `,
];

function migrate() {
  const current = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  for (let index = current; index < migrations.length; index += 1) {
    db.exec("BEGIN");
    try {
      db.exec(migrations[index]);
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
migrate();

export function tx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getSetting(key: string): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string | null) {
  if (value === null) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  else db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Consistent point-in-time copy of the database (used before destructive imports and for downloads). */
export function backupDatabase(reason: string) {
  fs.mkdirSync(paths.backups, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(paths.backups, `pulsewatch-${stamp}-${reason.replace(/[^a-z0-9-]/gi, "")}.sqlite`);
  db.prepare("VACUUM INTO ?").run(file);
  // Retention per kind: 14 daily snapshots, 20 of everything else (pre-import, manual …) — so one can't push the other out
  const isDaily = (name: string) => name.endsWith("-daily.sqlite");
  const all = fs.readdirSync(paths.backups).filter(name => name.endsWith(".sqlite")).sort();
  for (const [group, keep] of [[all.filter(isDaily), 14], [all.filter(name => !isDaily(name)), 20]] as const) {
    for (const old of group.slice(0, Math.max(0, group.length - keep))) fs.rmSync(path.join(paths.backups, old), { force: true });
  }
  return file;
}

/** Takes a "daily" snapshot when the newest one is older than ~a day. Cheap to call often. */
export function autoBackup(now = Date.now()) {
  try {
    fs.mkdirSync(paths.backups, { recursive: true });
    const daily = fs.readdirSync(paths.backups).filter(name => name.endsWith("-daily.sqlite")).sort();
    const newest = daily.at(-1);
    if (newest && now - fs.statSync(path.join(paths.backups, newest)).mtimeMs < 23 * 3600_000) return null;
    return backupDatabase("daily");
  } catch (error) {
    console.error("[backup] daily backup failed:", (error as Error).message);
    return null;
  }
}

/** Flush the WAL into the main file and close — called on shutdown so the data folder is always self-contained. */
export function closeDatabase() {
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); } catch { /* already closed */ }
}
