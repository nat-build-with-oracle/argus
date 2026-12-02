import { useState, useEffect, useRef, useCallback } from "react";
import type { Session, Stats, AccountUsage, AccountVelocity } from "./types";

const API = "/api";

// Shared live WebSocket — one connection, many subscribers (mirrors floodboy's
// sharedClient/refCount pattern, minus the leaked broker password). The server
// pushes telemetry rows (from /api/ingest) via a Durable Object; clients are
// read-only. Replaces the old dead SSE stub.
type LiveHandler = (rows: any[]) => void;
let liveWS: WebSocket | null = null;
let liveRefs = 0;
let livePing: ReturnType<typeof setInterval> | null = null;
const liveHandlers = new Set<LiveHandler>();
function ensureLiveWS() {
  if (liveWS && liveWS.readyState <= WebSocket.OPEN) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}${API}/ws`);
  liveWS = ws;
  ws.onopen = () => {
    if (livePing) clearInterval(livePing);
    livePing = setInterval(() => { try { ws.send("ping"); } catch {} }, 45000); // < CF ~100s idle cap
  };
  ws.onmessage = (e) => {
    if (e.data === "pong") return;
    try {
      const msg = JSON.parse(e.data);
      // accept the typed envelope {type:'ingest', rows:[...]} and the legacy bare
      // array; future event types are ignored rather than breaking the handler
      const rows = Array.isArray(msg) ? msg : msg?.type === "ingest" && Array.isArray(msg.rows) ? msg.rows : null;
      if (rows) liveHandlers.forEach((h) => h(rows));
    } catch {}
  };
  ws.onclose = () => {
    if (livePing) { clearInterval(livePing); livePing = null; }
    liveWS = null;
    if (liveRefs > 0) setTimeout(ensureLiveWS, 2000); // auto-reconnect while subscribed
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}
export function subscribeLive(h: LiveHandler): () => void {
  liveHandlers.add(h);
  liveRefs++;
  ensureLiveWS();
  return () => {
    liveHandlers.delete(h);
    liveRefs--;
    if (liveRefs <= 0) {
      if (livePing) { clearInterval(livePing); livePing = null; }
      try { liveWS?.close(); } catch {}
      liveWS = null;
    }
  };
}

export interface CostByDay {
  day: string;
  cost: number;
  sessions: number;
}

export function useLive(intervalMs = 5000) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const mqttRef = useRef<Map<string, Session>>(new Map());
  const [mqttCount, setMqttCount] = useState(0);

  const fetchLive = useCallback(async () => {
    try {
      const r = await fetch(`${API}/live`);
      const data: Session[] = await r.json();
      setSessions((prev) => {
        const merged = new Map<string, Session>();
        for (const [k, v] of mqttRef.current) merged.set(k, v);
        for (const s of data) if (!merged.has(s.session_id)) merged.set(s.session_id, s);
        return [...merged.values()].sort(
          (a, b) => (b.published_at || 0) - (a.published_at || 0)
        );
      });
    } catch {}
  }, []);

  useEffect(() => {
    fetchLive();
    const t = setInterval(fetchLive, intervalMs);

    const unsub = subscribeLive((rows) => {
      for (const r of rows as Session[]) {
        r.type = "mqtt";
        mqttRef.current.set(r.session_id, r);
      }
      while (mqttRef.current.size > 100) {
        mqttRef.current.delete([...mqttRef.current.keys()][0]);
      }
      setMqttCount((c) => c + rows.length);
      fetchLive();
    });

    return () => { clearInterval(t); unsub(); };
  }, [fetchLive, intervalMs]);

  return { sessions, mqttCount };
}

export function useStats(intervalMs = 10000) {
  const [stats, setStats] = useState<Stats | null>(null);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/stats`);
        setStats(await r.json());
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return stats;
}

