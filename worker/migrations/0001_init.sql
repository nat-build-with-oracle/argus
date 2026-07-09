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
