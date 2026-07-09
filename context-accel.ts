#!/usr/bin/env bun
// context-accel.ts — trace context usage velocity + acceleration per session
// Usage: bun context-accel.ts [--hours 24] [--session <id-prefix>]

import { Database } from "bun:sqlite";
import { homedir } from "os";

const DB_PATH = `${homedir()}/.oracle/claude-telemetry/claude-telemetry.db`;
const args = process.argv.slice(2);
const hoursArg = args.indexOf("--hours");
const sessArg = args.indexOf("--session");
const HOURS = hoursArg >= 0 ? parseFloat(args[hoursArg + 1]) : 24;
const SESSION = sessArg >= 0 ? args[sessArg + 1] : "";

const db = new Database(DB_PATH, { readonly: true });

interface Row {
  session_id: string;
  oracle: string;
  short_dir: string;
  model: string;
  context_used_pct: number;
  published_at: number;
}

const since = Date.now() - HOURS * 3600_000;
const rows = db
  .query<Row, [number]>(
    `SELECT session_id, oracle, short_dir, model, context_used_pct, published_at
     FROM claude_session
     WHERE published_at > ? AND context_used_pct > 0 AND session_id != ''
     ORDER BY session_id, published_at`
  )
  .all(since);

// Group by session
const bySession = new Map<string, Row[]>();
for (const r of rows) {
  if (SESSION && !r.session_id.startsWith(SESSION)) continue;
  const arr = bySession.get(r.session_id) || [];
  arr.push(r);
  bySession.set(r.session_id, arr);
}

const SPARK = "▁▂▃▄▅▆▇█";
function sparkline(vals: number[], width = 24): string {
  if (vals.length === 0) return "";
  // Downsample to width buckets
  const buckets: number[] = [];
  for (let i = 0; i < width; i++) {
    const lo = Math.floor((i * vals.length) / width);
    const hi = Math.max(lo + 1, Math.floor(((i + 1) * vals.length) / width));
    const slice = vals.slice(lo, hi);
    buckets.push(slice.reduce((a, b) => a + b, 0) / slice.length);
  }
  const max = Math.max(...buckets, 1);
  return buckets.map((v) => SPARK[Math.min(7, Math.floor((v / max) * 7.99))]).join("");
}

interface Analysis {
  sid: string;
  oracle: string;
  dir: string;
  model: string;
  pts: number;
  durMin: number;
  startPct: number;
  endPct: number;
  velFirstHalf: number; // %/hr
  velSecondHalf: number; // %/hr
  accel: string;
  compactions: number;
  spark: string;
}

const analyses: Analysis[] = [];
for (const [sid, series] of bySession) {
  if (series.length < 5) continue;
  const t0 = series[0].published_at;
  const t1 = series[series.length - 1].published_at;
  const durMin = (t1 - t0) / 60_000;
  if (durMin < 5) continue;

  // Detect compactions: pct drops > 10 points between consecutive samples
  let compactions = 0;
  for (let i = 1; i < series.length; i++) {
    if (series[i].context_used_pct < series[i - 1].context_used_pct - 10) compactions++;
  }

  // Velocity per half (net growth ignoring compaction drops: sum of positive deltas)
  const mid = t0 + (t1 - t0) / 2;
  let grow1 = 0, grow2 = 0;
  for (let i = 1; i < series.length; i++) {
    const d = series[i].context_used_pct - series[i - 1].context_used_pct;
    if (d > 0) {
      if (series[i].published_at <= mid) grow1 += d;
      else grow2 += d;
    }
  }
  const halfHr = durMin / 120; // hours per half
  const v1 = halfHr > 0 ? grow1 / halfHr : 0;
  const v2 = halfHr > 0 ? grow2 / halfHr : 0;
  const ratio = v1 > 0.5 ? v2 / v1 : v2 > 0.5 ? 99 : 1;
  const accel =
    ratio > 1.5 ? "🔺 accelerating" : ratio < 0.6 ? "🔻 decelerating" : "▪ steady";

  const last = series[series.length - 1];
  analyses.push({
    sid: sid.slice(0, 8),
    oracle: last.oracle,
    dir: (last.short_dir || "").slice(0, 36),
    model: last.model.replace("claude-", "").replace("[1m]", ""),
    pts: series.length,
    durMin: Math.round(durMin),
    startPct: series[0].context_used_pct,
    endPct: last.context_used_pct,
    velFirstHalf: Math.round(v1 * 10) / 10,
    velSecondHalf: Math.round(v2 * 10) / 10,
    accel,
    compactions,
    spark: sparkline(series.map((r) => r.context_used_pct)),
  });
}

analyses.sort((a, b) => b.velSecondHalf - a.velSecondHalf);

console.log(`Context acceleration — last ${HOURS}h, ${analyses.length} sessions\n`);
console.log(
  "SESSION  ORACLE       DIR                                  MODEL       NOW  TRAJECTORY               VEL1→VEL2 %/hr  TREND           CMP  MIN"
);
for (const a of analyses) {
  console.log(
    `${a.sid} ${a.oracle.padEnd(12)} ${a.dir.padEnd(36)} ${a.model.padEnd(11)} ${String(a.endPct + "%").padStart(4)} ${a.spark} ${String(a.velFirstHalf).padStart(5)}→${String(a.velSecondHalf).padEnd(5)}     ${a.accel.padEnd(15)} ${String(a.compactions).padStart(3)} ${String(a.durMin).padStart(5)}`
  );
}