export function useAccountUsage(intervalMs = 3000) {
  const [rows, setRows] = useState<AccountUsage[]>([]);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/account-usage`);
        const data = await r.json();
        setRows(Array.isArray(data) ? data : []);
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    // Real-time: merge pushed rows into already-loaded (held) accounts so the
    // usage bars flash the instant new telemetry lands, not on the next poll.
    const unsub = subscribeLive((pushed) => {
      setRows((prev) => {
        if (!prev.length) return prev;
        const m = new Map(prev.map((a) => [a.account, a]));
        let changed = false;
        for (const r of pushed) {
          if (!r.account || r.oracle === "usage-probe") continue;
          const ex = m.get(r.account);
          if (!ex) continue; // only refresh held accounts already shown; new ones arrive via poll
          if ((r.published_at || 0) < (ex.last_seen || 0)) continue;
          m.set(r.account, {
            ...ex,
            rate_5h_pct: r.rate_5h_pct ?? ex.rate_5h_pct,
            rate_7d_pct: r.rate_7d_pct ?? ex.rate_7d_pct,
            rate_5h_resets_at: r.rate_5h_resets_at ?? ex.rate_5h_resets_at,
            rate_7d_resets_at: r.rate_7d_resets_at ?? ex.rate_7d_resets_at,
            last_seen: r.published_at ?? ex.last_seen,
            model: r.model ?? ex.model,
          });
          changed = true;
        }
        return changed ? [...m.values()] : prev;
      });
    });
    return () => { clearInterval(t); unsub(); };
  }, [intervalMs]);
  return rows;
}

export interface DriftRow { machine: string; session: string; assigned: string; running: string; org: string; pid: number; age_s: number }
export function useDrift(intervalMs = 15000) {
  const [drifted, setDrifted] = useState<DriftRow[]>([]);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/drift`);
        const d = await r.json();
        setDrifted(Array.isArray(d?.drifted) ? d.drifted : []);
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return drifted;
}

export function useTranscriptPool(intervalMs = 30000) {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => {
    const load = async () => {
      try { const r = await fetch(`${API}/transcript-pool`); const d = await r.json(); if (Array.isArray(d)) setRows(d); } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return rows;
}

export function useUsageSparkline(intervalMs = 60000) {
  const [data, setData] = useState<Record<string, { t: number; r5: number; r7: number }[]>>({});
  useEffect(() => {
    const load = async () => {
      try { const r = await fetch(`${API}/usage-sparkline`); const d = await r.json(); if (d && typeof d === "object") setData(d); } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return data;
}

export function useOracleWork(intervalMs = 8000) {
  const [map, setMap] = useState<Record<string, { model?: string; project?: string; machine?: string; _ts?: number }>>({});
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/live`);
        const d = await r.json();
        if (Array.isArray(d)) {
          const m: Record<string, any> = {};
          for (const s of d) {
            const o = s.oracle;
            if (!o) continue;
            if (!m[o] || (s.published_at || 0) > (m[o]._ts || 0)) {
              m[o] = {
                model: s.model,
                project: s.repo_owner && s.repo_name ? `${s.repo_owner}/${s.repo_name}` : s.short_dir,
                machine: s.machine,
                _ts: s.published_at,
              };
            }
          }
          setMap(m);
        }
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return map;
}

export function useActivity(intervalMs = 5000) {
  const [act, setAct] = useState<any>(null);
  useEffect(() => {
    const load = async () => {
      try { const r = await fetch(`${API}/activity`); const d = await r.json(); if (d && !d.error) setAct(d); } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return act;
}

export function useDisplayMap(intervalMs = 15000) {
  const [map, setMap] = useState<Record<string, number>>({});
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/display-map`);
        const d = await r.json();
        if (Array.isArray(d)) {
          const m: Record<string, number> = {};
          for (const row of d) m[`${row.machine}|${row.oracle}`] = row.display;
          setMap(m);
        }
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return map;
}

export function useActiveRuns(intervalMs = 10000) {
  const [runs, setRuns] = useState<Record<string, { streak_ms: number; last_seen: number; samples: number }>>({});
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/active-runs`);
        const d = await r.json();
        setRuns(d && typeof d === "object" && !Array.isArray(d) ? d : {});
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return runs;
}

export function useAccountVelocity(intervalMs = 15000) {
  const [byAcct, setByAcct] = useState<Record<string, AccountVelocity>>({});
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${API}/account-velocity`);
        const data: AccountVelocity[] = await r.json();
        const m: Record<string, AccountVelocity> = {};
        for (const v of Array.isArray(data) ? data : []) m[v.account] = v;
        setByAcct(m);
      } catch {}
    };
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return byAcct;
}

export function useHistory(oracle: string, machine: string, model: string) {
  const [rows, setRows] = useState<Session[]>([]);
  const [total, setTotal] = useState(0);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ limit: "300" });
      if (oracle) params.set("oracle", oracle);
      if (machine) params.set("machine", machine);
      if (model) params.set("model", model);
      const r = await fetch(`${API}/history?${params}`);
      const data = await r.json();
      setRows(data.rows);
      setTotal(data.total);
    } catch {}
  }, [oracle, machine, model]);

  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  return { rows, total };
}

