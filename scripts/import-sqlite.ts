#!/usr/bin/env bun
/**
 * import-sqlite.ts — merge another Argus database into this one, so a new
 * install continues the history of an old one.
 *
 *   bun scripts/import-sqlite.ts <source.sqlite> [target.sqlite]
 *   (in docker: docker compose exec -T argus bun /app/scripts/import-sqlite.ts /data/import.sqlite)
 *
 * Every table the two databases share is copied over the columns they share.
 * sessions: INSERT OR IGNORE (unique on session_id + published_at), so running
 * it twice adds nothing. Tables keyed by machine/day (ccusage_*, model_usage,
 * display_map, transcript_pool, drift): INSERT OR REPLACE, so the source's
 * numbers win for the keys it has. api_keys is never imported.
 */
import { Database } from "bun:sqlite";

const [src, target = process.env.SQLITE_PATH || "/data/argus.sqlite"] = process.argv.slice(2);
if (!src) { console.error("usage: bun scripts/import-sqlite.ts <source.sqlite> [target.sqlite]"); process.exit(2); }

const db = new Database(target);
db.exec("PRAGMA busy_timeout = 10000;");
db.exec(`ATTACH DATABASE '${src.replace(/'/g, "''")}' AS src`);

const tables = (schema: string) =>
  (db.query(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as any[]).map((r) => r.name);
const cols = (schema: string, t: string) =>
  (db.query(`PRAGMA ${schema}.table_info('${t}')`).all() as any[]).map((c) => c.name);

const SKIP = new Set(["api_keys"]);
const report: string[] = [];
const run = db.transaction(() => {
  for (const t of tables("src")) {
    if (SKIP.has(t) || !tables("main").includes(t)) { report.push(`${t}: skipped`); continue; }
    const shared = cols("src", t).filter((c) => cols("main", t).includes(c) && !(t === "sessions" && c === "id"));
    const list = shared.map((c) => `"${c}"`).join(", ");
    const verb = t === "sessions" ? "INSERT OR IGNORE" : "INSERT OR REPLACE";
    const before = (db.query(`SELECT count(*) n FROM main."${t}"`).get() as any).n;
    db.exec(`${verb} INTO main."${t}" (${list}) SELECT ${list} FROM src."${t}"`);
    const after = (db.query(`SELECT count(*) n FROM main."${t}"`).get() as any).n;
    const inSrc = (db.query(`SELECT count(*) n FROM src."${t}"`).get() as any).n;
    report.push(`${t}: source ${inSrc}, target ${before} -> ${after}`);
  }
});
run();
db.exec("DETACH DATABASE src");
console.log(report.join("\n"));
