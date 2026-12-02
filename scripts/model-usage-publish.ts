#!/usr/bin/env bun
/**
 * model-usage-publish.ts — per-model token usage (Fable, Opus, Sonnet, …) read
 * straight from Claude Code's own transcripts, pushed to argus.
 *
 * Source: every assistant line in ~/.claude/projects/**\/*.jsonl carries
 * message.model ("claude-fable-5") and message.usage. Claude Code writes one
 * line per content block with the same message.id + requestId, so lines are
 * de-duplicated on that pair.
 *
 * Incremental: transcripts grow to tens of GB, so each file is
 * read only from the byte offset where the last pass stopped. Per-file totals
 * live in a state file and are sent as ABSOLUTE values keyed (machine, src, day,
 * model), so re-sending is idempotent and a lost state file just means one
 * re-scan, never double counting.
 *
 * Codex: ~/.codex/sessions/**\/rollout-*.jsonl is read the same way. Each
 * `token_usage_record` is one model response (deduped on response_id); the model
 * comes from the latest `turn_context`. Older logs without those records fall back
 * to `token_count` events (counted only when the running total grows). The newest
 * `rate_limits` seen in any Codex log is posted as a usage probe for account
 * CODEX_ACCOUNT (default "codex"), so Codex gets its own row on the pace board.
 *
 * Runs forever; `--once` does one pass.
 * Env: ARGUS_URL (default http://127.0.0.1:8787), INGEST_TOKEN, MACHINE (default local),
 *      DAYS (backfill window for files not seen yet, default 8), INTERVAL_S (default 60),
 *      PROJECTS (default ~/.claude/projects), CODEX_SESSIONS (default ~/.codex/sessions, "" to skip),
 *      CODEX_ACCOUNT (default codex), STATE (default ~/.oracle/argus/model-usage-state.json).
 */
import { readdirSync, readFileSync, statSync, existsSync, mkdirSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { homedir } from "node:os";

const BASE = process.env.ARGUS_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.INGEST_TOKEN || "";
const MACHINE = process.env.MACHINE || "local";
const DAYS = Number(process.env.DAYS) || 8;
const INTERVAL = (Number(process.env.INTERVAL_S) || 60) * 1000;
const ROOT = process.env.PROJECTS || join(homedir(), ".claude/projects");
const CODEX_ROOT = process.env.CODEX_SESSIONS ?? join(homedir(), ".codex/sessions");
const CODEX_ACCOUNT = process.env.CODEX_ACCOUNT || "codex";
const STATE = process.env.STATE || join(homedir(), ".oracle/argus/model-usage-state.json");
const CHUNK = 32 * 1024 * 1024;

type Tot = [msgs: number, input: number, output: number, cacheCreate: number, cacheRead: number];
type RateLimit = { ts: number; pct5?: number; reset5?: number; pct7?: number; reset7?: number };
type FileState = {
  off: number; ino: number; sid: string; cwd?: string; recent: string[]; agg: Record<string, Tot>; dirty?: boolean;
  model?: string; hasRecords?: boolean; lastTotal?: number; rl?: RateLimit;   // codex only
};
type State = { files: Record<string, FileState>; codexPostedTs?: number };

const state: State = existsSync(STATE) ? await Bun.file(STATE).json().catch(() => ({ files: {} })) : { files: {} };

function* walk(dir: string): Generator<string> {
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith(".jsonl")) yield p;
  }
}

