import { Hono } from "hono";

type Bindings = { DB: D1Database; INGEST_TOKEN?: string; HELD_ACCOUNTS?: string; LIVE_HUB: DurableObjectNamespace };
const app = new Hono<{ Bindings: Bindings }>();

// Real-time fan-out hub. Browsers connect via GET /api/ws (read-only); /api/ingest
// POSTs new telemetry rows to /broadcast → pushed to every connected socket.
// Uses the WebSocket Hibernation API so idle connections don't accrue duration cost.
export class LiveHub {
  constructor(private state: DurableObjectState) {
    // Keepalive under CF's ~100s idle WS cap, without waking from hibernation.
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === "/broadcast" && req.method === "POST") {
      const data = await req.text();
      for (const ws of this.state.getWebSockets()) {
        try { ws.send(data); } catch { /* client gone */ }
      }
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  }
  webSocketMessage() { /* clients are read-only — ignore inbound frames */ }
  webSocketClose(ws: WebSocket, code: number, reason: string) { try { ws.close(code, reason); } catch { /* already closed */ } }
  webSocketError() { /* noop */ }
}

function liveHub(env: Bindings) {
  return env.LIVE_HUB.get(env.LIVE_HUB.idFromName("live"));
}

// Accounts we actually hold OAuth tokens for on m5 (pass claude/token-*). Usage
// reports filter to these so dead/orphaned identities (ttt, do, oauth, nh2, ddd,
// ting-ting, unmapped #hashes) don't pollute the view. Keep in sync with the vault.
const DEFAULT_HELD = ["dd2", "duo", "duo1", "duo2", "nh", "rb", "t2", "wave"];
// Accounts shown in Usage/Analytics. Override with the HELD_ACCOUNTS Worker var
// (comma-separated); unset → built-in default. Quotes stripped to keep the SQL safe.
function heldIn(env: Bindings): string {
  const raw = env.HELD_ACCOUNTS?.split(",").map((s) => s.trim()).filter(Boolean);
  const list = raw && raw.length ? raw : DEFAULT_HELD;
  return list.map((a) => `'${a.replace(/'/g, "")}'`).join(", ");
}

