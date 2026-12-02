// Real SQLite file — no Cloudflare D1, no D1 billing. bun:sqlite is Bun's
// built-in driver (zero extra native deps); Drizzle wraps it for schema/migrate.
// The D1-COMPAT SHIM below (d1 object) exposes .prepare().bind().all()/.run()/
// .batch() with D1's exact return shapes ({results:[...]}) so the ported
// src/index.ts (originally against D1Database) needed almost no query rewrites.
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema";

const DB_PATH = process.env.SQLITE_PATH || "argus.sqlite";
export const sqlite = new Database(DB_PATH, { create: true });
sqlite.exec("PRAGMA journal_mode = WAL;"); // concurrent readers while a write happens

export const db = drizzle(sqlite, { schema });

// ── schema bootstrap (replaces worker/schema.sql + `wrangler d1 execute`) ──
sqlite.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  oracle                TEXT NOT NULL DEFAULT 'unknown',
  machine               TEXT NOT NULL DEFAULT 'unknown',
  model                 TEXT,
  branch                TEXT,
  repo_owner            TEXT,
  repo_name             TEXT,
  session_id            TEXT,
  session_name          TEXT,
  short_dir             TEXT,
  cost_usd              REAL,
  duration_ms           INTEGER,
  api_duration_ms       INTEGER,
  lines_added           INTEGER,
  lines_removed         INTEGER,
  context_used_pct      INTEGER,
  context_remaining_pct INTEGER,
  context_window_size   INTEGER,
  rate_5h_pct           INTEGER,
  rate_7d_pct           INTEGER,
  rate_5h_resets_at     INTEGER DEFAULT 0,
  rate_7d_resets_at     INTEGER DEFAULT 0,
  account               TEXT DEFAULT '',
  effort                TEXT,
  version               TEXT,
  federation            TEXT,
  branch_dirty          INTEGER DEFAULT 0,
  fast_mode             INTEGER DEFAULT 0,
  over_200k             INTEGER DEFAULT 0,
  published_at          INTEGER,
  created_at            INTEGER DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_published ON sessions(session_id, published_at);
CREATE INDEX IF NOT EXISTS idx_oracle ON sessions(oracle);
CREATE INDEX IF NOT EXISTS idx_machine ON sessions(machine);
CREATE INDEX IF NOT EXISTS idx_published ON sessions(published_at);
CREATE INDEX IF NOT EXISTS idx_session_id ON sessions(session_id);

CREATE TABLE IF NOT EXISTS display_map (
  machine    TEXT NOT NULL,
  oracle     TEXT NOT NULL,
  display    INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine, oracle)
);

CREATE TABLE IF NOT EXISTS transcript_pool (
  machine     TEXT PRIMARY KEY,
  tokens      INTEGER NOT NULL,
  messages    INTEGER NOT NULL,
  burn_per_hr INTEGER NOT NULL,
  resets_at   INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- ccusage (local transcript cost, pushed by contrib/ccusage-inject.sh): the same
-- numbers "npx ccusage daily" and "ccusage blocks --active" print on that machine.
CREATE TABLE IF NOT EXISTS ccusage_daily (
  machine      TEXT NOT NULL,
  day          TEXT NOT NULL,
  cost_usd     REAL NOT NULL,
  total_tokens INTEGER NOT NULL,
  models       TEXT NOT NULL DEFAULT '',
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (machine, day)
);
-- one row per (machine, day, agent); agent "all" = the day total, like "ccusage daily --by-agent"
CREATE TABLE IF NOT EXISTS ccusage_agent (
  machine        TEXT NOT NULL,
  day            TEXT NOT NULL,
  agent          TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL,
  output_tokens  INTEGER NOT NULL,
  cache_create   INTEGER NOT NULL,
  cache_read     INTEGER NOT NULL,
  total_tokens   INTEGER NOT NULL,
  cost_usd       REAL NOT NULL,
  models         TEXT NOT NULL DEFAULT '',
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (machine, day, agent)
);
CREATE TABLE IF NOT EXISTS ccusage_block (
  machine        TEXT PRIMARY KEY,
  start_at       INTEGER NOT NULL,
  end_at         INTEGER NOT NULL,
  cost_usd       REAL NOT NULL,
  total_tokens   INTEGER NOT NULL,
  cost_per_hr    REAL NOT NULL,
  tokens_per_min REAL NOT NULL,
  proj_cost_usd  REAL NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- per-model token usage read from Claude Code's own transcripts by
-- scripts/model-usage-publish.ts: one row per (machine, transcript file, day, model),
-- absolute totals, so a re-send replaces rather than adds.
-- per-machine write keys. Only the SHA-256 of a key is stored; the key itself is
-- shown once, when it is created. revoked_at set = key refused.
CREATE TABLE IF NOT EXISTS api_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  prefix        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
);

CREATE TABLE IF NOT EXISTS model_usage (
  machine        TEXT NOT NULL,
  src            TEXT NOT NULL,
  session_id     TEXT NOT NULL DEFAULT '',
  project        TEXT NOT NULL DEFAULT '',
  account        TEXT NOT NULL DEFAULT '',
  day            TEXT NOT NULL,
  model          TEXT NOT NULL,
  msgs           INTEGER NOT NULL,
  input_tokens   INTEGER NOT NULL,
  output_tokens  INTEGER NOT NULL,
  cache_create   INTEGER NOT NULL,
  cache_read     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (machine, src, day, model)
);
CREATE INDEX IF NOT EXISTS idx_model_usage_day ON model_usage(day);

CREATE TABLE IF NOT EXISTS drift (
  machine    TEXT NOT NULL,
  pid        INTEGER NOT NULL,
  cwd        TEXT NOT NULL DEFAULT '',
  assigned   TEXT NOT NULL DEFAULT '',
  running    TEXT NOT NULL DEFAULT '',
  org        TEXT NOT NULL DEFAULT '',
  started    TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine, pid)
);
`);
// model_usage.account arrived after the table first shipped (2026-12-02)
if (!sqlite.query("SELECT 1 FROM pragma_table_info('model_usage') WHERE name='account'").get())
  sqlite.exec("ALTER TABLE model_usage ADD COLUMN account TEXT NOT NULL DEFAULT ''");


// ── D1-compat shim ──────────────────────────────────────────────────────────
type D1Result = { results: any[]; success: boolean };

class D1Stmt {
  private args: any[] = [];
  constructor(private sqlText: string) {}
  bind(...args: any[]) { this.args = args; return this; }
  all<T = any>(): D1Result & { results: T[] } {
    const results = sqlite.query(this.sqlText).all(...this.args) as T[];
    return { results, success: true };
  }
  first<T = any>(): T | null {
    return (sqlite.query(this.sqlText).get(...this.args) as T) ?? null;
  }
  run(): D1Result {
    sqlite.query(this.sqlText).run(...this.args);
    return { results: [], success: true };
  }
}

export const d1 = {
  prepare(sqlText: string) { return new D1Stmt(sqlText); },
  async batch(stmts: D1Stmt[]): Promise<D1Result[]> {
    const tx = sqlite.transaction((items: D1Stmt[]) => items.map((s) => s.run()));
    return tx(stmts) as D1Result[];
  },
};