// Which account a session ran on: the CLAUDE_TOKEN_NAME its cwd's .envrc exports
// (direnv sets CLAUDE_CODE_OAUTH_TOKEN + CLAUDE_TOKEN_NAME per repo; the statusline
// reads the same name). Walks up from cwd; "" when no .envrc names one.
const acctCache = new Map<string, string>();
function accountFor(cwd?: string): string {
  if (!cwd) return "";
  if (acctCache.has(cwd)) return acctCache.get(cwd)!;
  let acct = "";
  for (let d = cwd; d && d !== "/"; d = dirname(d)) {
    try {
      const m = readFileSync(join(d, ".envrc"), "utf8").match(/^\s*export\s+CLAUDE_TOKEN_NAME=["']?([^"'\s#]+)/m);
      if (m) { acct = m[1]; break; }
    } catch {}
  }
  acctCache.set(cwd, acct);
  return acct;
}

const localDay = (ts: string) => new Date(ts).toLocaleDateString("sv-SE"); // YYYY-MM-DD, machine TZ

function eat(fs: FileState, line: string) {
  if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) return;
  let d: any;
  try { d = JSON.parse(line); } catch { return; }
  const m = d.message;
  if (!m?.model || !m.usage || m.model === "<synthetic>" || !d.timestamp) return;
  const key = `${m.id}|${d.requestId}`;
  if (fs.recent.includes(key)) return;
  fs.recent.push(key);
  if (fs.recent.length > 32) fs.recent.shift();
  if (d.sessionId) fs.sid = d.sessionId;
  if (d.cwd && d.cwd !== fs.cwd) { fs.cwd = d.cwd; fs.dirty = true; }
  const u = m.usage;
  const k = `${localDay(d.timestamp)}|${m.model}`;
  const t = (fs.agg[k] ||= [0, 0, 0, 0, 0]);
  t[0] += 1;
  t[1] += u.input_tokens || 0;
  t[2] += u.output_tokens || 0;
  t[3] += u.cache_creation_input_tokens || 0;
  t[4] += u.cache_read_input_tokens || 0;
  fs.dirty = true;
}

function add(fs: FileState, ts: string, model: string, input: number, output: number, cc: number, cr: number) {
  const t = (fs.agg[`${localDay(ts)}|${model}`] ||= [0, 0, 0, 0, 0]);
  t[0] += 1; t[1] += input; t[2] += output; t[3] += cc; t[4] += cr;
  fs.dirty = true;
}

// Codex usage reports cached tokens inside input_tokens; split them out so the
// columns mean the same thing as Claude's.
function addCodex(fs: FileState, ts: string, u: any) {
  const cached = u.cached_input_tokens || 0;
  add(fs, ts, fs.model || "codex-unknown", Math.max(0, (u.input_tokens || 0) - cached), u.output_tokens || 0,
      u.cache_write_input_tokens || 0, cached);
}

function eatCodex(fs: FileState, line: string) {
  if (!line.includes('"turn_context"') && !line.includes('"token_usage_record"')
      && !line.includes('"token_count"') && !line.includes('"session_meta"')) return;
  let d: any;
  try { d = JSON.parse(line); } catch { return; }
  const p = d.payload || {};
  if (d.type === "session_meta") {
    if (p.id) fs.sid = p.id;
    if (p.cwd && p.cwd !== fs.cwd) { fs.cwd = p.cwd; fs.dirty = true; }
  } else if (d.type === "turn_context") {
    if (p.model) fs.model = p.model;
    if (p.cwd && p.cwd !== fs.cwd) { fs.cwd = p.cwd; fs.dirty = true; }
  } else if (d.type === "token_usage_record" && p.usage && d.timestamp) {
    fs.hasRecords = true;
    const key = p.response_id || `${p.turn_id}|${d.timestamp}`;
    if (fs.recent.includes(key)) return;
    fs.recent.push(key);
    if (fs.recent.length > 32) fs.recent.shift();
    addCodex(fs, d.timestamp, p.usage);
  } else if (d.type === "event_msg" && p.type === "token_count") {
    const info = p.info;
    if (!fs.hasRecords && info?.last_token_usage && d.timestamp) {
      const total = info.total_token_usage?.total_tokens ?? 0;
      if (total > (fs.lastTotal ?? 0)) { fs.lastTotal = total; addCodex(fs, d.timestamp, info.last_token_usage); }
    }
    const rl = p.rate_limits;
    if (rl && d.timestamp) {
      const r: RateLimit = { ts: Date.parse(d.timestamp) };
      for (const w of [rl.primary, rl.secondary]) {
        if (!w || typeof w.used_percent !== "number") continue;
        if (w.window_minutes <= 360) { r.pct5 = w.used_percent; r.reset5 = w.resets_at; }
        else { r.pct7 = w.used_percent; r.reset7 = w.resets_at; }
      }
      fs.rl = r;
    }
  }
}

async function readFrom(path: string, fs: FileState, size: number, feed: (fs: FileState, line: string) => void) {
  const f = Bun.file(path);
  let chunk = CHUNK;
  while (fs.off < size) {
    const end = Math.min(size, fs.off + chunk);
    const buf = Buffer.from(await f.slice(fs.off, end).arrayBuffer());
    const nl = buf.lastIndexOf(10);
    if (nl < 0) {
      if (end >= size) return;           // trailing partial line: wait for the writer
      chunk *= 2; continue;              // one line longer than the chunk
    }
    for (const line of buf.subarray(0, nl).toString("utf8").split("\n")) if (line) feed(fs, line);
    fs.off += nl + 1;
    chunk = CHUNK;
  }
}

async function pass() {
  const t0 = Date.now();
  const cutoff = Date.now() - DAYS * 86400000;
  let scanned = 0, bytes = 0;
  const sources: [root: string, prefix: string, feed: typeof eat][] = [[ROOT, "", eat]];
  if (CODEX_ROOT && existsSync(CODEX_ROOT)) sources.push([CODEX_ROOT, "codex/", eatCodex]);
  for (const [root, prefix, feed] of sources) for (const path of walk(root)) {
    const src = prefix + relative(root, path);
    let st;
    try { st = statSync(path); } catch { continue; }
    let fs = state.files[src];
    if (!fs) {
      if (st.mtimeMs < cutoff) continue;
      fs = state.files[src] = { off: 0, ino: st.ino, sid: "", recent: [], agg: {} };
    }
    if (st.ino !== fs.ino || st.size < fs.off) {   // replaced or truncated: start over
      Object.assign(fs, { off: 0, ino: st.ino, recent: [], agg: {}, dirty: true, hasRecords: false, lastTotal: 0 });
    }
    if (st.size > fs.off) { const before = fs.off; await readFrom(path, fs, st.size, feed); bytes += fs.off - before; scanned++; }
  }

  const rows: any[] = [];
  for (const [src, fs] of Object.entries(state.files)) {
    if (!fs.dirty) continue;
    const codex = src.startsWith("codex/");
    const project = codex ? (fs.cwd ? fs.cwd.split("/").filter(Boolean).pop()! : "codex") : src.split("/")[0];
    const account = codex ? CODEX_ACCOUNT : accountFor(fs.cwd);
    for (const [k, t] of Object.entries(fs.agg)) {
      const [day, model] = k.split("|");
      rows.push({ src, session_id: fs.sid, project, account, day, model, msgs: t[0], input: t[1], output: t[2], cache_create: t[3], cache_read: t[4] });
    }
  }
  let ok = true;
  for (let i = 0; i < rows.length; i += 500) {
    const r = await fetch(`${BASE}/api/model-usage`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ machine: MACHINE, rows: rows.slice(i, i + 500) }),
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as any);
    if (!r.ok) { ok = false; console.error(`post → ${r.status} ${await r.text()}`); break; }
  }
  if (ok) for (const fs of Object.values(state.files)) delete fs.dirty;

  // newest Codex rate-limit snapshot -> a usage probe row (pace board)
  let rl: RateLimit | undefined;
  for (const [src, fs] of Object.entries(state.files))
    if (src.startsWith("codex/") && fs.rl && (!rl || fs.rl.ts > rl.ts)) rl = fs.rl;
  if (rl && Date.now() - rl.ts < 7 * 86400000 && rl.ts !== state.codexPostedTs) {
    const r = await fetch(`${BASE}/api/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify([{
        oracle: "usage-probe", machine: MACHINE, account: CODEX_ACCOUNT, model: "codex",
        session_id: `usage-${CODEX_ACCOUNT}`, published_at: rl.ts,
        rate_5h_pct: Math.round(rl.pct5 ?? 0), rate_5h_resets_at: rl.reset5 ?? 0,
        rate_7d_pct: Math.round(rl.pct7 ?? 0), rate_7d_resets_at: rl.reset7 ?? 0,
      }]),
    }).catch(() => null);
    if (r?.ok) state.codexPostedTs = rl.ts;
  }
  mkdirSync(dirname(STATE), { recursive: true });
  await Bun.write(STATE, JSON.stringify(state));
  const fable = rows.filter((r) => r.model.includes("fable")).reduce((a, r) => a + r.msgs, 0);
  const codexMsgs = rows.filter((r) => r.src.startsWith("codex/")).reduce((a, r) => a + r.msgs, 0);
  console.log(`${new Date().toISOString()} ${MACHINE}: read ${scanned} files ${(bytes / 1e6).toFixed(1)} MB, sent ${rows.length} rows (fable msgs ${fable}, codex msgs ${codexMsgs})${ok ? "" : " — POST FAILED, will resend"} in ${Date.now() - t0}ms`);
  if (!ok && process.argv.includes("--once")) process.exit(1);   // let the scheduler see the failure
}

if (!TOKEN) { console.error("INGEST_TOKEN is not set"); process.exit(1); }
if (process.argv.includes("--once")) await pass();
else for (;;) {
  const t0 = Date.now();
  await pass().catch((e) => console.error(String(e)));
  await Bun.sleep(Math.max(5000, INTERVAL - (Date.now() - t0)));
}