export function useCostByDay(intervalMs = 15000) {
  const [days, setDays] = useState<CostByDay[]>([]);

  const load = useCallback(async () => {
    try {
      // 90 = the endpoint's own cap, so this covers the full history until it's
      // older than that — avoids silently dropping early days like the default
      // 30-day rolling window did (caused this total to undercount vs /api/stats).
      const r = await fetch(`${API}/cost-by-day?days=90`);
      const data: { days: CostByDay[] } = await r.json();
      setDays(Array.isArray(data?.days) ? data.days : []);
    } catch {}
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [load, intervalMs]);

  return { days };
}

export function useFilters() {
  const [filters, setFilters] = useState<{
    oracles: { oracle: string }[];
    machines: { machine: string }[];
    models: { model: string }[];
  }>({ oracles: [], machines: [], models: [] });

  useEffect(() => {
    fetch(`${API}/filters`).then((r) => r.json()).then(setFilters).catch(() => {});
  }, []);
  return filters;
}

// ccusage numbers pushed by contrib/ccusage-inject.sh — same as `npx ccusage` on that machine.
export interface Ccusage {
  since: string; days: number; total_usd: number;
  all_time?: { usd: number; first_day: string | null; days: number };
  machines: Record<string, { cost_usd: number; total_tokens: number; today_usd: number }>;
  blocks: { machine: string; start_at: number; end_at: number; cost_usd: number; total_tokens: number;
            cost_per_hr: number; tokens_per_min: number; proj_cost_usd: number; updated_at: number }[];
}
export function useCcusage(days = 30, intervalMs = 30000) {
  const [d, setD] = useState<Ccusage | null>(null);
  useEffect(() => {
    const load = async () => {
      try { const r = await fetch(`${API}/ccusage?days=${days}`); if (r.ok) setD(await r.json()); } catch {}
    };
    load();
    const id = setInterval(load, intervalMs);
    return () => clearInterval(id);
  }, [days, intervalMs]);
  return d;
}

// Per-model token usage from Claude Code's own transcripts (scripts/model-usage-publish.ts).
export type ModelUsageRow = {
  day: string; model: string; account: string; oracle: string;
  msgs: number; input: number; output: number; cache_create: number; cache_read: number; updated_at: number;
};
export function useModelUsage(days = 7, intervalMs = 30000) {
  const [d, setD] = useState<{ since: string; days: number; rows: ModelUsageRow[] } | null>(null);
  useEffect(() => {
    const load = async () => {
      try { const r = await fetch(`${API}/model-usage?days=${days}`); if (r.ok) setD(await r.json()); } catch {}
    };
    load();
    const id = setInterval(load, intervalMs);
    return () => clearInterval(id);
  }, [days, intervalMs]);
  return d;
}
