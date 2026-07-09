#!/usr/bin/env bun
// Import raw.jsonl → SQLite via Drizzle ORM
// Usage: bun scripts/telegraf/import.ts [jsonl-path]
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm";
import { sessions } from "./db/schema";

const JSONL = process.argv[2] || `${process.env.HOME}/.oracle/claude-telemetry/raw.jsonl`;
const DB_PATH = `${process.env.HOME}/.oracle/claude-telemetry/claude-telemetry.db`;

const sqlite = new Database(DB_PATH);
sqlite.exec("PRAGMA journal_mode = WAL");
sqlite.exec("PRAGMA busy_timeout = 5000");
const db = drizzle(sqlite, { schema: { sessions } });

// Create table from schema
sqlite.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp             INTEGER NOT NULL,
  oracle                TEXT NOT NULL,
  machine               TEXT NOT NULL,
  model                 TEXT,
  branch                TEXT,
  repo_owner            TEXT,
  repo_name             TEXT,
  topic                 TEXT,
  session_id            TEXT,
  session_name          TEXT,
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
  effort                TEXT,
  version               TEXT,
  federation            TEXT,
  branch_dirty          INTEGER,
  fast_mode             INTEGER,
  over_200k             INTEGER,
  published_at          INTEGER,
  short_dir             TEXT,
  raw                   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_published ON sessions(session_id, published_at);
CREATE INDEX IF NOT EXISTS idx_oracle ON sessions(oracle);
CREATE INDEX IF NOT EXISTS idx_machine ON sessions(machine);
CREATE INDEX IF NOT EXISTS idx_published ON sessions(published_at);
CREATE INDEX IF NOT EXISTS idx_session_id ON sessions(session_id);
`);

const file = Bun.file(JSONL);
const text = await file.text();
const lines = text.trim().split("\n");

let imported = 0;
let skipped = 0;

const insertStmt = sqlite.prepare(`
  INSERT OR IGNORE INTO sessions (
    timestamp, oracle, machine, model, branch, repo_owner, repo_name, topic,
    session_id, session_name, cost_usd, duration_ms, api_duration_ms,
    lines_added, lines_removed, context_used_pct, context_remaining_pct,
    context_window_size, rate_5h_pct, rate_7d_pct, effort, version,
    federation, branch_dirty, fast_mode, over_200k, published_at, short_dir, raw
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const tx = sqlite.transaction(() => {
  for (const line of lines) {
    try {
      const envelope = JSON.parse(line);
      const rawStr = envelope.fields?.raw;
      if (!rawStr) { skipped++; continue; }

      const d = JSON.parse(rawStr);

      insertStmt.run(
        envelope.timestamp || 0,
        d.oracle || "unknown",
        d.machine || "unknown",
        d.model?.id || "",
        d.branch || "",
        d.workspace?.repo?.owner || "",
        d.workspace?.repo?.name || "",
        envelope.tags?.topic || "",
        d.session_id || "",
        d.session_name || "",
        d.cost?.total_cost_usd || 0,
        d.cost?.total_duration_ms || 0,
        d.cost?.total_api_duration_ms || 0,
        d.cost?.total_lines_added || 0,
        d.cost?.total_lines_removed || 0,
        d.context_window?.used_percentage ?? 0,
        d.context_window?.remaining_percentage ?? 0,
        d.context_window?.context_window_size || 0,
        d.rate_limits?.five_hour?.used_percentage || 0,
        d.rate_limits?.seven_day?.used_percentage || 0,
        d.effort?.level || "",
        d.version || "",
        d.federation || "",
        d.branch_dirty ? 1 : 0,
        d.fast_mode ? 1 : 0,
        d.exceeds_200k_tokens ? 1 : 0,
        d.published_at || 0,
        d.short_dir || "",
        rawStr,
      );
      imported++;
    } catch {
      skipped++;
    }
  }
});

tx();

const [{ total }] = sqlite.prepare("SELECT COUNT(*) as total FROM sessions").all() as any[];
const [{ uniq }] = sqlite.prepare("SELECT COUNT(DISTINCT session_id) as uniq FROM sessions").all() as any[];
const [{ oracles }] = sqlite.prepare("SELECT COUNT(DISTINCT oracle) as oracles FROM sessions").all() as any[];

console.log(`✅ Imported ${imported} rows (${skipped} skipped/dupes)`);
console.log(`📊 Total: ${total} rows | ${uniq} sessions | ${oracles} oracles`);

// Quick summary
const summary = sqlite.prepare(`
  SELECT oracle, COUNT(*) as rows, COUNT(DISTINCT session_id) as sessions,
         ROUND(SUM(cost_usd), 2) as total_cost
  FROM sessions GROUP BY oracle ORDER BY rows DESC LIMIT 10
`).all();

console.log("\n📋 By oracle:");
for (const r of summary as any[]) {
  console.log(`  ${r.oracle}: ${r.rows} rows, ${r.sessions} sessions, $${r.total_cost}`);
}

sqlite.close();
