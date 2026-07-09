#!/usr/bin/env bun
// Seed D1 from local SQLite raw.jsonl
// Usage: bun scripts/telegraf/import-d1.ts
import { $ } from "bun";

const JSONL = `${process.env.HOME}/.oracle/claude-telemetry/raw.jsonl`;
const DB_NAME = "claude-telemetry";
const BATCH_SIZE = 50;

const text = await Bun.file(JSONL).text();
const lines = text.trim().split("\n");

const rows: any[] = [];
for (const line of lines) {
  try {
    const envelope = JSON.parse(line);
    const rawStr = envelope.fields?.raw;
    if (!rawStr) continue;
    const d = JSON.parse(rawStr);
    rows.push({
      oracle: d.oracle || "unknown",
      machine: d.machine || "unknown",
      model: d.model?.id || "",
      branch: d.branch || "",
      repo_owner: d.workspace?.repo?.owner || "",
      repo_name: d.workspace?.repo?.name || "",
      session_id: d.session_id || "",
      session_name: d.session_name || "",
      short_dir: d.short_dir || "",
      cost_usd: d.cost?.total_cost_usd || 0,
      duration_ms: d.cost?.total_duration_ms || 0,
      api_duration_ms: d.cost?.total_api_duration_ms || 0,
      lines_added: d.cost?.total_lines_added || 0,
      lines_removed: d.cost?.total_lines_removed || 0,
      context_used_pct: d.context_window?.used_percentage ?? 0,
      context_remaining_pct: d.context_window?.remaining_percentage ?? 0,
      context_window_size: d.context_window?.context_window_size || 0,
      rate_5h_pct: d.rate_limits?.five_hour?.used_percentage || 0,
      rate_7d_pct: d.rate_limits?.seven_day?.used_percentage || 0,
      effort: d.effort?.level || "",
      version: d.version || "",
      federation: d.federation || "",
      branch_dirty: d.branch_dirty ? 1 : 0,
      fast_mode: d.fast_mode ? 1 : 0,
      over_200k: d.exceeds_200k_tokens ? 1 : 0,
      published_at: d.published_at || 0,
    });
  } catch {}
}

console.log(`📦 ${rows.length} rows to seed into D1 ${DB_NAME}`);

// Batch insert via wrangler d1 execute
for (let i = 0; i < rows.length; i += BATCH_SIZE) {
  const batch = rows.slice(i, i + BATCH_SIZE);
  const stmts = batch.map((r) => {
    const vals = [
      esc(r.oracle), esc(r.machine), esc(r.model), esc(r.branch),
      esc(r.repo_owner), esc(r.repo_name), esc(r.session_id), esc(r.session_name),
      esc(r.short_dir), r.cost_usd, r.duration_ms, r.api_duration_ms,
      r.lines_added, r.lines_removed, r.context_used_pct, r.context_remaining_pct,
      r.context_window_size, r.rate_5h_pct, r.rate_7d_pct,
      esc(r.effort), esc(r.version), esc(r.federation),
      r.branch_dirty, r.fast_mode, r.over_200k, r.published_at,
    ].join(",");
    return `INSERT OR IGNORE INTO sessions (oracle,machine,model,branch,repo_owner,repo_name,session_id,session_name,short_dir,cost_usd,duration_ms,api_duration_ms,lines_added,lines_removed,context_used_pct,context_remaining_pct,context_window_size,rate_5h_pct,rate_7d_pct,effort,version,federation,branch_dirty,fast_mode,over_200k,published_at) VALUES (${vals});`;
  }).join("\n");

  const tmpFile = `/tmp/d1-seed-${i}.sql`;
  await Bun.write(tmpFile, stmts);

  const result = await $`wrangler d1 execute ${DB_NAME} --remote --file=${tmpFile} 2>&1`.text();
  const inserted = (result.match(/rows written/i) || [""])[0];
  console.log(`  batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(rows.length / BATCH_SIZE)}: ${batch.length} rows — ${inserted || "ok"}`);
}

console.log("✅ D1 seed complete");

function esc(s: string): string {
  return `'${(s || "").replace(/'/g, "''")}'`;
}
