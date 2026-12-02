// Argus server — Elysia + bun:sqlite + Drizzle. SQL goes through a small
// D1-compatible shim (see src/db/index.ts) over bun:sqlite.
import { Elysia, t } from "elysia";
import { staticPlugin } from "@elysiajs/static";
import { cors } from "@elysiajs/cors";
import { d1, sqlite } from "./db";
import { handleMcp, frontmatter, type Skill } from "./mcp";
import { readdirSync } from "node:fs";
import crypto from "node:crypto";

const INGEST_TOKEN = process.env.INGEST_TOKEN || "";
if (INGEST_TOKEN.length < 16) {
  console.error("INGEST_TOKEN is missing or shorter than 16 characters. Set it in .env (openssl rand -hex 24).");
  process.exit(1);
}
const HELD_ACCOUNTS = process.env.HELD_ACCOUNTS; // comma-separated override

// ── write auth ──
// INGEST_TOKEN is the admin key: it can write and it can manage keys.
// Machines get their own keys (POST /api/keys) so one can be revoked without
// touching the others. Keys are random 32 bytes, so a plain SHA-256 at rest is
// enough (no slow hash needed: there is nothing to brute-force).
const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const bearer = (h?: string) => (h?.startsWith("Bearer ") ? h.slice(7).trim() : "");
const isAdmin = (h?: string) => {
  const t = bearer(h);
  return t.length > 0 && t.length === INGEST_TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(INGEST_TOKEN));
};
const lastUsed = new Map<number, number>();
function canWrite(h?: string): boolean {
  if (isAdmin(h)) return true;
  const t = bearer(h);
  if (!t.startsWith("ak_")) return false;
  const row: any = sqlite.query("SELECT id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL").get(sha256(t));
  if (!row) return false;
  const now = Date.now();
  if (now - (lastUsed.get(row.id) || 0) > 60_000) {          // write last_used at most once a minute
    lastUsed.set(row.id, now);
    sqlite.query("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now, row.id);
  }
  return true;
}
// Which rows feed the per-account usage windows. Default: every row that names an
// account (i.e. the statusline feed). USAGE_PROBE_ONLY=1 restricts it to rows a
// dedicated probe wrote (oracle = 'usage-probe').
const PROBE_ONLY = process.env.USAGE_PROBE_ONLY === "1";
const usageSrc = (alias = "") => PROBE_ONLY ? `${alias}oracle = 'usage-probe'` : `${alias}account != ''`;

// Flatten Claude Code's statusLine JSON into a sessions row (same mapping the
// Telegraf Starlark processor does on the MQTT path).
function fromStatusline(d: any) {
  const o = (x: any) => (x && typeof x === "object" ? x : {});
  const cost = o(d.cost), ctx = o(d.context_window), rl = o(d.rate_limits), fh = o(rl.five_hour), sd = o(rl.seven_day), repo = o(o(d.workspace).repo);
  return {
    oracle: d.oracle || "unknown", machine: d.machine || "unknown", model: o(d.model).id || "", branch: d.branch || "",
    repo_owner: repo.owner || "", repo_name: repo.name || "",
    session_id: d.session_id || "", session_name: d.session_name || "", short_dir: d.short_dir || "",
    cost_usd: Number(cost.total_cost_usd) || 0, duration_ms: Math.trunc(cost.total_duration_ms || 0),
    api_duration_ms: Math.trunc(cost.total_api_duration_ms || 0),
    lines_added: Math.trunc(cost.total_lines_added || 0), lines_removed: Math.trunc(cost.total_lines_removed || 0),
    context_used_pct: Math.trunc(ctx.used_percentage || 0), context_remaining_pct: Math.trunc(ctx.remaining_percentage || 0),
    context_window_size: Math.trunc(ctx.context_window_size || 0),
    rate_5h_pct: Math.trunc(fh.used_percentage || 0), rate_7d_pct: Math.trunc(sd.used_percentage || 0),
    rate_5h_resets_at: Math.trunc(fh.resets_at || 0), rate_7d_resets_at: Math.trunc(sd.resets_at || 0),
    effort: o(d.effort).level || "", version: d.version || "", federation: d.federation || "",
    branch_dirty: !!d.branch_dirty, fast_mode: !!d.fast_mode, over_200k: !!d.exceeds_200k_tokens,
    published_at: Math.trunc(d.published_at || Date.now()), account: d.account || "",
  };
}

// ── skills: every <SKILLS_DIR>/<name>/SKILL.md, read fresh (they are small) ──
const SKILLS_DIR = process.env.SKILLS_DIR || "../skills";
async function loadSkills(): Promise<Skill[]> {
  const out: Skill[] = [];
  let names: string[] = [];
  try { names = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch {}
  for (const n of names) {
    const f = Bun.file(`${SKILLS_DIR}/${n}/SKILL.md`);
    if (!(await f.exists())) continue;
    const text = await f.text(); const fm = frontmatter(text);
    out.push({ name: fm.name || n, description: fm.description || "", text });
  }
  return out;
}
// the address other machines should use: the Tailscale sidecar's HTTPS name when it
// is up, else whatever host this request came in on
async function publicUrl(request: Request): Promise<string> {
  try {
    const f = Bun.file("/ts-status/ts.json");
    if (await f.exists()) {
      const st: any = await f.json();
      const dns = String(st?.Self?.DNSName || "").replace(/\.$/, "");
      if (dns && st?.BackendState === "Running") return `https://${dns}`;
    }
  } catch {}
  return new URL(request.url).origin;
}

// ── live WS hub (replaces the Durable Object — single Bun process now, so a
// plain in-memory Set does what LiveHub's hibernatable DO did on the edge) ──
const liveSockets = new Set<any>();
function broadcast(payload: unknown) {
  const data = JSON.stringify(payload);
  for (const ws of liveSockets) { try { ws.send(data); } catch { liveSockets.delete(ws); } }
}

// Accounts we actually hold OAuth tokens for (pass claude/token-*). Dynamic
// from the vault via the fleet probe — same logic as the Worker's heldIn().
function heldIn(): string {
  const raw = HELD_ACCOUNTS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (raw && raw.length) return raw.map((a) => `'${a.replace(/'/g, "")}'`).join(", ");
  return `SELECT DISTINCT account FROM sessions
          WHERE ${usageSrc()} AND account NOT LIKE '#%'
            AND published_at > (strftime('%s','now') - 86400) * 1000`;
}

const app = new Elysia()
  .use(cors())
  // web/dist built frontend — was CF [assets]; served from disk now.
  // alwaysStatic:false = resolve files per request, so a rebuilt web/dist is served without a restart
  .use(staticPlugin({ assets: process.env.WEB_DIST || "../web/dist", prefix: "", indexHTML: true, alwaysStatic: false }))

  // Ingest. Accepts three shapes: flat rows, Telegraf {metrics:[...]}, or the raw
  // JSON Claude Code hands its statusLine command (contrib/statusline-publish.sh
  // POSTs that directly, so the default install needs no broker).
  .post("/api/ingest", async ({ headers, body, set }) => {
    if (!canWrite(headers.authorization)) { set.status = 401; return { error: "unauthorized" }; }
    const b: any = body;
    let rawRows: any[];
    if (b.metrics && Array.isArray(b.metrics)) rawRows = b.metrics.map((m: any) => ({ ...m.tags, ...m.fields }));
    else rawRows = Array.isArray(b) ? b : [b];
    const rows = rawRows.map((d) => (d && (typeof d.model === "object" || d.context_window || d.rate_limits || d.workspace) ? fromStatusline(d) : d));
    const stmts = rows.map((d: any) =>
      d1.prepare(`
        INSERT OR IGNORE INTO sessions (
          oracle, machine, model, branch, repo_owner, repo_name,
          session_id, session_name, short_dir, cost_usd, duration_ms,
          api_duration_ms, lines_added, lines_removed, context_used_pct,
          context_remaining_pct, context_window_size, rate_5h_pct, rate_7d_pct,
          effort, version, federation, branch_dirty, fast_mode, over_200k, published_at, account, rate_7d_resets_at,
          rate_5h_resets_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        d.oracle || "unknown", d.machine || "unknown", d.model || "",
        d.branch || "", d.repo_owner || "", d.repo_name || "",
        d.session_id || "", d.session_name || "", d.short_dir || "",
        d.cost_usd || 0, d.duration_ms || 0, d.api_duration_ms || 0,
        d.lines_added || 0, d.lines_removed || 0,
        d.context_used_pct ?? 0, d.context_remaining_pct ?? 0,
        d.context_window_size || 0, d.rate_5h_pct || 0, d.rate_7d_pct || 0,
        d.effort || "", d.version || "", d.federation || "",
        d.branch_dirty ? 1 : 0, d.fast_mode ? 1 : 0, d.over_200k ? 1 : 0,
        d.published_at || 0, d.account || "", d.rate_7d_resets_at || 0,
        d.rate_5h_resets_at || 0,
      )
    );
    let results;
    try { results = await d1.batch(stmts); }
    catch (err) { set.status = 503; return { error: `failed to ingest telemetry: ${err instanceof Error ? err.message : String(err)}` }; }

    broadcast({ type: "ingest", at: Date.now(), rows });

    const inserted = results.filter((r) => r.success).length;
    return { inserted, total: rows.length };
  })

  // ── MCP (Streamable HTTP, stateless; see src/mcp.ts) ──
  .post("/mcp", async ({ headers, body, set, request }) => {
    const auth = headers.authorization || "";
    const admin = isAdmin(auth), reader = admin || canWrite(auth);
    if (!reader) {
      set.status = 401;
      set.headers["www-authenticate"] = 'Bearer realm="argus"';
      return { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Authorization: Bearer <argus key> required" } };
    }
    const port = Number(process.env.PORT) || 8787;
    const out = await handleMcp(body, { base: `http://127.0.0.1:${port}`, auth, admin, reader, skills: await loadSkills(), publicUrl: await publicUrl(request) });
    if (out === null) { set.status = 202; return ""; }
    set.headers["content-type"] = "application/json";
    return out;
  })
  .get("/mcp", ({ set }) => { set.status = 405; set.headers["allow"] = "POST"; return "MCP endpoint: POST JSON-RPC here"; })

  // public, read-only: the skills as plain files (paste into any AI, or curl them).
  // {{ARGUS_URL}} is filled with this server's address; the key placeholder is left alone.
  .get("/skills", async ({ request }) => {
    const base = await publicUrl(request);
    return (await loadSkills()).map(({ name, description }) => ({ name, description, url: `${base}/skills/${name}/SKILL.md` }));
  })
  .get("/skills/:name/SKILL.md", async ({ params, set, request }) => {
    const sk = (await loadSkills()).find((x) => x.name === params.name);
    if (!sk) { set.status = 404; return "not found"; }
    set.headers["content-type"] = "text/markdown; charset=utf-8";
    return sk.text.replaceAll("{{ARGUS_URL}}", await publicUrl(request));
  })

  // public, read-only: the client scripts, so a machine can fetch them from Argus
  .get("/contrib/:file", ({ params, set }) => {
    const allowed = new Set(["statusline-publish.sh", "ccusage-inject.sh"]);
    if (!allowed.has(params.file)) { set.status = 404; return "not found"; }
    set.headers["content-type"] = "text/x-shellscript; charset=utf-8";
    return Bun.file(`${process.env.CONTRIB_DIR || "../contrib"}/${params.file}`);
  })

  // ── setup / provision page (admin) ──
  // What the Setup tab needs in one call: is the Tailscale sidecar logged in
  // (and if not, its login link), the URL machines should send to, and keys.
  .get("/api/setup", async ({ headers, set, request }) => {
    if (!isAdmin(headers.authorization)) { set.status = 401; return { error: "admin key required" }; }
    let tailscale: any = { enabled: false };
    try {
      const f = Bun.file("/ts-status/ts.json");
      if (await f.exists()) {
        const st: any = await f.json();
        const dns = String(st?.Self?.DNSName || "").replace(/\.$/, "");
        tailscale = {
          enabled: true,
          state: st?.BackendState || "unknown",                 // NeedsLogin | Starting | Running | Stopped
          auth_url: st?.AuthURL || null,                         // open it to approve this machine
          hostname: st?.Self?.HostName || null,
          url: dns && st?.BackendState === "Running" ? `https://${dns}` : null,
          tailnet: st?.CurrentTailnet?.Name || null,
          age_s: Math.round((Date.now() - f.lastModified) / 1000),
        };
      }
    } catch (e) { tailscale = { enabled: true, state: "unreadable", error: String(e).slice(0, 120) }; }
    const origin = new URL(request.url).origin;
    const stats: any = sqlite.query(`SELECT count(*) AS rows, count(DISTINCT session_id) AS sessions,
      count(DISTINCT machine) AS machines, max(published_at) AS last_row FROM sessions`).get();
    const keys = sqlite.query("SELECT id, name, prefix, created_at, last_used_at, revoked_at FROM api_keys ORDER BY id").all();
    return { ingest_url: tailscale.url || origin, origin, tailscale, stats, keys };
  })

  // ── key registration (admin = INGEST_TOKEN) ──
  // POST {name} -> {id, name, key}  (the key is returned once, never again)
  .post("/api/keys", ({ headers, body, set }) => {
    if (!isAdmin(headers.authorization)) { set.status = 401; return { error: "admin key required" }; }
    const name = String((body as any)?.name || "").trim().slice(0, 64);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) { set.status = 400; return { error: "name: letters, digits, . _ - only" }; }
    const key = "ak_" + crypto.randomBytes(32).toString("base64url");
    const r = sqlite.query("INSERT INTO api_keys (name, key_hash, prefix, created_at) VALUES (?, ?, ?, ?) RETURNING id")
      .get(name, sha256(key), key.slice(0, 9), Date.now()) as any;
    return { id: r.id, name, key, note: "store it now; argus keeps only its hash" };
  })
  .get("/api/keys", ({ headers, set }) => {
    if (!isAdmin(headers.authorization)) { set.status = 401; return { error: "admin key required" }; }
    return sqlite.query("SELECT id, name, prefix, created_at, last_used_at, revoked_at FROM api_keys ORDER BY id").all();
  })
  .delete("/api/keys/:id", ({ headers, params, set }) => {
    if (!isAdmin(headers.authorization)) { set.status = 401; return { error: "admin key required" }; }
    const r = sqlite.query("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(Date.now(), Number(params.id));
    if (!r.changes) { set.status = 404; return { error: "no active key with that id" }; }
    return { ok: true, revoked: Number(params.id) };
  })

  // API: live sessions (latest per session_id)
  .get("/api/live", () => {
    const { results } = d1.prepare(`
      SELECT *, MAX(created_at) as latest_ts
      FROM sessions WHERE oracle NOT IN ('usage-probe', 'probe-cwd') GROUP BY session_id
      ORDER BY latest_ts DESC LIMIT 100
    `).all();
    const probe = d1.prepare(`
      SELECT *, (SELECT COUNT(DISTINCT session_id) FROM sessions
                 WHERE oracle = 'probe-cwd' AND published_at > ?) AS probe_group
      FROM sessions WHERE oracle = 'probe-cwd'
      ORDER BY published_at DESC LIMIT 1
    `).bind(Date.now() - 3600 * 1000).all();
    const rows = results as any[];
    if (probe.results?.length) {
      rows.push(probe.results[0]);
      rows.sort((a, b) => (b.published_at || 0) - (a.published_at || 0));
    }
    return rows;
  })

  // API: board-tile — combined, CORS, no-secrets payload for external embedders
  .get("/api/board-tile", ({ query, set }) => {
    const hours = Math.min(Math.max(Number(query.window_h) || 6, 1), 168);
    const since = Date.now() - hours * 3600 * 1000;
    const oraclesR = d1.prepare(
      `SELECT s.oracle, s.model, s.account, s.machine, s.published_at, s.rate_5h_pct, s.rate_7d_pct
       FROM sessions s
       JOIN (SELECT oracle, MAX(published_at) AS mx FROM sessions
             WHERE oracle NOT IN ('usage-probe','probe-cwd') AND oracle != ''
               AND published_at > ? GROUP BY oracle) l
         ON s.oracle = l.oracle AND s.published_at = l.mx
       ORDER BY s.published_at DESC`
    ).bind(since).all();
    const usageR = d1.prepare(
      `SELECT account, rate_5h_pct, rate_5h_resets_at, rate_7d_pct, rate_7d_resets_at, published_at AS last_seen
       FROM (SELECT account, rate_5h_pct, rate_5h_resets_at, rate_7d_pct, rate_7d_resets_at, published_at,
               ROW_NUMBER() OVER (PARTITION BY account ORDER BY published_at DESC) AS rn
             FROM sessions WHERE account IN (${heldIn()}) AND ${usageSrc()}
               AND (rate_5h_resets_at > 0 OR rate_7d_resets_at > 0)) WHERE rn = 1
       ORDER BY account`
    ).all();
    const hostsR = d1.prepare(
      `SELECT machine, tokens, messages, burn_per_hr, resets_at, updated_at FROM transcript_pool`
    ).all();
    const oracles = (oraclesR.results as any[]).map((r) => ({
      oracle: r.oracle, model: r.model || null, account: r.account || null, machine: r.machine || null,
      rate_5h_pct: r.rate_5h_pct ?? null, rate_7d_pct: r.rate_7d_pct ?? null, updated_at: r.published_at,
    }));
    const perHost: Record<string, { machine: string; oracles: number }> = {};
    for (const o of oracles) {
      const m = o.machine || "?";
      (perHost[m] ||= { machine: m, oracles: 0 }).oracles++;
    }
    const hosts = (hostsR.results as any[]).map((h) => ({
      machine: h.machine, oracles: perHost[h.machine]?.oracles ?? 0,
      tokens: h.tokens, messages: h.messages, burn_per_hr: h.burn_per_hr,
      resets_at: h.resets_at, updated_at: h.updated_at,
    }));
    for (const m of Object.keys(perHost)) if (!hosts.some((h) => h.machine === m))
      hosts.push({ machine: m, oracles: perHost[m].oracles, tokens: null, messages: null, burn_per_hr: null, resets_at: null, updated_at: null });
    set.headers["access-control-allow-origin"] = "*";
    set.headers["cache-control"] = "no-store";
    return { updated_at: Date.now(), window_h: hours, hosts, accounts: usageR.results, oracles };
  })

  // API: oracle → {model, account} directory + activity streak
  .get("/api/oracles", ({ query, set }) => {
    const hours = Math.min(Math.max(Number(query.window_h) || 6, 1), 168);
    const since = Date.now() - hours * 3600 * 1000;
    const latestR = d1.prepare(
      `SELECT s.oracle, s.model, s.account, s.machine, s.published_at,
              s.rate_5h_pct, s.rate_7d_pct, s.session_id
       FROM sessions s
       JOIN (SELECT oracle, MAX(published_at) AS mx FROM sessions
             WHERE oracle NOT IN ('usage-probe','probe-cwd') AND oracle != ''
               AND published_at > ? GROUP BY oracle) l
         ON s.oracle = l.oracle AND s.published_at = l.mx
       ORDER BY s.published_at DESC`
    ).bind(since).all();
    const GAP = 15 * 60 * 1000;
    const streakSince = Date.now() - 12 * 3600 * 1000;
    const streakR = d1.prepare(
      `SELECT session_id, published_at FROM sessions
       WHERE published_at > ? AND session_id != '' AND oracle NOT IN ('usage-probe','probe-cwd')
       ORDER BY session_id, published_at`
    ).bind(streakSince).all();
    const streakBy: Record<string, number> = {};
    {
      let cur = "", ts: number[] = [];
      const flush = () => {
        if (!cur || !ts.length) return;
        const last = ts[ts.length - 1];
        let start = last;
        for (let i = ts.length - 1; i > 0; i--) { if (ts[i] - ts[i - 1] <= GAP) start = ts[i - 1]; else break; }
        streakBy[cur] = last - start;
      };
      for (const r of streakR.results as any[]) {
        if (r.session_id !== cur) { flush(); cur = r.session_id; ts = []; }
        ts.push(r.published_at);
      }
      flush();
    }
    const oracles = (latestR.results as any[]).map((r) => ({
      oracle: r.oracle, model: r.model || null, account: r.account || null, machine: r.machine || null,
      rate_5h_pct: r.rate_5h_pct ?? null, rate_7d_pct: r.rate_7d_pct ?? null, updated_at: r.published_at,
      last_active_ts: r.published_at, active_streak_ms: streakBy[r.session_id] ?? 0,
    }));
    set.headers["cache-control"] = "no-store";
    return { updated_at: Date.now(), count: oracles.length, oracles };
  })

  // API: continuous active run per session
  .get("/api/active-runs", () => {
    const GAP = 15 * 60 * 1000;
    const since = Date.now() - 12 * 3600 * 1000;
    const { results } = d1.prepare(
      `SELECT session_id, published_at FROM sessions
       WHERE published_at > ? AND session_id != '' AND oracle != 'usage-probe'
       ORDER BY session_id, published_at`
    ).bind(since).all();
    const runs: Record<string, { streak_ms: number; last_seen: number; samples: number }> = {};
    let cur = "", ts: number[] = [];
    const flush = () => {
      if (!cur || !ts.length) return;
      const last = ts[ts.length - 1];
      let start = last;
      for (let i = ts.length - 1; i > 0; i--) { if (ts[i] - ts[i - 1] <= GAP) start = ts[i - 1]; else break; }
      runs[cur] = { streak_ms: last - start, last_seen: last, samples: ts.length };
    };
    for (const r of results as any[]) {
      if (r.session_id !== cur) { flush(); cur = r.session_id; ts = []; }
      ts.push(r.published_at);
    }
    flush();
    return runs;
  })

  // API: push oracle→display map for a machine (from yabai)
  .post("/api/display-map", async ({ headers, body, set }) => {
    if (!canWrite(headers.authorization)) { set.status = 401; return { error: "unauthorized" }; }
    const { machine, map } = body as any;
    if (!machine || !Array.isArray(map)) { set.status = 400; return { error: "expected {machine, map:[{oracle,display}]}" }; }
    const now = Date.now();
    const stmts = [d1.prepare("DELETE FROM display_map WHERE machine = ?").bind(machine)];
    for (const m of map as any[]) {
      if (!m?.oracle) continue;
      stmts.push(d1.prepare(
        "INSERT INTO display_map (machine, oracle, display, updated_at) VALUES (?, ?, ?, ?)"
      ).bind(machine, String(m.oracle), Number(m.display) || 0, now));
    }
    await d1.batch(stmts);
    return { ok: true, machine, count: stmts.length - 1 };
  })

  // API: assigned-vs-running drift snapshot
  .post("/api/drift-ingest", async ({ headers, body, set }) => {
    if (!canWrite(headers.authorization)) { set.status = 401; return { error: "unauthorized" }; }
    const { machine, rows } = body as any;
    if (!machine || !Array.isArray(rows)) { set.status = 400; return { error: "expected {machine, rows:[{pid,cwd,assigned,running,org,started}]}" }; }
    const now = Date.now();
    const stmts = [d1.prepare("DELETE FROM drift WHERE machine = ?").bind(machine)];
    for (const r of rows as any[]) {
      if (!r?.pid) continue;
      stmts.push(d1.prepare(
        "INSERT INTO drift (machine, pid, cwd, assigned, running, org, started, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(machine, Number(r.pid), String(r.cwd || ""), String(r.assigned || ""), String(r.running || ""), String(r.org || ""), String(r.started || ""), now));
    }
    await d1.batch(stmts);
    return { ok: true, machine, count: stmts.length - 1 };
  })
  .get("/api/drift", ({ set }) => {
    const now = Date.now();
    const { results } = d1.prepare(
      "SELECT machine, pid, cwd, assigned, running, org, updated_at FROM drift WHERE updated_at > ? ORDER BY updated_at DESC, machine"
    ).bind(now - 90 * 1000).all();
    const drifted = (results as any[]).map((r) => {
      const parts = String(r.cwd || "").split("/").filter(Boolean);
      return {
        machine: r.machine, pid: r.pid,
        session: parts.slice(-2).join("/") || parts.slice(-1)[0] || String(r.pid),
        assigned: r.assigned, running: r.running, org: r.org,
        age_s: Math.floor((now - r.updated_at) / 1000),
      };
    });
    set.headers["cache-control"] = "no-store";
    return { updated_at: now, count: drifted.length, drifted };
  })

  // API: pooled real token usage per machine
  .post("/api/transcript-pool", async ({ headers, body, set }) => {
    if (!canWrite(headers.authorization)) { set.status = 401; return { error: "unauthorized" }; }
    const d = body as any;
    if (!d?.machine) { set.status = 400; return { error: "machine required" }; }
    d1.prepare(`
      INSERT INTO transcript_pool (machine, tokens, messages, burn_per_hr, resets_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine) DO UPDATE SET tokens=excluded.tokens, messages=excluded.messages,
        burn_per_hr=excluded.burn_per_hr, resets_at=excluded.resets_at, updated_at=excluded.updated_at
    `).bind(d.machine, d.tokens || 0, d.messages || 0, d.burn_per_hr || 0, d.resets_at || 0, Date.now()).run();
    return { ok: true };
  })
  .get("/api/transcript-pool", () => d1.prepare("SELECT * FROM transcript_pool ORDER BY machine").all().results)

  // API: ccusage — local transcript cost per machine, pushed by contrib/ccusage-inject.sh.
  // Body: { machine, daily: ccusage `daily --json`.daily[], block: ccusage `blocks --active --json`.blocks[0] | null }
  .post("/api/ccusage", async ({ headers, body, set }) => {
    if (!canWrite(headers.authorization)) { set.status = 401; return { error: "unauthorized" }; }
    const { machine, daily, block } = body as any;
    if (!machine || !Array.isArray(daily)) { set.status = 400; return { error: "expected {machine, daily:[...], block?}" }; }
    const now = Date.now();
    const stmts = daily.filter((d: any) => d?.period || d?.date).map((d: any) => d1.prepare(`
      INSERT INTO ccusage_daily (machine, day, cost_usd, total_tokens, models, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine, day) DO UPDATE SET cost_usd=excluded.cost_usd, total_tokens=excluded.total_tokens,
        models=excluded.models, updated_at=excluded.updated_at
    `).bind(machine, String(d.period || d.date), Number(d.totalCost) || 0, Number(d.totalTokens) || 0,
            Array.isArray(d.modelsUsed) ? d.modelsUsed.join(",") : "", now));
    // per-agent rows (ccusage daily --by-agent): the day's "all" row + one per agent
    const agentSql = `
      INSERT INTO ccusage_agent (machine, day, agent, input_tokens, output_tokens, cache_create, cache_read, total_tokens, cost_usd, models, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine, day, agent) DO UPDATE SET input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
        cache_create=excluded.cache_create, cache_read=excluded.cache_read, total_tokens=excluded.total_tokens,
        cost_usd=excluded.cost_usd, models=excluded.models, updated_at=excluded.updated_at`;
    const agentRow = (day: string, a: any, name: string) => d1.prepare(agentSql).bind(
      machine, day, name, Number(a.inputTokens) || 0, Number(a.outputTokens) || 0, Number(a.cacheCreationTokens) || 0,
      Number(a.cacheReadTokens) || 0, Number(a.totalTokens) || 0, Number(a.totalCost) || 0,
      Array.isArray(a.modelsUsed) ? a.modelsUsed.join(",") : "", now);
    const agentStmts: ReturnType<typeof d1.prepare>[] = [];
    for (const d of daily as any[]) {
      const day = String(d?.period || d?.date || "");
      if (!day) continue;
      agentStmts.push(agentRow(day, d, "all"));
      for (const a of Array.isArray(d.agents) ? d.agents : []) if (a?.agent) agentStmts.push(agentRow(day, a, String(a.agent)));
    }
    if (block) {
      stmts.push(d1.prepare(`
        INSERT INTO ccusage_block (machine, start_at, end_at, cost_usd, total_tokens, cost_per_hr, tokens_per_min, proj_cost_usd, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(machine) DO UPDATE SET start_at=excluded.start_at, end_at=excluded.end_at, cost_usd=excluded.cost_usd,
          total_tokens=excluded.total_tokens, cost_per_hr=excluded.cost_per_hr, tokens_per_min=excluded.tokens_per_min,
          proj_cost_usd=excluded.proj_cost_usd, updated_at=excluded.updated_at
      `).bind(machine, Date.parse(block.startTime) || 0, Date.parse(block.endTime) || 0, Number(block.costUSD) || 0,
              Number(block.totalTokens) || 0, Number(block.burnRate?.costPerHour) || 0,
              Number(block.burnRate?.tokensPerMinute) || 0, Number(block.projection?.totalCost) || 0, now));
    }
    await d1.batch([...stmts, ...agentStmts]);
    return { ok: true, machine, days: stmts.length - (block ? 1 : 0), agent_rows: agentStmts.length, block: !!block };
  })
  // API: model usage — per-model tokens from Claude Code transcripts (scripts/model-usage-publish.ts).
  // Body: { machine, rows: [{src, session_id, project, day, model, msgs, input, output, cache_create, cache_read}] }
  .post("/api/model-usage", async ({ headers, body, set }) => {
    if (!canWrite(headers.authorization)) { set.status = 401; return { error: "unauthorized" }; }
    const { machine, rows } = body as any;
    if (!machine || !Array.isArray(rows)) { set.status = 400; return { error: "expected {machine, rows:[...]}" }; }
    const now = Date.now();
    const sql = `
      INSERT INTO model_usage (machine, src, session_id, project, account, day, model, msgs, input_tokens, output_tokens, cache_create, cache_read, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine, src, day, model) DO UPDATE SET session_id=excluded.session_id, project=excluded.project, account=excluded.account,
        msgs=excluded.msgs, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
        cache_create=excluded.cache_create, cache_read=excluded.cache_read, updated_at=excluded.updated_at`;
    const stmts = rows.filter((r: any) => r?.src && r?.day && r?.model).map((r: any) => d1.prepare(sql).bind(
      machine, String(r.src), String(r.session_id || ""), String(r.project || ""), String(r.account || ""), String(r.day), String(r.model),
      Number(r.msgs) || 0, Number(r.input) || 0, Number(r.output) || 0, Number(r.cache_create) || 0, Number(r.cache_read) || 0, now));
    if (stmts.length) await d1.batch(stmts);
    return { ok: true, rows: stmts.length };
  })
  // GET ?days=N → rows grouped by (day, model, account, oracle). account = the publisher's
  // CLAUDE_TOKEN_NAME lookup from the session's cwd, else the statusline telemetry for that
  // session_id, else "".
  .get("/api/model-usage", ({ query, set }) => {
    const days = Math.min(Math.max(Number(query.days) || 7, 1), 400);
    const since = new Date(Date.now() - (days - 1) * 86400000).toLocaleDateString("sv-SE");
    const rows = d1.prepare(`
      WITH acct AS (
        SELECT session_id, MAX(CASE WHEN account NOT LIKE '#%' THEN account ELSE '' END) AS account, MAX(oracle) AS oracle
        FROM sessions WHERE session_id IS NOT NULL GROUP BY session_id
      )
      SELECT m.day, m.model, COALESCE(NULLIF(m.account, ''), a.account, '') AS acct, COALESCE(a.oracle, m.project) AS oracle,
        SUM(m.msgs) AS msgs, SUM(m.input_tokens) AS input, SUM(m.output_tokens) AS output,
        SUM(m.cache_create) AS cache_create, SUM(m.cache_read) AS cache_read, MAX(m.updated_at) AS updated_at
      FROM model_usage m LEFT JOIN acct a ON a.session_id = m.session_id
      WHERE m.day >= ?
      GROUP BY m.day, m.model, acct, oracle
      ORDER BY m.day DESC
    `).bind(since).all().results.map(({ acct, ...r }: any) => ({ ...r, account: acct }));
    set.headers["cache-control"] = "no-store";
    return { since, days, rows };
  })
  .get("/api/ccusage", ({ query, set }) => {
    const days = Math.min(Math.max(Number(query.days) || 30, 1), 400);
    const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
    const daily = d1.prepare(
      "SELECT machine, day, cost_usd, total_tokens, updated_at FROM ccusage_daily WHERE day >= ? ORDER BY day, machine"
    ).bind(since).all().results as any[];
    const per: Record<string, { cost_usd: number; total_tokens: number; today_usd: number }> = {};
    const today = new Date().toISOString().slice(0, 10);
    for (const r of daily) {
      const m = (per[r.machine] ||= { cost_usd: 0, total_tokens: 0, today_usd: 0 });
      m.cost_usd += r.cost_usd; m.total_tokens += r.total_tokens;
      if (r.day === today) m.today_usd += r.cost_usd;
    }
    const allTime = d1.prepare(
      "SELECT ROUND(SUM(cost_usd), 2) AS usd, MIN(day) AS first_day, COUNT(*) AS days FROM ccusage_daily"
    ).first<{ usd: number; first_day: string; days: number }>();
    const blocks = d1.prepare("SELECT * FROM ccusage_block ORDER BY machine").all().results;
    const total = Object.values(per).reduce((a, b) => a + b.cost_usd, 0);
    set.headers["cache-control"] = "no-store";
    return { since, days, total_usd: Math.round(total * 100) / 100, machines: per, blocks, daily,
             all_time: { usd: allTime?.usd ?? 0, first_day: allTime?.first_day ?? null, days: allTime?.days ?? 0 } };
  })

  // API: the "npx ccusage daily --by-agent" table. ?days=N (default 14) or ?days=all.
  // Rows ascending by day like ccusage; total = sum of the range's "all" rows;
  // all_time = sum over every stored day (= ccusage's Total with no --since).
  .get("/api/ccusage/table", ({ query, set }) => {
    const all = String(query.days || "") === "all";
    const n = Math.min(Math.max(Number(query.days) || 14, 1), 4000);
    const since = all ? "0000-00-00" : new Date(Date.now() - (n - 1) * 86400000).toISOString().slice(0, 10);
    const machine = query.machine ? String(query.machine) : null;
    const mw = machine ? " AND machine = ?" : "";
    const mp = machine ? [machine] : [];
    const rows = d1.prepare(`
      SELECT day, agent, GROUP_CONCAT(DISTINCT models) AS models,
        SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
        SUM(cache_create) AS cache_create, SUM(cache_read) AS cache_read,
        SUM(total_tokens) AS total_tokens, SUM(cost_usd) AS cost_usd
      FROM ccusage_agent WHERE day >= ?${mw}
      GROUP BY day, agent ORDER BY day, CASE agent WHEN 'all' THEN 0 ELSE 1 END, agent
    `).bind(since, ...mp).all().results as any[];
    const sum = (sql: string, ...b: any[]) => d1.prepare(sql).bind(...b).first<any>();
    const totSql = `SELECT SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cache_create) AS cache_create, SUM(cache_read) AS cache_read, SUM(total_tokens) AS total_tokens,
      SUM(cost_usd) AS cost_usd, MIN(day) AS first_day, MAX(day) AS last_day, COUNT(DISTINCT day) AS days
      FROM ccusage_agent WHERE agent = 'all'`;
    const total = sum(`${totSql} AND day >= ?${mw}`, since, ...mp);
    const allTime = sum(`${totSql}${mw}`, ...mp);
    const machines = d1.prepare("SELECT machine, MAX(updated_at) AS updated_at FROM ccusage_agent GROUP BY machine").all().results;
    for (const r of rows) r.models = [...new Set(String(r.models || "").split(",").filter(Boolean))];
    set.headers["cache-control"] = "no-store";
    return { since: all ? null : since, rows, total, all_time: allTime, machines };
  })

  // API: usage sparkline
  .get("/api/usage-sparkline", ({ query }) => {
    const days = Math.min(Math.max(Number(query.days) || 14, 1), 30);
    const bucket = days <= 2 ? 600000 : 7200000;
    const since = Date.now() - days * 24 * 3600 * 1000;
    const ms5 = `(CASE WHEN rate_5h_resets_at > 1000000000000 THEN rate_5h_resets_at ELSE rate_5h_resets_at * 1000 END)`;
    const ms7 = `(CASE WHEN rate_7d_resets_at > 1000000000000 THEN rate_7d_resets_at ELSE rate_7d_resets_at * 1000 END)`;
    const { results } = d1.prepare(`
      SELECT account,
        (published_at / ${bucket}) * ${bucket} AS bucket,
        MAX(CASE WHEN rate_5h_resets_at > 0 AND ${ms5} > published_at THEN rate_5h_pct END) AS r5,
        MAX(CASE WHEN rate_7d_resets_at > 0 AND ${ms7} > published_at THEN rate_7d_pct END) AS r7
      FROM sessions
      WHERE published_at > ? AND account IN (${heldIn()}) AND ${usageSrc()}
      GROUP BY account, bucket ORDER BY account, bucket
    `).bind(since).all();
    const out: Record<string, { t: number; r5: number; r7: number }[]> = {};
    for (const r of results as any[]) (out[r.account] ||= []).push({ t: r.bucket, r5: r.r5, r7: r.r7 });
    return out;
  })

  // API: optional proxy of an external "what is on screen now" feed (ACTIVITY_URL).
  .get("/api/activity", async ({ set }) => {
    const url = process.env.ACTIVITY_URL;
    if (!url) { set.status = 404; return { error: "ACTIVITY_URL not set" }; }
    try {
      const r = await fetch(url);
      if (!r.ok) { set.status = 502; return { error: "upstream" }; }
      const d: any = await r.json();
      const safeTitle = (t: any) => typeof t === "string" && /^[a-z0-9][a-z0-9-]{0,30}$/.test(t.trim()) ? t.trim() : "";
      if (d?.current && typeof d.current === "object") d.current.title = safeTitle(d.current.title);
      if (Array.isArray(d?.recent)) for (const s of d.recent) if (s) s.title = safeTitle(s.title);
      set.headers["cache-control"] = "no-store";
      return d;
    } catch { set.status = 502; return { error: "unreachable" }; }
  })

  .get("/api/display-map", () =>
    d1.prepare("SELECT machine, oracle, display, updated_at FROM display_map ORDER BY machine, display").all().results)

  // API: history with filters
  .get("/api/history", ({ query }) => {
    const limit = Math.min(parseInt(String(query.limit || "200")), 1000);
    const offset = parseInt(String(query.offset || "0"));
    let where = "WHERE 1=1";
    const params: any[] = [];
    if (query.oracle) { where += " AND oracle = ?"; params.push(query.oracle); }
    if (query.machine) { where += " AND machine = ?"; params.push(query.machine); }
    if (query.model) { where += " AND model = ?"; params.push(query.model); }

    const { results: rows } = d1.prepare(
      `SELECT * FROM sessions ${where} ORDER BY published_at DESC LIMIT ? OFFSET ?`
    ).bind(...params, limit, offset).all();
    const total = d1.prepare(`SELECT COUNT(*) as total FROM sessions ${where}`).bind(...params).first<{ total: number }>()!.total;
    return { rows, total, limit, offset };
  })

  // API: stats
  .get("/api/stats", () => {
    const { results: oracles } = d1.prepare(`
      SELECT oracle, machine, model,
        COUNT(*) as data_points, COUNT(DISTINCT session_id) as sessions,
        ROUND(MAX(cost_usd), 2) as max_cost, MAX(context_used_pct) as max_context_pct,
        MAX(rate_5h_pct) as max_rate_5h, MAX(rate_7d_pct) as max_rate_7d,
        MAX(lines_added) as max_lines_added, MAX(created_at) as last_seen
      FROM sessions WHERE oracle != 'usage-probe' GROUP BY oracle, machine ORDER BY last_seen DESC
    `).all();
    const totals = d1.prepare(`
      SELECT COUNT(DISTINCT session_id) as sessions, COUNT(DISTINCT oracle) as oracles,
        COUNT(DISTINCT machine) as machines, COUNT(*) as data_points,
        ROUND((SELECT SUM(mc) FROM (SELECT MAX(cost_usd) as mc FROM sessions WHERE oracle != 'usage-probe' GROUP BY session_id)), 2) as total_cost,
        MIN(CASE WHEN published_at > 0 THEN published_at END) as earliest_at, MAX(published_at) as latest_at
      FROM sessions WHERE oracle != 'usage-probe'
    `).first();
    return { oracles, totals };
  })

  .get("/api/filters", () => ({
    oracles: d1.prepare("SELECT DISTINCT oracle FROM sessions ORDER BY oracle").all().results,
    machines: d1.prepare("SELECT DISTINCT machine FROM sessions ORDER BY machine").all().results,
    models: d1.prepare("SELECT DISTINCT model FROM sessions WHERE model != '' ORDER BY model").all().results,
  }))

  .get("/api/model-changes", ({ set }) => {
    try {
      const { results } = d1.prepare(`
        WITH ordered AS (
          SELECT session_id, oracle, model, cost_usd, published_at,
            LAG(model) OVER (PARTITION BY session_id ORDER BY published_at) as prev_model
          FROM sessions WHERE model != ''
        )
        SELECT session_id, oracle, prev_model as from_model, model as to_model, published_at as changed_at, cost_usd
        FROM ordered WHERE prev_model IS NOT NULL AND prev_model != model
        ORDER BY changed_at DESC LIMIT 100
      `).all();
      return results;
    } catch (err) {
      set.status = 503;
      return { error: `failed to compute model changes: ${err instanceof Error ? err.message : String(err)}` };
    }
  })

  .get("/api/account-history", ({ query }) => {
    let where = "WHERE account != '' AND rate_7d_pct > 0 AND account NOT IN ('ddd', 'ting-ting') AND account NOT LIKE '#%'";
    const params: any[] = [];
    if (query.account) { where += " AND account = ?"; params.push(query.account); }
    return d1.prepare(`
      SELECT account, oracle, model, session_id, cost_usd, rate_5h_pct, rate_7d_pct,
        rate_7d_resets_at, context_used_pct, lines_added, lines_removed, effort, published_at
      FROM sessions ${where} ORDER BY published_at DESC LIMIT 1000
    `).bind(...params).all().results;
  })

  .get("/api/account-summary", () => d1.prepare(`
    SELECT account,
      COUNT(DISTINCT session_id) as sessions, COUNT(DISTINCT oracle) as oracles,
      ROUND((SELECT SUM(mc) FROM (SELECT MAX(cost_usd) as mc FROM sessions s2 WHERE s2.account = s1.account GROUP BY session_id)), 2) as total_cost,
      (SELECT rate_7d_pct FROM sessions sx WHERE sx.account = s1.account AND sx.rate_7d_resets_at > 0
        AND (CASE WHEN sx.rate_7d_resets_at > 1000000000000 THEN sx.rate_7d_resets_at ELSE sx.rate_7d_resets_at * 1000 END) > sx.published_at
        ORDER BY sx.published_at DESC LIMIT 1) as max_rate_7d,
      (SELECT rate_5h_pct FROM sessions sy WHERE sy.account = s1.account AND sy.rate_5h_resets_at > 0
        AND (CASE WHEN sy.rate_5h_resets_at > 1000000000000 THEN sy.rate_5h_resets_at ELSE sy.rate_5h_resets_at * 1000 END) > sy.published_at
        ORDER BY sy.published_at DESC LIMIT 1) as max_rate_5h,
      (SELECT rate_7d_resets_at FROM sessions sz WHERE sz.account = s1.account AND sz.rate_7d_resets_at > 0
        AND (CASE WHEN sz.rate_7d_resets_at > 1000000000000 THEN sz.rate_7d_resets_at ELSE sz.rate_7d_resets_at * 1000 END) > sz.published_at
        ORDER BY sz.published_at DESC LIMIT 1) as next_reset,
      MAX(published_at) as last_seen, GROUP_CONCAT(DISTINCT model) as models_used
    FROM sessions s1 WHERE account IN (${heldIn()}) GROUP BY account ORDER BY last_seen DESC
  `).all().results)

  // account-usage: PROBE-ONLY SOURCE (kills organic-render drift poison at the
  // architecture level — unchanged behavior from the Worker, see original comment)
  .get("/api/account-usage", () => {
    const now = Date.now();
    const ms = (col: string) => `(CASE WHEN x.${col} > 1000000000000 THEN x.${col} ELSE x.${col} * 1000 END)`;
    const cur = (col: string) => `${usageSrc("x.")} AND x.${col} > 0 AND ${ms(col)} > x.published_at AND ${ms(col)} > ${now}`;
    // Every Claude Code session reports the rate limits from ITS OWN last API
    // response, so an idle session keeps re-publishing an old, lower number and
    // the newest write flips between sessions (seen: 87 / 83 / 62 / 58 within one
    // minute for a single account). Inside one window usage only rises, so take the
    // latest window (furthest reset), then the HIGHEST value seen in it.
    const pctOf: Record<string, string> = { rate_5h_resets_at: "rate_5h_pct", rate_7d_resets_at: "rate_7d_pct" };
    const pick = (val: string, col: string) =>
      `(SELECT x.${val} FROM sessions x WHERE x.account = s.account AND ${cur(col)} ORDER BY ${ms(col)} DESC, x.${pctOf[col]} DESC, x.published_at DESC LIMIT 1)`;
    return d1.prepare(`
      SELECT s.account,
        COALESCE(${pick("rate_5h_pct", "rate_5h_resets_at")}, 0) AS rate_5h_pct,
        COALESCE(${pick("rate_5h_resets_at", "rate_5h_resets_at")}, 0) AS rate_5h_resets_at,
        COALESCE(${pick("rate_7d_pct", "rate_7d_resets_at")}, 0) AS rate_7d_pct,
        COALESCE(${pick("rate_7d_resets_at", "rate_7d_resets_at")}, 0) AS rate_7d_resets_at,
        MAX(s.published_at) AS last_seen,
        (SELECT x.model FROM sessions x WHERE x.account = s.account ORDER BY x.published_at DESC LIMIT 1) AS model
      FROM sessions s WHERE s.account IN (${heldIn()}) GROUP BY s.account ORDER BY s.account
    `).all().results;
  })

  .get("/api/account-velocity", () => {
    const DAY = 86400_000, WEEK = 7 * DAY, now = Date.now();
    const { results } = d1.prepare(`
      SELECT account, published_at, rate_7d_pct, rate_7d_resets_at
      FROM sessions WHERE account IN (${heldIn()}) AND ${usageSrc()}
        AND published_at > ? AND rate_7d_resets_at > 0
      ORDER BY account, published_at
    `).bind(now - 8 * DAY).all();
    const byAcct = new Map<string, any[]>();
    // drop stale re-publishes: within one reset window keep only rows at or above
    // the running maximum (see account-usage above)
    const peak = new Map<string, number>();
    for (const r of results as any[]) {
      const k = `${r.account}|${r.rate_7d_resets_at}`;
      if (r.rate_7d_pct < (peak.get(k) ?? -1)) continue;
      peak.set(k, r.rate_7d_pct);
      const a = byAcct.get(r.account) || []; a.push(r); byAcct.set(r.account, a);
    }
    const toMs = (x: number) => (x < 1e12 ? x * 1000 : x);
    const lookbacks: [string, number][] = [["1d", DAY], ["3d", 3 * DAY], ["7d", WEEK]];
    return [...byAcct.entries()].map(([account, rows]) => {
      const last = rows[rows.length - 1];
      const cur = last.rate_7d_pct;
      const winStart = toMs(last.rate_7d_resets_at) - WEEK;
      const burns: Record<string, { rate: number; days: number; clipped: boolean; samples: number } | null> = {};
      for (const [k, ms] of lookbacks) {
        const clipStart = Math.max(now - ms, winStart);
        const inWin = rows.filter((r) => r.published_at >= clipStart);
        if (!inWin.length) { burns[k] = null; continue; }
        const base = inWin[0];
        const days = (now - base.published_at) / DAY;
        burns[k] = days > 0.02
          ? { rate: Math.max(0, Math.round(((cur - base.rate_7d_pct) / days) * 10) / 10), days: Math.round(days * 10) / 10, clipped: winStart > now - ms, samples: inWin.length }
          : null;
      }
      const b1 = burns["1d"]?.rate, b3 = burns["3d"]?.rate, b7 = burns["7d"]?.rate;
      const accelerating = b1 != null && b3 != null && b7 != null && b1 > b3 && b3 > b7;
      return { account, cur_7d: cur, sustainable_per_day: Math.round((100 / 7) * 10) / 10, burns, accelerating };
    });
  })

  .get("/api/cost-by-day", ({ query }) => {
    const requestedDays = parseInt(String(query.days || "30"), 10);
    const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), 90) : 30;
    const since = Date.now() - days * 86_400_000;
    const { results } = d1.prepare(`
      WITH per_session AS (
        SELECT session_id, MAX(published_at) as last_published_at, MAX(cost_usd) as max_cost
        FROM sessions WHERE session_id != '' AND published_at > 0 GROUP BY session_id
      )
      SELECT date(last_published_at / 1000, 'unixepoch') as day, ROUND(SUM(max_cost), 2) as cost, COUNT(*) as sessions
      FROM per_session WHERE last_published_at >= ? GROUP BY day ORDER BY day ASC
    `).bind(since).all();
    return { days: results };
  })

  .get("/api/export.csv", ({ query, set }) => {
    const limit = Math.min(parseInt(String(query.limit || "5000")), 10000);
    let where = "WHERE 1=1";
    const params: any[] = [];
    if (query.account) { where += " AND account = ?"; params.push(query.account); }
    const { results } = d1.prepare(`
      SELECT oracle, machine, model, account, session_id, cost_usd,
        context_used_pct, rate_5h_pct, rate_7d_pct, rate_7d_resets_at,
        lines_added, lines_removed, effort, branch, short_dir, published_at
      FROM sessions ${where} ORDER BY published_at DESC LIMIT ?
    `).bind(...params, limit).all();
    const headers = Object.keys(results[0] || {});
    const csv = [headers.join(","), ...results.map((r: any) =>
      headers.map((h) => { const v = r[h]; return typeof v === "string" && v.includes(",") ? `"${v}"` : v ?? ""; }).join(",")
    )].join("\n");
    set.headers["content-type"] = "text/csv";
    set.headers["content-disposition"] = `attachment; filename="claude-telemetry-${new Date().toISOString().slice(0, 10)}.csv"`;
    return csv;
  })

  .get("/api/context-accel", ({ query }) => {
    const hours = Math.min(parseFloat(String(query.hours || "24")), 168);
    const since = Date.now() - hours * 3600_000;
    const { results } = d1.prepare(`
      SELECT session_id, oracle, short_dir, model, (published_at / 300000) as bucket,
        MAX(context_used_pct) as pct, MIN(published_at) as t
      FROM sessions WHERE published_at > ? AND context_used_pct > 0 AND session_id != ''
      GROUP BY session_id, bucket ORDER BY session_id, bucket
    `).bind(since).all();
    const bySession = new Map<string, any[]>();
    for (const r of results as any[]) { const arr = bySession.get(r.session_id) || []; arr.push(r); bySession.set(r.session_id, arr); }
    const analyses: any[] = [];
    for (const [sid, series] of bySession) {
      if (series.length < 3) continue;
      const t0 = series[0].t, t1 = series[series.length - 1].t;
      const durMin = (t1 - t0) / 60_000;
      if (durMin < 5) continue;
      let compactions = 0;
      for (let i = 1; i < series.length; i++) if (series[i].pct < series[i - 1].pct - 10) compactions++;
      const mid = t0 + (t1 - t0) / 2;
      let grow1 = 0, grow2 = 0;
      for (let i = 1; i < series.length; i++) {
        const d = series[i].pct - series[i - 1].pct;
        if (d > 0) { if (series[i].t <= mid) grow1 += d; else grow2 += d; }
      }
      const halfHr = durMin / 120;
      const v1 = halfHr > 0 ? Math.round((grow1 / halfHr) * 10) / 10 : 0;
      const v2 = halfHr > 0 ? Math.round((grow2 / halfHr) * 10) / 10 : 0;
      const ratio = v1 > 0.5 ? v2 / v1 : v2 > 0.5 ? 99 : 1;
      const trend = ratio > 1.5 ? "accelerating" : ratio < 0.6 ? "decelerating" : "steady";
      const last = series[series.length - 1];
      analyses.push({
        session_id: sid, oracle: last.oracle, short_dir: last.short_dir || "", model: last.model,
        points: series.length, duration_min: Math.round(durMin), start_pct: series[0].pct, end_pct: last.pct,
        vel_first_half: v1, vel_second_half: v2, trend, compactions,
        trajectory: series.map((r: any) => r.pct), last_seen: t1,
      });
    }
    analyses.sort((a, b) => b.vel_second_half - a.vel_second_half);
    return analyses;
  })

  .get("/api/context-by-project", ({ query }) => {
    const hours = Math.min(parseFloat(String(query.hours || "168")), 720);
    const since = Date.now() - hours * 3600_000;
    const { results } = d1.prepare(`
      SELECT session_id, short_dir, oracle, (published_at / 300000) as bucket,
        MAX(context_used_pct) as pct, MAX(context_window_size) as win
      FROM sessions WHERE published_at > ? AND context_used_pct > 0 AND session_id != ''
      GROUP BY session_id, bucket ORDER BY session_id, bucket
    `).bind(since).all();
    const projOf = (r: any) => {
      const d = r.short_dir || "";
      const parts = d.split("/").filter(Boolean);
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : (d || r.oracle || "unknown");
    };
    const proj = new Map<string, { tokens: number; sessions: Set<string>; oracles: Set<string> }>();
    let prev: any = null;
    for (const r of results as any[]) {
      if (prev && prev.session_id === r.session_id) {
        const d = r.pct - prev.pct;
        if (d > 0) {
          const win = r.win || 1_000_000;
          const key = projOf(r);
          const p = proj.get(key) || { tokens: 0, sessions: new Set(), oracles: new Set() };
          p.tokens += (d / 100) * win; p.sessions.add(r.session_id); if (r.oracle) p.oracles.add(r.oracle);
          proj.set(key, p);
        }
      }
      prev = r;
    }
    const total = [...proj.values()].reduce((a, b) => a + b.tokens, 0);
    const out = [...proj.entries()]
      .map(([project, p]) => ({
        project, sessions: p.sessions.size, oracles: [...p.oracles].join(", "),
        tokens: Math.round(p.tokens), share: total > 0 ? Math.round((p.tokens / total) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens);
    return { total_tokens: Math.round(total), projects: out };
  })

  // Real-time push: browsers connect, receive telemetry the instant /api/ingest fires
  .ws("/api/ws", {
    open(ws) { liveSockets.add(ws); },
    close(ws) { liveSockets.delete(ws); },
    message(ws, msg) { if (msg === "ping") ws.send("pong"); }, // keepalive echo, no state to wake
  })

  // loopback only: tailscale serve publishes it on the tailnet, and owns the same
  // port number on the tailnet IP (binding 0.0.0.0 here = EADDRINUSE on restart)
  .listen({ hostname: process.env.HOST || "127.0.0.1", port: Number(process.env.PORT) || 8787 });

console.log(`argus-server (Elysia + bun:sqlite, no D1/no Workers) on :${app.server?.port}`);
export default app;