// Ingest: Telegraf POSTs parsed telemetry here
app.post("/api/ingest", async (c) => {
  const auth = c.req.header("Authorization");
  if (auth !== `Bearer ${c.env.INGEST_TOKEN || "CHANGE_ME_SET_INGEST_TOKEN_SECRET"}`) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const body = await c.req.json();

  // Handle Telegraf JSON format: {"metrics":[{fields:{...}, tags:{...}}]}
  let rawRows: any[];
  if (body.metrics && Array.isArray(body.metrics)) {
    rawRows = body.metrics.map((m: any) => ({ ...m.tags, ...m.fields }));
  } else {
    rawRows = Array.isArray(body) ? body : [body];
  }
  const rows = rawRows;
  const stmts = rows.map((d: any) =>
    c.env.DB.prepare(`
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
  let results: D1Result[];
  try {
    results = await c.env.DB.batch(stmts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: `failed to ingest telemetry: ${message}` }, 503);
  }

  // Fan out the same rows to any connected browser WebSockets (fire-and-forget).
  try {
    c.executionCtx.waitUntil(
      liveHub(c.env).fetch("https://do/broadcast", { method: "POST", body: JSON.stringify(rows) })
    );
  } catch { /* hub unavailable — polling still covers it */ }

  const inserted = results.filter((r) => r.success).length;
  return c.json({ inserted, total: rows.length });
});

// API: live sessions (latest per session_id)
app.get("/api/live", async (c) => {
  const { results } = await c.env.DB.prepare(`
    SELECT *, MAX(created_at) as latest_ts
    FROM sessions WHERE oracle != 'usage-probe' GROUP BY session_id
    ORDER BY latest_ts DESC LIMIT 100
  `).all();
  return c.json(results);
});

// API: continuous active run per session. Telemetry is published on each
// statusline render, so a gap > 15min between samples means the token went idle;
// the streak is the unbroken span ending at the session's latest sample.
app.get("/api/active-runs", async (c) => {
  const GAP = 15 * 60 * 1000;
  const since = Date.now() - 12 * 3600 * 1000;
  const { results } = await c.env.DB.prepare(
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
    for (let i = ts.length - 1; i > 0; i--) {
      if (ts[i] - ts[i - 1] <= GAP) start = ts[i - 1]; else break;
    }
    runs[cur] = { streak_ms: last - start, last_seen: last, samples: ts.length };
  };
  for (const r of results as any[]) {
    if (r.session_id !== cur) { flush(); cur = r.session_id; ts = []; }
    ts.push(r.published_at);
  }
  flush();
  return c.json(runs);
});

// API: history with filters
app.get("/api/history", async (c) => {
  const limit = Math.min(parseInt(c.req.query("limit") || "200"), 1000);
  const offset = parseInt(c.req.query("offset") || "0");
  const oracle = c.req.query("oracle");
  const machine = c.req.query("machine");
  const model = c.req.query("model");

  let where = "WHERE 1=1";
  const params: any[] = [];
  if (oracle) { where += " AND oracle = ?"; params.push(oracle); }
  if (machine) { where += " AND machine = ?"; params.push(machine); }
  if (model) { where += " AND model = ?"; params.push(model); }

  const { results: rows } = await c.env.DB.prepare(
    `SELECT * FROM sessions ${where} ORDER BY published_at DESC LIMIT ? OFFSET ?`
  ).bind(...params, limit, offset).all();

  const { results: [{ total }] } = await c.env.DB.prepare(
    `SELECT COUNT(*) as total FROM sessions ${where}`
  ).bind(...params).all() as any;

  return c.json({ rows, total, limit, offset });
});

// API: stats
app.get("/api/stats", async (c) => {
  const { results: oracles } = await c.env.DB.prepare(`
    SELECT oracle, machine, model,
      COUNT(*) as data_points,
      COUNT(DISTINCT session_id) as sessions,
      ROUND(MAX(cost_usd), 2) as max_cost,
      MAX(context_used_pct) as max_context_pct,
      MAX(rate_5h_pct) as max_rate_5h,
      MAX(rate_7d_pct) as max_rate_7d,
      MAX(lines_added) as max_lines_added,
      MAX(created_at) as last_seen
    FROM sessions WHERE oracle != 'usage-probe' GROUP BY oracle, machine ORDER BY last_seen DESC
  `).all();

  const { results: [totals] } = await c.env.DB.prepare(`
    SELECT COUNT(DISTINCT session_id) as sessions,
      COUNT(DISTINCT oracle) as oracles,
      COUNT(DISTINCT machine) as machines,
      COUNT(*) as data_points,
      ROUND((SELECT SUM(mc) FROM (SELECT MAX(cost_usd) as mc FROM sessions WHERE oracle != 'usage-probe' GROUP BY session_id)), 2) as total_cost,
      MIN(CASE WHEN published_at > 0 THEN published_at END) as earliest_at,
      MAX(published_at) as latest_at
    FROM sessions WHERE oracle != 'usage-probe'
  `).all() as any;

  return c.json({ oracles, totals });
});

// API: filters
app.get("/api/filters", async (c) => {
  const { results: oracles } = await c.env.DB.prepare("SELECT DISTINCT oracle FROM sessions ORDER BY oracle").all();
  const { results: machines } = await c.env.DB.prepare("SELECT DISTINCT machine FROM sessions ORDER BY machine").all();
  const { results: models } = await c.env.DB.prepare("SELECT DISTINCT model FROM sessions WHERE model != '' ORDER BY model").all();
  return c.json({ oracles, machines, models });
});

// API: model changes — detect sessions where model switched
app.get("/api/model-changes", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(`
      WITH ordered AS (
        SELECT session_id, oracle, model, cost_usd, published_at,
          LAG(model) OVER (PARTITION BY session_id ORDER BY published_at) as prev_model
        FROM sessions
        WHERE model != ''
      )
      SELECT session_id, oracle, prev_model as from_model, model as to_model,
        published_at as changed_at, cost_usd
      FROM ordered
      WHERE prev_model IS NOT NULL AND prev_model != model
      ORDER BY changed_at DESC
      LIMIT 100
    `).all();
    return c.json(results);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: `failed to compute model changes: ${message}` }, 503);
  }
});

// API: account history — time series of rate_7d per account for plotting
app.get("/api/account-history", async (c) => {
  const account = c.req.query("account");
  // same dead/orphaned exclusions as account-summary (see comment there)
  let where = "WHERE account != '' AND rate_7d_pct > 0 AND account NOT IN ('ddd', 'ting-ting') AND account NOT LIKE '#%'";
  const params: any[] = [];
  if (account) { where += " AND account = ?"; params.push(account); }

  const { results } = await c.env.DB.prepare(`
    SELECT account, oracle, model, session_id, cost_usd, rate_5h_pct, rate_7d_pct,
      rate_7d_resets_at, context_used_pct, lines_added, lines_removed,
      effort, published_at
    FROM sessions ${where}
    ORDER BY published_at DESC
    LIMIT 1000
  `).bind(...params).all();
  return c.json(results);
});

// API: account summary — aggregate per account
// ddd (dd2 typo, no cost) + ting-ting (deprecated, fleet moved to oauth) + unmapped
// token-hash accounts (#...) are dead/orphaned per homekeeper — filtered from the
// view but left in D1 so historical cost data isn't lost.
app.get("/api/account-summary", async (c) => {
  const { results } = await c.env.DB.prepare(`
    SELECT account,
      COUNT(DISTINCT session_id) as sessions,
      COUNT(DISTINCT oracle) as oracles,
      ROUND((SELECT SUM(mc) FROM (SELECT MAX(cost_usd) as mc FROM sessions s2 WHERE s2.account = s1.account GROUP BY session_id)), 2) as total_cost,
      MAX(rate_7d_pct) as max_rate_7d,
      MAX(rate_5h_pct) as max_rate_5h,
      MIN(rate_7d_resets_at) as next_reset,
      MAX(published_at) as last_seen,
      GROUP_CONCAT(DISTINCT model) as models_used
    FROM sessions s1
    WHERE account IN (${heldIn(c.env)})
    GROUP BY account
    ORDER BY last_seen DESC
  `).all();
  return c.json(results);
});

// API: account-usage — latest 5h/7d window (pct + reset epoch) per account.
// Uses the most recent row that actually carried rate-limit data (reset > 0),
// so a stale pre-response sample (rate_limits absent → 0) doesn't null the window.
app.get("/api/account-usage", async (c) => {
  const { results } = await c.env.DB.prepare(`
    SELECT account, rate_5h_pct, rate_5h_resets_at, rate_7d_pct, rate_7d_resets_at,
           published_at AS last_seen, model
    FROM (
      SELECT account, rate_5h_pct, rate_5h_resets_at, rate_7d_pct, rate_7d_resets_at,
             published_at, model,
             ROW_NUMBER() OVER (PARTITION BY account ORDER BY published_at DESC) AS rn
      FROM sessions
      WHERE account IN (${heldIn(c.env)})
        AND (rate_5h_resets_at > 0 OR rate_7d_resets_at > 0)
    ) WHERE rn = 1
    ORDER BY account
  `).all();
  return c.json(results);
});

// API: account-velocity — weekly-quota burn rate per account, in %/day, over
// 1d/3d/7d lookbacks. SEGMENT-CLIPPED: every lookback is clipped at the current
// window start (last reset), so a rate never spans a reset (which would spike as
// used% jumps back to ~0). `clipped` flags a lookback that only had data since
// the reset (so "7d" may really be "since reset only" — the UI notes it).
app.get("/api/account-velocity", async (c) => {
  const DAY = 86400_000, WEEK = 7 * DAY;
  const now = Date.now();
  const { results } = await c.env.DB.prepare(`
    SELECT account, published_at, rate_7d_pct, rate_7d_resets_at
    FROM sessions
    WHERE account IN (${heldIn(c.env)})
      AND published_at > ?
      AND rate_7d_resets_at > 0
    ORDER BY account, published_at
  `).bind(now - 8 * DAY).all<{ account: string; published_at: number; rate_7d_pct: number; rate_7d_resets_at: number }>();

  const byAcct = new Map<string, typeof results>();
  for (const r of results) {
    const a = byAcct.get(r.account) || [];
    a.push(r);
    byAcct.set(r.account, a);
  }
  const toMs = (x: number) => (x < 1e12 ? x * 1000 : x);
  const lookbacks: [string, number][] = [["1d", DAY], ["3d", 3 * DAY], ["7d", WEEK]];

  const out = [...byAcct.entries()].map(([account, rows]) => {
    const last = rows[rows.length - 1];
    const cur = last.rate_7d_pct;
    const winStart = toMs(last.rate_7d_resets_at) - WEEK; // current window began here
    const burns: Record<string, { rate: number; days: number; clipped: boolean } | null> = {};
    for (const [k, ms] of lookbacks) {
      const clipStart = Math.max(now - ms, winStart);
      const inWin = rows.filter((r) => r.published_at >= clipStart);
      if (!inWin.length) { burns[k] = null; continue; }
      const base = inWin[0];
      const days = (now - base.published_at) / DAY;
      // within a window quota only climbs; clamp boundary-noise negatives to 0
      burns[k] = days > 0.02
        ? { rate: Math.max(0, Math.round(((cur - base.rate_7d_pct) / days) * 10) / 10), days: Math.round(days * 10) / 10, clipped: winStart > now - ms }
        : null;
    }
    const b1 = burns["1d"]?.rate, b3 = burns["3d"]?.rate, b7 = burns["7d"]?.rate;
    const accelerating = b1 != null && b3 != null && b7 != null && b1 > b3 && b3 > b7;
    return { account, cur_7d: cur, sustainable_per_day: Math.round((100 / 7) * 10) / 10, burns, accelerating };
  });
  return c.json(out);
});

// API: cost by day — sum latest per-session costs by session's latest activity date
app.get("/api/cost-by-day", async (c) => {
  const requestedDays = parseInt(c.req.query("days") || "30", 10);
  const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), 90) : 30;
  const since = Date.now() - days * 86_400_000;

  const { results } = await c.env.DB.prepare(`
    WITH per_session AS (
      SELECT
        session_id,
        MAX(published_at) as last_published_at,
        MAX(cost_usd) as max_cost
      FROM sessions
      WHERE session_id != '' AND published_at > 0
      GROUP BY session_id
    )
    SELECT
      date(last_published_at / 1000, 'unixepoch') as day,
      ROUND(SUM(max_cost), 2) as cost,
      COUNT(*) as sessions
    FROM per_session
    WHERE last_published_at >= ?
    GROUP BY day
    ORDER BY day ASC
  `).bind(since).all();

  return c.json({ days: results });
});

// API: CSV export — download as CSV for external plotting
app.get("/api/export.csv", async (c) => {
  const limit = Math.min(parseInt(c.req.query("limit") || "5000"), 10000);
  const account = c.req.query("account");
  let where = "WHERE 1=1";
  const params: any[] = [];
  if (account) { where += " AND account = ?"; params.push(account); }

  const { results } = await c.env.DB.prepare(`
    SELECT oracle, machine, model, account, session_id, cost_usd,
      context_used_pct, rate_5h_pct, rate_7d_pct, rate_7d_resets_at,
      lines_added, lines_removed, effort, branch, short_dir, published_at
    FROM sessions ${where}
    ORDER BY published_at DESC LIMIT ?
  `).bind(...params, limit).all();

  const headers = Object.keys(results[0] || {});
  const csv = [headers.join(","), ...results.map((r: any) =>
    headers.map(h => {
      const v = r[h];
      return typeof v === "string" && v.includes(",") ? `"${v}"` : v ?? "";
    }).join(",")
  )].join("\n");

  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv",
      "Content-Disposition": `attachment; filename="claude-telemetry-${new Date().toISOString().slice(0,10)}.csv"`,
    },
  });
});

// API: context acceleration — per-session context growth velocity/trend
app.get("/api/context-accel", async (c) => {
  const hours = Math.min(parseFloat(c.req.query("hours") || "24"), 168);
  const since = Date.now() - hours * 3600_000;
  // 5-min buckets server-side to keep row count sane
  const { results } = await c.env.DB.prepare(`
    SELECT session_id, oracle, short_dir, model,
      (published_at / 300000) as bucket,
      MAX(context_used_pct) as pct,
      MIN(published_at) as t
    FROM sessions
    WHERE published_at > ? AND context_used_pct > 0 AND session_id != ''
    GROUP BY session_id, bucket
    ORDER BY session_id, bucket
  `).bind(since).all();

  const bySession = new Map<string, any[]>();
  for (const r of results as any[]) {
    const arr = bySession.get(r.session_id) || [];
    arr.push(r);
    bySession.set(r.session_id, arr);
  }

  const analyses: any[] = [];
  for (const [sid, series] of bySession) {
    if (series.length < 3) continue;
    const t0 = series[0].t, t1 = series[series.length - 1].t;
    const durMin = (t1 - t0) / 60_000;
    if (durMin < 5) continue;

    let compactions = 0;
    for (let i = 1; i < series.length; i++) {
      if (series[i].pct < series[i - 1].pct - 10) compactions++;
    }

    const mid = t0 + (t1 - t0) / 2;
    let grow1 = 0, grow2 = 0;
    for (let i = 1; i < series.length; i++) {
      const d = series[i].pct - series[i - 1].pct;
      if (d > 0) {
        if (series[i].t <= mid) grow1 += d;
        else grow2 += d;
      }
    }
    const halfHr = durMin / 120;
    const v1 = halfHr > 0 ? Math.round((grow1 / halfHr) * 10) / 10 : 0;
    const v2 = halfHr > 0 ? Math.round((grow2 / halfHr) * 10) / 10 : 0;
    const ratio = v1 > 0.5 ? v2 / v1 : v2 > 0.5 ? 99 : 1;
    const trend = ratio > 1.5 ? "accelerating" : ratio < 0.6 ? "decelerating" : "steady";

    const last = series[series.length - 1];
    analyses.push({
      session_id: sid,
      oracle: last.oracle,
      short_dir: last.short_dir || "",
      model: last.model,
      points: series.length,
      duration_min: Math.round(durMin),
      start_pct: series[0].pct,
      end_pct: last.pct,
      vel_first_half: v1,
      vel_second_half: v2,
      trend,
      compactions,
      trajectory: series.map((r: any) => r.pct),
      last_seen: t1,
    });
  }
  analyses.sort((a, b) => b.vel_second_half - a.vel_second_half);
  return c.json(analyses);
});

// API: context consumed per project — positive context deltas × window size
app.get("/api/context-by-project", async (c) => {
  const hours = Math.min(parseFloat(c.req.query("hours") || "168"), 720);
  const since = Date.now() - hours * 3600_000;
  const { results } = await c.env.DB.prepare(`
    SELECT session_id, short_dir, oracle,
      (published_at / 300000) as bucket,
      MAX(context_used_pct) as pct,
      MAX(context_window_size) as win
    FROM sessions
    WHERE published_at > ? AND context_used_pct > 0 AND session_id != ''
    GROUP BY session_id, bucket
    ORDER BY session_id, bucket
  `).bind(since).all();

  // Normalize to org/repo (short_dir follows cwd into subdirs)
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
        p.tokens += (d / 100) * win;
        p.sessions.add(r.session_id);
        if (r.oracle) p.oracles.add(r.oracle);
        proj.set(key, p);
      }
    }
    prev = r;
  }
  const total = [...proj.values()].reduce((a, b) => a + b.tokens, 0);
  const out = [...proj.entries()]
    .map(([project, p]) => ({
      project,
      sessions: p.sessions.size,
      oracles: [...p.oracles].join(", "),
      tokens: Math.round(p.tokens),
      share: total > 0 ? Math.round((p.tokens / total) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);
  return c.json({ total_tokens: Math.round(total), projects: out });
});

// Real-time push: browsers connect here (read-only) and receive telemetry rows
// the instant Telegraf POSTs them to /api/ingest.
app.get("/api/ws", (c) => {
  if (c.req.header("Upgrade") !== "websocket") return c.text("expected websocket", 426);
  return liveHub(c.env).fetch(new Request("https://do/ws", { headers: c.req.raw.headers }));
});

export default app;
