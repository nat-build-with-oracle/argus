import { useState, useEffect, useCallback, useRef, Fragment } from "react";
import { SetupTab } from "./SetupTab";
import { useLive, useStats, useHistory, useFilters, useCostByDay, useAccountUsage, useAccountVelocity, useActiveRuns, useDisplayMap, useActivity, useOracleWork, useUsageSparkline, useTranscriptPool, useDrift, useCcusage, useModelUsage } from "./hooks";
import type { Session, OracleStats, AccountUsage, AccountVelocity } from "./types";
import { fmtTime, ago, fmtCost, fmtDuration, modelTier, modelShort, project, pctBarColor, pctColor, maskText, rlLine, rlSegment, isRealAccount, WIN_7D } from "./utils";

function PctBar({ value, color }: { value: number; color?: string }) {
  const v = value || 0;
  const bg = color || pctBarColor(v);
  return (
    <div className="flex items-center gap-1.5">
      <div className="w-12 h-1.5 rounded-full bg-border overflow-hidden">
        <div className={`h-full rounded-full ${bg}`} style={{ width: `${Math.min(v, 100)}%` }} />
      </div>
      <span className="text-xs tabular-nums text-dim">{v}%</span>
    </div>
  );
}

function ModelBadge({ model }: { model: string }) {
  if (!model) return null;
  const tier = modelTier(model);
  const short = modelShort(model);
  const colors: Record<string, string> = {
    opus: short.includes("4-6") ? "bg-violet-900/60 text-violet-300"
        : short.includes("4-7") ? "bg-purple-900/60 text-purple-300"
        : "bg-indigo-900/60 text-indigo-300",
    sonnet: short.includes("4-5") ? "bg-sky-900/60 text-sky-300"
        : "bg-blue-900/60 text-blue-300",
    haiku: "bg-emerald-900/60 text-emerald-300",
    fable: "bg-rose-900/60 text-rose-300",
    gpt: "bg-teal-900/60 text-teal-300",
  };
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-semibold ${colors[tier] || "bg-gray-800 text-gray-400"}`}>
      {modelShort(model)}
    </span>
  );
}

function fmtTimeLeft(resetsAt: number): { text: string; urgent: boolean } {
  if (!resetsAt || resetsAt < 1e6) return { text: "", urgent: false };
  const ms = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
  const diff = ms - Date.now();
  if (diff <= 0) return { text: "now", urgent: true };
  const h = Math.floor(diff / 3600000);
  const d = Math.floor(h / 24);
  const rh = h % 24;
  const text = d > 0 ? `${d}d${rh}h` : `${h}h`;
  return { text, urgent: d <= 3 };
}

function KeyBadge({ account: rawAccount, rate7d, resetsAt, runningAs }: { account?: string; rate7d: number; resetsAt?: number; runningAs?: string }) {
  // "#oauth" / "#<hash>" is the statusline's unresolved-token fallback, not an account
  const account = isRealAccount(rawAccount) ? rawAccount : undefined;
  const pct = rate7d || 0;
  if (!account && pct === 0) return <span className="text-dim text-xs">—</span>;
  const color = pct > 80 ? "text-danger" : pct > 50 ? "text-warn" : "text-ok";
  const bg = pct > 80 ? "bg-danger" : pct > 50 ? "bg-warn" : "bg-ok";
  const ended = !!resetsAt && (resetsAt > 1e12 ? resetsAt : resetsAt * 1000) < Date.now();
  const { text: ttl0, urgent: urgent0 } = fmtTimeLeft(resetsAt || 0);
  // a window that already reset is history, not "now"
  const ttl = ended ? "ended" : ttl0, urgent = ended ? false : urgent0;
  return (
    <span className="inline-grid items-center text-xs tabular-nums" style={{ gridTemplateColumns: `${runningAs ? "8ch" : "5ch"} 2rem 3.5ch 4ch`, gap: "4px" }}>
      {runningAs ? (
        <span className="font-bold truncate text-right"
          title={`drift: .envrc assigns ${account} but this session's process runs on ${runningAs} — the numbers on this row belong to ${runningAs}; restart/re-pin to fix`}>
          <span className="text-warn">{account}</span>
          <span className="text-dim">→</span>
          <span className="text-danger">{runningAs}</span>
        </span>
      ) : (
        <span className="text-purple font-bold truncate text-right">{account || "?"}</span>
      )}
      <span className="w-full h-1.5 rounded-full bg-border overflow-hidden inline-block">
        <span className={`block h-full rounded-full ${bg}`} style={{ width: `${pct}%` }} />
      </span>
      <span className={`${color} text-right`}>{pct}%</span>
      <span className={urgent ? "text-warn font-bold" : "text-dim"}>{ttl}</span>
    </span>
  );
}

function KPI({ label, value, color, sub }: { label: string; value: string | number; color?: string; sub?: string }) {
  return (
    <div className="relative min-w-0 bg-card border border-border rounded-xl px-4 sm:px-5 py-4 overflow-hidden group hover:border-gray-600 transition-colors">
      <div className={`absolute inset-0 opacity-[0.04] bg-gradient-to-br ${color === "text-accent" ? "from-blue-400" : color === "text-ok" ? "from-emerald-400" : color === "text-purple" ? "from-purple-400" : color === "text-cyan" ? "from-cyan-400" : "from-gray-400"} to-transparent`} />
      <div className="relative">
        <div className="text-xs uppercase tracking-widest text-dim font-medium">{label}</div>
        <div className={`text-xl sm:text-3xl font-extrabold mt-1 tabular-nums ${color || "text-gray-100"}`}>{value}</div>
        {sub && <div className="text-xs text-dim mt-0.5">{sub}</div>}
      </div>
    </div>
  );
}

// Continuous-use badge for the Project cell: how long this token has run without
// a >15min gap. active (seen ≤15m) = green ▶, paused (≤1h) = amber, else dim dormant.
function RunBadge({ run }: { run: { streak_ms: number; last_seen: number } }) {
  const idle = Date.now() - run.last_seen;
  if (idle <= 15 * 60 * 1000) {
    const live = run.streak_ms + idle; // extend the streak to "now" while active
    return <span className="shrink-0 text-[10px] font-bold text-ok tabular-nums"
      title={`running continuously for ${fmtDuration(live)}`}>▶ {fmtDuration(live)}</span>;
  }
  if (idle <= 60 * 60 * 1000)
    return <span className="shrink-0 text-[10px] text-warn tabular-nums" title="paused — gap > 15m">⏸ {ago(run.last_seen)}</span>;
  return <span className="shrink-0 text-[10px] text-dim tabular-nums" title="dormant">○ {ago(run.last_seen)}</span>;
}

function SessionRow({ s, isMqtt, run, display, runningAs }: { s: Session; isMqtt?: boolean; run?: { streak_ms: number; last_seen: number }; display?: number; runningAs?: string }) {
  return (
    <tr className={`border-b border-border hover:bg-card/80 transition-colors ${isMqtt ? "bg-emerald-950/30" : ""}`}>
      <td className="px-3 py-2.5 w-4">
        {isMqtt && <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan animate-pulse" />}
      </td>
      <td className="px-3 py-2.5 text-dim text-xs tabular-nums whitespace-nowrap">{ago(s.published_at)}</td>
      <td className="px-3 py-2.5 text-dim text-xs whitespace-nowrap">{fmtTime(s.published_at)}</td>
      <td className="px-3 py-2.5 whitespace-nowrap"><KeyBadge account={(s as any).account} rate7d={s.rate_7d_pct} resetsAt={(s as any).rate_7d_resets_at} runningAs={runningAs} /></td>
      <td className="px-3 py-2.5 font-semibold text-gray-100 whitespace-nowrap">
        {maskText(s.oracle)}
        {display ? <span className="ml-1.5 text-[10px] text-accent tabular-nums" title={`on screen ${display}`}>🖥{display}</span> : null}
      </td>
      <td className="px-3 py-2.5 text-dim whitespace-nowrap">{s.machine}</td>
      <td className="px-3 py-2.5 whitespace-nowrap max-w-56">
        <div className="flex items-center gap-1.5">
          <span className="text-dim truncate" title={project(s)}>{project(s)}</span>
          {run && <RunBadge run={run} />}
        </div>
      </td>
      <td className="px-3 py-2.5 min-w-24"><ModelBadge model={s.model} /></td>
      <td className="px-3 py-2.5 font-mono text-xs text-dim" title={s.session_id}>{s.session_id?.slice(0, 8)}</td>
      <td className="px-3 py-2.5 tabular-nums whitespace-nowrap">{fmtCost(s.cost_usd)}</td>
      <td className="px-3 py-2.5"><PctBar value={s.context_used_pct} /></td>
      <td className="px-3 py-2.5"><PctBar value={s.rate_5h_pct} color="bg-purple" /></td>
      <td className="px-3 py-2.5"><PctBar value={s.rate_7d_pct} color="bg-accent" /></td>
      <td className="px-3 py-2.5 text-dim tabular-nums text-[13px] whitespace-nowrap">
        {100 - (s.rate_7d_pct || 0)}%
      </td>
      <td className="px-3 py-2.5 text-dim tabular-nums text-[13px] whitespace-nowrap">
        <span className="text-ok">+{s.lines_added || 0}</span>{" "}
        <span className="text-danger">-{s.lines_removed || 0}</span>
      </td>
      <td className="px-3 py-2.5 text-dim text-[13px]">{s.effort}</td>
      <td className="px-3 py-2.5 text-dim text-[13px] whitespace-nowrap">
        {s.branch}{s.branch_dirty ? " *" : ""}
      </td>
    </tr>
  );
}

const TH = "px-3 py-2.5 text-xs uppercase tracking-wider text-dim font-medium text-left whitespace-nowrap sticky top-0 bg-surface z-10";

// Live key strip — one chip per held account, printed exactly like the
// statusline's usage line ("🟢 72% 1d15h 0.9x", 5h segment only once ≥50%).
// Source = /api/account-usage (probe-only), never stale session rows.
function QuotaSummary() {
  const rows = useAccountUsage();
  const now = useNow();
  const live = rows.filter((r) => isRealAccount(r.account) && toMs(r.rate_7d_resets_at) > now)
    .sort((a, b) => toMs(a.rate_7d_resets_at) - toMs(b.rate_7d_resets_at));
  if (!live.length) return null;
  return (
    <div className="flex flex-wrap gap-2 mb-3">
      {live.map((r) => {
        const end = toMs(r.rate_7d_resets_at);
        const e = fmtDT(end);
        return (
          <div key={r.account} className="bg-card border border-border rounded-lg px-3 py-2 flex items-center gap-2 text-xs tabular-nums whitespace-nowrap"
            title={`7d resets ${e.date} ${e.time} · seen ${ago(r.last_seen)}`}>
            <span className="text-purple font-bold">{r.account}</span>
            <span className="text-gray-200">{rlLine(r, now / 1000)}</span>
            <span className="text-dim">→ {e.date} {e.time}</span>
          </div>
        );
      })}
    </div>
  );
}

// Probe panes (oracle=probe-cwd, #oauth 0% noise) collapse into this single
// muted heartbeat row — shows the sweep is alive without burying real sessions.
function ProbeSweepRow({ s, count }: { s: Session; count: number }) {
  const CELL = "px-3 py-2.5 text-xs text-dim whitespace-nowrap";
  return (
    <tr className="border-b border-border bg-surface/40 opacity-70">
      <td className="px-3 py-2.5 w-4" />
      <td className={`${CELL} tabular-nums`}>{ago(s.published_at)}</td>
      <td className={CELL}>{fmtTime(s.published_at)}</td>
      <td className={CELL}>#oauth</td>
      <td className="px-3 py-2.5 whitespace-nowrap text-gray-300">⚙️ usage-probe sweep <span className="text-dim">×{count}</span></td>
      <td className={CELL}>{s.machine}</td>
      <td className={CELL} colSpan={11}>
        ~/.oracle/probe-cwd · {count} panes/h collapsed into this row · last sweep {ago(s.published_at)}
      </td>
    </tr>
  );
}

function LiveTab() {
  const { sessions, mqttCount } = useLive();
  const runs = useActiveRuns();
  const dmap = useDisplayMap();
  // drift join: mark rows whose session is RUNNING a different account than its
  // label — the row's numbers belong to `running`, not the shown key. Keyed by
  // machine|owner/repo|assigned (drift.session is owner/repo derived from cwd).
  const drifted = useDrift();
  const driftBy: Record<string, string> = {};
  for (const d of drifted) driftBy[`${d.machine}|${d.session}|${d.assigned}`] = d.running;
  const runningAs = (s: Session) =>
    driftBy[`${s.machine}|${s.repo_owner}/${s.repo_name}|${(s as any).account}`];
  // collapse every probe-cwd row (API aggregate + live WS pushes) into one line
  const probes = sessions.filter((s) => s.oracle === "probe-cwd");
  const regular = sessions.filter((s) => s.oracle !== "probe-cwd");
  const probeLatest = probes.length ? probes.reduce((a, b) => (a.published_at > b.published_at ? a : b)) : null;
  const probeCount = probeLatest ? Math.max((probeLatest as any).probe_group || 0, probes.length) : 0;
  return (
    <div>
      <QuotaSummary />
      <div className="flex items-center gap-2 mb-2 text-[13px] text-dim">
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan animate-pulse" />
        MQTT: {mqttCount} messages received
      </div>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-[13px]">
          <thead>
            <tr>
              <th className={TH} />
              <th className={TH}>Ago</th>
              <th className={TH}>Time</th>
              <th className={TH}>Key</th>
              <th className={TH}>Oracle</th>
              <th className={TH}>Machine</th>
              <th className={TH}>Project</th>
              <th className={TH}>Model</th>
              <th className={TH}>Session</th>
              <th className={TH}>Cost</th>
              <th className={TH}>Context</th>
              <th className={TH}>Rate 5h</th>
              <th className={TH}>Rate 7d</th>
              <th className={TH}>7d Left</th>
              <th className={TH}>Lines</th>
              <th className={TH}>Effort</th>
              <th className={TH}>Branch</th>
            </tr>
          </thead>
          <tbody>
            {(() => {
              const rows = regular.map((s) => (
                <SessionRow key={s.session_id} s={s} isMqtt={s.type === "mqtt"} run={runs[s.session_id]} display={dmap[`${s.machine}|${s.oracle}`]} runningAs={runningAs(s)} />
              ));
              if (probeLatest) {
                let i = regular.findIndex((s) => s.published_at < probeLatest.published_at);
                if (i === -1) i = regular.length;
                rows.splice(i, 0, <ProbeSweepRow key="probe-sweep" s={probeLatest} count={probeCount} />);
              }
              return rows;
            })()}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function HistoryTab() {
  const filters = useFilters();
  const [oracle, setOracle] = useState("");
  const [machine, setMachine] = useState("");
  const [model, setModel] = useState("");
  const { rows, total } = useHistory(oracle, machine, model);

  return (
    <div>
      <div className="flex gap-2 mb-3 flex-wrap">
        <select value={oracle} onChange={(e) => setOracle(e.target.value)} className="bg-card border border-border rounded px-2 py-1 text-[13px] text-gray-200">
          <option value="">All oracles ({filters.oracles.length})</option>
          {filters.oracles.map((o) => <option key={o.oracle} value={o.oracle}>{o.oracle}</option>)}
        </select>
        <select value={machine} onChange={(e) => setMachine(e.target.value)} className="bg-card border border-border rounded px-2 py-1 text-[13px] text-gray-200">
          <option value="">All machines</option>
          {filters.machines.map((m) => <option key={m.machine} value={m.machine}>{m.machine}</option>)}
        </select>
        <select value={model} onChange={(e) => setModel(e.target.value)} className="bg-card border border-border rounded px-2 py-1 text-[13px] text-gray-200">
          <option value="">All models</option>
          {filters.models.map((m) => <option key={m.model} value={m.model}>{modelShort(m.model)}</option>)}
        </select>
        <span className="text-[13px] text-dim self-center">{total} total</span>
      </div>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-[13px]">
          <thead>
            <tr>
              <th className={TH} />
              <th className={TH}>Ago</th>
              <th className={TH}>Time</th>
              <th className={TH}>Key</th>
              <th className={TH}>Oracle</th>
              <th className={TH}>Machine</th>
              <th className={TH}>Project</th>
              <th className={TH}>Model</th>
              <th className={TH}>Session</th>
              <th className={TH}>Cost</th>
              <th className={TH}>Context</th>
              <th className={TH}>Rate 5h</th>
              <th className={TH}>Rate 7d</th>
              <th className={TH}>7d Left</th>
              <th className={TH}>Lines</th>
              <th className={TH}>Effort</th>
              <th className={TH}>Branch</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s, i) => <SessionRow key={`${s.session_id}-${i}`} s={s} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function OraclesTab() {
  const stats = useStats();
  if (!stats) return null;
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={TH}>Oracle</th>
            <th className={TH}>Machine</th>
            <th className={TH}>Model</th>
            <th className={TH}>Sessions</th>
            <th className={TH}>Points</th>
            <th className={TH}>Max Cost</th>
            <th className={TH}>Context</th>
            <th className={TH}>Rate 5h</th>
            <th className={TH}>Rate 7d</th>
            <th className={TH}>7d Left</th>
            <th className={TH}>Lines</th>
            <th className={TH}>Last Seen</th>
          </tr>
        </thead>
        <tbody>
          {stats.oracles.map((o: OracleStats, i: number) => (
            <tr key={`${o.oracle}-${i}`} className="border-b border-border hover:bg-card/80">
              <td className="px-3 py-2.5 font-semibold">{o.oracle}</td>
              <td className="px-3 py-2.5 text-dim">{o.machine}</td>
              <td className="px-3 py-2.5"><ModelBadge model={o.model} /></td>
              <td className="px-3 py-2.5 tabular-nums">{o.sessions}</td>
              <td className="px-3 py-2.5 tabular-nums text-dim">{o.data_points}</td>
              <td className="px-3 py-2.5 tabular-nums">{fmtCost(o.max_cost)}</td>
              <td className="px-3 py-2.5"><PctBar value={o.max_context_pct} /></td>
              <td className="px-3 py-2.5"><PctBar value={o.max_rate_5h} color="bg-purple" /></td>
              <td className="px-3 py-2.5"><PctBar value={o.max_rate_7d} color="bg-accent" /></td>
              <td className="px-3 py-2.5 tabular-nums text-dim text-[13px]">{100 - (o.max_rate_7d || 0)}%</td>
              <td className="px-3 py-2.5 tabular-nums text-dim">{o.max_lines_added || 0}</td>
              <td className="px-3 py-2.5 text-dim text-xs whitespace-nowrap">
                {fmtTime(o.last_seen)} ({ago(o.last_seen)})
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TrajectorySpark({ values }: { values: number[] }) {
  if (!values || values.length < 2) return null;
  const w = 120, h = 24;
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - (v / max) * (h - 2) - 1}`).join(" ");
  return (
    <svg width={w} height={h} className="block">
      <polyline points={pts} fill="none" stroke="#58a6ff" strokeWidth="1.5" />
    </svg>
  );
}

function ContextAccelSection() {
  const [rows, setRows] = useState<any[]>([]);
  const [hours, setHours] = useState(24);
  useEffect(() => {
    fetch(`/api/context-accel?hours=${hours}`).then(r => r.json()).then(setRows).catch(() => {});
  }, [hours]);

  const trendBadge = (t: string) =>
    t === "accelerating" ? <span className="text-warn font-bold">🔺 accel</span>
    : t === "decelerating" ? <span className="text-ok">🔻 decel</span>
    : <span className="text-dim">▪ steady</span>;

  return (
    <div>
      <div className="flex items-center gap-3 mb-3">
        <h2 className="text-sm font-bold text-gray-300">Context Acceleration</h2>
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))}
          className="bg-card border border-border rounded px-2 py-1 text-xs text-gray-200">
          <option value={6}>6h</option>
          <option value={24}>24h</option>
          <option value={72}>3d</option>
          <option value={168}>7d</option>
        </select>
        <span className="text-xs text-dim">{rows.length} sessions · velocity = context %/hr (positive deltas only)</span>
      </div>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-[13px]">
          <thead>
            <tr>
              <th className={TH}>Session</th>
              <th className={TH}>Oracle</th>
              <th className={TH}>Project</th>
              <th className={TH}>Model</th>
              <th className={TH}>Now</th>
              <th className={TH}>Trajectory</th>
              <th className={TH}>Vel 1st→2nd</th>
              <th className={TH}>Trend</th>
              <th className={TH}>Cmp</th>
              <th className={TH}>Dur</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r: any) => (
              <tr key={r.session_id} className="border-b border-border hover:bg-card/80">
                <td className="px-3 py-2 font-mono text-xs text-dim">{r.session_id?.slice(0, 8)}</td>
                <td className="px-3 py-2 font-semibold">{maskText(r.oracle)}</td>
                <td className="px-3 py-2 text-dim text-xs max-w-44 truncate" title={maskText(r.short_dir)}>{maskText(r.short_dir)}</td>
                <td className="px-3 py-2"><ModelBadge model={r.model} /></td>
                <td className="px-3 py-2 tabular-nums font-bold">{r.end_pct}%</td>
                <td className="px-3 py-2"><TrajectorySpark values={r.trajectory} /></td>
                <td className="px-3 py-2 tabular-nums text-xs">
                  <span className="text-dim">{r.vel_first_half}</span>
                  <span className="text-dim mx-1">→</span>
                  <span className={r.vel_second_half > r.vel_first_half * 1.5 ? "text-warn font-bold" : "text-gray-200"}>{r.vel_second_half}</span>
                  <span className="text-dim ml-1">%/hr</span>
                </td>
                <td className="px-3 py-2 text-xs">{trendBadge(r.trend)}</td>
                <td className="px-3 py-2 tabular-nums text-dim text-xs">{r.compactions || ""}</td>
                <td className="px-3 py-2 tabular-nums text-dim text-xs whitespace-nowrap">{Math.floor(r.duration_min / 60)}h{r.duration_min % 60}m</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ContextByProjectSection() {
  const [data, setData] = useState<{ total_tokens: number; projects: any[] } | null>(null);
  const [hours, setHours] = useState(168);
  useEffect(() => {
    fetch(`/api/context-by-project?hours=${hours}`).then(r => r.json()).then(setData).catch(() => {});
  }, [hours]);
  if (!data) return null;
  const fmtM = (t: number) => t >= 1e6 ? `${(t / 1e6).toFixed(2)}M` : `${Math.round(t / 1000)}k`;
  return (
    <div>
      <div className="flex items-center gap-3 mb-3">
        <h2 className="text-sm font-bold text-gray-300">Context by Project</h2>
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))}
          className="bg-card border border-border rounded px-2 py-1 text-xs text-gray-200">
          <option value={24}>24h</option>
          <option value={72}>3d</option>
          <option value={168}>7d</option>
          <option value={720}>30d</option>
        </select>
        <span className="text-xs text-dim">{fmtM(data.total_tokens)} tokens grown into context · {data.projects.length} projects</span>
      </div>
      <div className="bg-card border border-border rounded-lg p-4 space-y-2">
        {data.projects.map((p: any) => (
          <div key={p.project} className="flex items-center gap-3 text-[13px]">
            <span className="w-72 truncate font-semibold text-gray-200" title={maskText(p.project)}>{maskText(p.project)}</span>
            <span className="w-10 text-dim text-xs tabular-nums text-right">{p.sessions}s</span>
            <span className="w-16 text-dim text-xs tabular-nums text-right">{fmtM(p.tokens)}</span>
            <div className="flex-1 h-3 rounded bg-border overflow-hidden">
              <div className="h-full rounded bg-accent" style={{ width: `${Math.min(p.share, 100)}%` }} />
            </div>
            <span className="w-14 tabular-nums text-right text-gray-200">{p.share}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function CostPerDaySection() {
  const { days } = useCostByDay(30000);
  if (!days || days.length === 0) return null;

  const maxCost = Math.max(...days.map((d) => d.cost || 0), 1);
  const totalCost = days.reduce((sum, d) => sum + (d.cost || 0), 0);

  const labelDay = (day: string) => {
    const p = day.split("T")[0];
    return p.length === 10 ? p.slice(5) : day;
  };

  const fmtMoney = (v: number) => `$${(v || 0).toFixed(2)}`;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-bold text-gray-300">Cost per day</h2>
        <span className="text-xs text-dim">Total (last {days.length} days): {fmtMoney(totalCost)}</span>
      </div>
      <div className="overflow-x-auto">
        <div className="flex items-end gap-2 min-h-72 border-b border-l border-border/80 pb-2 px-2">
          {days.map((d) => {
            const h = maxCost > 0 ? (d.cost / maxCost) * 100 : 0;
            return (
              <div key={d.day} className="flex-1 min-w-16 flex flex-col items-center">
                <div className="text-[10px] text-dim text-center leading-4">
                  <div className="text-gray-300 tabular-nums">{fmtMoney(d.cost || 0)}</div>
                  <div>{d.sessions} sessions</div>
                </div>
                <div className="mt-1 h-48 w-10 border border-border rounded-t bg-surface/70 relative overflow-hidden">
                  <div
                    className="absolute bottom-0 left-0 w-full rounded-t bg-gradient-to-t from-accent/90 to-accent/40"
                    style={{ height: `${Math.min(h, 100)}%` }}
                  />
                </div>
                <span className="mt-1.5 text-[10px] tabular-nums text-dim">{labelDay(d.day)}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// normalize epoch to ms (Claude Code resets_at may be seconds or ms)
function toMs(raw: number): number {
  if (!raw) return 0;
  return raw < 1e12 ? raw * 1000 : raw;
}
// "3d 21h 52m" — readable remaining time (no more raw "93h52m")
function fmtRemain(ms: number): string {
  if (ms <= 0) return "—";
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (d || h) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(" ");
}
function fmtDT(ms: number): { date: string; time: string } {
  if (!ms) return { date: "—", time: "" };
  const d = new Date(ms);
  return {
    date: d.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
    time: d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }),
  };
}

// Pace: compare quota burned (used%) vs time elapsed in the window (time%).
// speed r = used%/time%; r>1.1 = burning faster than the window resets (will dry early).
function pace(usedPct: number, startMs: number, endMs: number) {
  const W = endMs - startMs;
  if (!startMs || !endMs || W <= 0) return null;
  const now = Date.now();
  const elapsed = now - startMs;
  const timePct = Math.max(0, Math.min(1, elapsed / W)) * 100;
  if (timePct < 2) return { fresh: true } as const; // just reset — r would explode
  const elapsedHrs = elapsed / 3600000;
  const r = usedPct / timePct;
  const verdict: "under" | "on" | "over" = r <= 0.9 ? "under" : r <= 1.1 ? "on" : "over";
  const ratePerH = usedPct / elapsedHrs;
  const hoursToCap = ratePerH > 0 ? (100 - usedPct) / ratePerH : Infinity;
  const timeLeftH = (W - elapsed) / 3600000;
  return { fresh: false as const, timePct, r, verdict, hoursToCap, timeLeftH };
}

// Detect value changes between polls → return a transient delta so the UI can
// announce increases/decreases live. `flash` is non-null briefly after a change.
function useFlash(value: number, ms = 5000) {
  const prev = useRef(value);
  const [flash, setFlash] = useState<{ delta: number } | null>(null);
  useEffect(() => {
    const d = value - prev.current;
    prev.current = value;
    if (d !== 0 && Number.isFinite(d)) {
      setFlash({ delta: d });
      const t = setTimeout(() => setFlash(null), ms);
      return () => clearTimeout(t);
    }
  }, [value, ms]);
  return flash;
}

function DeltaChip({ delta }: { delta: number }) {
  const up = delta > 0;
  return (
    <span className="ss-risehold ml-1 inline-block text-[11px] font-extrabold tabular-nums"
      style={{ color: up ? "#ffd60a" : "#39d2c0",
               textShadow: up ? "0 0 8px rgba(255,214,10,.95)" : "0 0 8px rgba(57,210,192,.85)" }}>
      {up ? "▲+" : "▼"}{delta}%
    </span>
  );
}

// livePct (optional) = client-side accrual between samples — drives the number
// and the fill width so the gauge crawls continuously instead of stepping.
// Flash FX + pace verdict stay keyed to the real sample (pct) so they don't
// fire on every tick.
function WindowBar({ label, pct, livePct, startMs, endMs, weekly }: { label: string; pct: number; livePct?: number; startMs: number; endMs: number; weekly?: boolean }) {
  const s = fmtDT(startMs), e = fmtDT(endMs);
  const flash = useFlash(pct);
  const now = Date.now();
  const rem = endMs > now ? endMs - now : 0;
  const p = pace(pct, startMs, endMs);
  const shown = livePct ?? pct;
  const shownTxt = Number.isInteger(shown) ? `${shown}` : shown.toFixed(1);
  // fill color = pace verdict, with a SEVERITY FLOOR on raw usage: near the cap
  // is red no matter how "on pace" the burn is (100% must never be amber).
  // ≥90 → red, >80 → at least amber, else the pace verdict decides.
  const shownSev = livePct ?? pct;
  let fill = !p || p.fresh ? "bg-ok" : p.verdict === "over" ? "bg-danger" : p.verdict === "on" ? "bg-warn" : "bg-ok";
  let txt = !p || p.fresh ? "text-dim" : p.verdict === "over" ? "text-danger" : p.verdict === "on" ? "text-warn" : "text-ok";
  if (shownSev >= 90) { fill = "bg-danger"; txt = "text-danger"; }
  else if (shownSev > 80) { if (fill === "bg-ok") fill = "bg-warn"; if (txt === "text-ok" || txt === "text-dim") txt = "text-warn"; }
  const dry = p && !p.fresh && p.verdict === "over" && p.hoursToCap < p.timeLeftH
    ? ` · dry ~${fmtRemain(p.hoursToCap * 3600000)}` : "";
  return (
    <div className="mb-3 last:mb-0">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-xs font-bold text-gray-300">{label}</span>
        <span className="text-xs tabular-nums text-dim">used {shownTxt}%{flash && <DeltaChip delta={flash.delta} />} · resets in {fmtRemain(rem)}</span>
      </div>
      {/* dual-marker bar: fill = used% (verdict color), ▲ caret = time%; power-up FX on change */}
      <span className={`relative block w-full h-2.5 rounded-full bg-border mb-1 ${flash ? (flash.delta > 0 ? "ss-aura-up ss-pop" : "ss-aura-down ss-pop") : ""}`}>
        <span className={`absolute left-0 top-0 h-full rounded-full ${fill} transition-[width] duration-[4000ms] ease-linear`} style={{ width: `${Math.min(shown, 100)}%` }} />
        {/* shine sweep on power-up */}
        {flash && flash.delta > 0 && (
          <span className="absolute inset-0 rounded-full overflow-hidden pointer-events-none">
            <span className="ss-shine-el absolute inset-y-0 w-1/4 bg-gradient-to-r from-transparent via-white/85 to-transparent" />
          </span>
        )}
        {/* leading-edge energy spark at the fill tip */}
        {flash && (
          <span className="ss-spark-el absolute -top-[3px] h-3.5 w-3.5 rounded-full pointer-events-none"
                style={{ left: `calc(${Math.min(pct, 100)}% - 7px)`,
                         background: flash.delta > 0
                           ? "radial-gradient(circle,#fff 10%,rgba(255,214,10,.9) 40%,transparent 72%)"
                           : "radial-gradient(circle,#fff 10%,rgba(57,210,192,.9) 40%,transparent 72%)" }} />
        )}
        {p && !p.fresh && (
          <span className="absolute -top-2 text-[9px] leading-none text-gray-100" title={`time ${p.timePct.toFixed(0)}%`}
                style={{ left: `calc(${Math.min(p.timePct, 100)}% - 3px)` }}>▲</span>
        )}
      </span>
      {/* pace line */}
      <div className={`text-xs tabular-nums ${txt} mb-0.5`}>
        {!p || p.fresh
          ? "fresh — just reset"
          : <>▲time {p.timePct.toFixed(0)}% · {p.r.toFixed(2)}×{dry}</>}
      </div>
      <div className="flex justify-between text-xs text-dim tabular-nums">
        <span>▶ {s.date} {s.time}</span>
        {weekly && <span className="text-[10px]">budget 14.3%/d</span>}
        <span>{e.date} {e.time} ◀</span>
      </div>
    </div>
  );
}

// Weekly burn-rate trend (segment-clipped %/day over 1d/3d/7d). ↑ = accelerating.
function BurnRow({ v }: { v?: AccountVelocity }) {
  if (!v) return null;
  const cell = (k: string) => {
    const b = v.burns[k];
    if (!b) return <span key={k} className="text-dim">{k} —</span>;
    const over = b.rate > v.sustainable_per_day;
    return (
      <span key={k} className={over ? "text-danger" : "text-dim"}
        title={b.clipped ? `only ${b.days.toFixed(1)}d of data (since last reset)` : `${b.days.toFixed(1)}d`}>
        {k} {b.rate}%/d{b.clipped ? "*" : ""}
      </span>
    );
  };
  return (
    <div className="flex items-center gap-3 text-[11px] tabular-nums mt-2 pt-1.5 border-t border-border">
      <span className="text-gray-400 font-bold">burn{v.accelerating ? " ↑" : ""}</span>
      {["1d", "3d", "7d"].map(cell)}
      <span className="text-dim ml-auto">≤{v.sustainable_per_day}%/d</span>
    </div>
  );
}

// Utilization sparkline — BOTH windows drawn together, no toggle. Series identity = line STYLE (5h solid,
// 7d dashed). 5h colors by absolute zones; 7d colors by PACE — used% vs time
// elapsed in its weekly window, same verdict thresholds as the WindowBar
// (r>1.1 over=red, >0.9 on=amber, else green) with the same severity floor
// (≥90 red, >80 amber). Absolute zones hid early overspend: wave at 38% two
// days into a window is already burning past the reset line.
const zoneColor = (v: number) => (v > 80 ? "#f85149" : v > 50 ? "#d29922" : "#3fb950");
const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
function Spark({ pts: raw, resets7 }: { pts?: { t: number; r5: number | null; r7: number | null }[]; resets7?: number }) {
  const [hi, setHi] = useState<number | null>(null);
  if (!raw || raw.length < 2) return null;
  // forward-fill: the API nulls a series in buckets where every row was stale —
  // carry the last known value instead of plunging the line to 0
  let f5 = 0, f7 = 0;
  const pts = raw.map((p) => { f5 = p.r5 ?? f5; f7 = p.r7 ?? f7; return { t: p.t, r5: f5, r7: f7 }; });
  // 14d window = TWO full 7d quota cycles, so the burn SPEED (climb → reset →
  // climb) reads at a glance — a 24h slice hid the slope
  const now = Date.now(), from = now - 14 * 24 * 3600 * 1000;
  const W = 240, H = 30;
  // Autoscale y to the data (floor 10%) — a fixed 0-100 axis squashes low-usage
  // accounts into the bottom ~2px. One scale across both series keeps them comparable.
  const yMax = Math.max(10, ...pts.map((p) => Math.max(p.r5 ?? 0, p.r7 ?? 0)));
  const x = (t: number) => ((t - from) / (now - from)) * W;
  const y = (v: number) => H - 2 - (Math.min(v, yMax) / yMax) * (H - 4);
  // pace color for a 7d point: windows tile weekly ending at resets7, so any
  // bucket t falls in the window starting at resets7 - k*7d. Ratio r = used% /
  // time-elapsed% → WindowBar verdict colors + severity floor. No reset info →
  // fall back to absolute zones.
  const R7 = resets7 ? (resets7 > 1e12 ? resets7 : resets7 * 1000) : 0;
  const pace7Color = (v: number, t: number) => {
    if (!R7) return zoneColor(v);
    const k = Math.max(1, Math.ceil((R7 - t) / SEVEN_D_MS));
    const timePct = Math.max(0, Math.min(1, (t - (R7 - k * SEVEN_D_MS)) / SEVEN_D_MS)) * 100;
    if (timePct < 2) return "#3fb950"; // window just reset — ratio would explode
    const r = v / timePct;
    let c = r > 1.1 ? "#f85149" : r > 0.9 ? "#d29922" : "#3fb950";
    if (v >= 90) c = "#f85149";
    else if (v > 80 && c === "#3fb950") c = "#d29922";
    return c;
  };
  const pace7Ratio = (v: number, t: number) => {
    if (!R7) return null;
    const k = Math.max(1, Math.ceil((R7 - t) / SEVEN_D_MS));
    const timePct = Math.max(0, Math.min(1, (t - (R7 - k * SEVEN_D_MS)) / SEVEN_D_MS)) * 100;
    return timePct < 2 ? null : v / timePct;
  };
  const segsOf = (val: (p: { r5: number; r7: number }) => number, color: (v: number, t: number) => string) => {
    const out: { d: string; c: string }[] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      out.push({
        d: `M${x(a.t).toFixed(1)},${y(val(a)).toFixed(1)} L${x(b.t).toFixed(1)},${y(val(b)).toFixed(1)}`,
        c: color(Math.max(val(a), val(b)), b.t),
      });
    }
    return out;
  };
  const segs = segsOf((p) => p.r5 ?? 0, (v) => zoneColor(v));
  const segs7 = segsOf((p) => p.r7 ?? 0, pace7Color);
  const last = pts[pts.length - 1];
  const hp = hi != null ? pts[hi] : null;
  const leftPct = hp ? (x(hp.t) / W) * 100 : 0;
  const dayName = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return (
    <div className="mt-2 pt-1.5 border-t border-border">
      <div className="flex items-center justify-between text-[10px] text-dim mb-0.5">
        <span>utilization · 14d (2×7d cycles) · 0–{Math.round(yMax)}%</span>
        <span className="tabular-nums">
          <span className="font-bold" style={{ color: zoneColor(last.r5 ?? 0) }}>5h {last.r5 ?? 0}%</span>
          <span className="opacity-40"> · </span>
          <span className="font-bold" style={{ color: pace7Color(last.r7 ?? 0, last.t) }}
            title="7d color = pace vs window time (used% ÷ elapsed%): >1.1× red, >0.9× amber">
            7d {last.r7 ?? 0}%{(() => { const r = pace7Ratio(last.r7 ?? 0, last.t); return r ? ` ${r.toFixed(1)}×` : ""; })()}
          </span>
        </span>
      </div>
      <div className="relative">
        {hp && (
          <div className="absolute -top-1 z-20 -translate-x-1/2 -translate-y-full pointer-events-none whitespace-nowrap
                          rounded-md bg-black/90 border border-border px-2 py-1 text-[10px] leading-tight shadow-lg"
            style={{ left: `${Math.min(Math.max(leftPct, 8), 92)}%` }}>
            <div className="tabular-nums font-bold">
              <span style={{ color: zoneColor(hp.r5 ?? 0) }}>5h {hp.r5 ?? 0}%</span>
              <span className="text-dim font-normal"> · </span>
              <span style={{ color: pace7Color(hp.r7 ?? 0, hp.t) }}>
                7d {hp.r7 ?? 0}%{(() => { const r = pace7Ratio(hp.r7 ?? 0, hp.t); return r ? ` ${r.toFixed(1)}×` : ""; })()}
              </span>
            </div>
            <div className="text-gray-300 tabular-nums">{fmtTime(hp.t)} · {ago(hp.t)}</div>
            <div className="text-dim">{dayName(hp.t)}</div>
          </div>
        )}
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-7" preserveAspectRatio="none"
          onMouseLeave={() => setHi(null)}>
          {segs7.map((s, i) => <path key={`7-${i}`} d={s.d} fill="none" stroke={s.c} strokeWidth="1.2" strokeDasharray="3 2" opacity="0.9" />)}
          {segs.map((s, i) => <path key={i} d={s.d} fill="none" stroke={s.c} strokeWidth="1.5" />)}
          {hp && <>
            <line x1={x(hp.t)} y1="0" x2={x(hp.t)} y2={H} stroke="#8b949e" strokeWidth="0.5" strokeDasharray="2 2" />
            <circle cx={x(hp.t)} cy={y(hp.r5 ?? 0)} r="2.2" fill={zoneColor(hp.r5 ?? 0)} stroke="#0d1117" strokeWidth="0.6" />
            <circle cx={x(hp.t)} cy={y(hp.r7 ?? 0)} r="2.2" fill={pace7Color(hp.r7 ?? 0, hp.t)} stroke="#0d1117" strokeWidth="0.6" />
          </>}
          <circle cx={x(last.t)} cy={y(last.r5 ?? 0)} r="1.8" fill={zoneColor(last.r5 ?? 0)} />
          <circle cx={x(last.t)} cy={y(last.r7 ?? 0)} r="1.8" fill={pace7Color(last.r7 ?? 0, last.t)} />
          {/* invisible hover targets — one column per sample */}
          {pts.map((p, i) => {
            const prev = i > 0 ? x(pts[i - 1].t) : x(p.t);
            const next = i < pts.length - 1 ? x(pts[i + 1].t) : x(p.t);
            const l = (prev + x(p.t)) / 2, r = (x(p.t) + next) / 2;
            return <rect key={i} x={l} y="0" width={Math.max(r - l, 1)} height={H} fill="transparent"
              onMouseEnter={() => setHi(i)} />;
          })}
        </svg>
      </div>
    </div>
  );
}

// Shared 5s ticker for live gauge accrual.
function useNow(ms = 5000) {
  const [n, setN] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setN(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return n;
}
// Recent upward slope (%/ms) from the last two sparkline buckets — the basis
// for crawling the gauge between samples. Downward/flat → 0 (never crawl down;
// resets are step events by nature).
function slopeOf(pts: { t: number; r5: number; r7: number }[] | undefined, k: "r5" | "r7"): number {
  if (!pts || pts.length < 2) return 0;
  const b = pts[pts.length - 1], a = pts[pts.length - 2];
  const dv = (b[k] ?? 0) - (a[k] ?? 0), dt = b.t - a.t;
  return dt > 0 && dv > 0 ? dv / dt : 0;
}
// Crawl base + slope·dt, capped at +3% and 15min of extrapolation so an account
// that just went idle can't overshoot far before the next real sample corrects.
const creep = (base: number, slope: number, dt: number) =>
  slope > 0 && dt > 0 ? Math.min(base + slope * Math.min(dt, 15 * 60 * 1000), base + 3, 100) : base;

// One account card — no toggle anywhere: both window gauges AND both sparkline
// series always show together. Gauges accrue live between
// samples.
function AccountCard({ a, vel, pts }: { a: AccountUsage; vel?: AccountVelocity; pts?: { t: number; r5: number; r7: number }[] }) {
  const FIVE_H = 5 * 3600 * 1000, SEVEN_D = 7 * 86400 * 1000;
  const e5 = toMs(a.rate_5h_resets_at), e7 = toMs(a.rate_7d_resets_at);
  const now = useNow();
  const dt = now - (a.last_seen || now);
  const live5 = creep(a.rate_5h_pct || 0, slopeOf(pts, "r5"), dt);
  const live7 = creep(a.rate_7d_pct || 0, slopeOf(pts, "r7"), dt);
  return (
    <div className="bg-card border border-border rounded-xl p-4">
      <div className="flex items-center justify-between mb-3">
        <span className="text-purple font-bold flex items-center gap-2">{a.account} <StaleBadge lastSeen={a.last_seen} /></span>
        <span className="text-xs text-dim">{modelShort(a.model)} · {ago(a.last_seen)}</span>
      </div>
      <WindowBar label="5h" pct={a.rate_5h_pct} livePct={live5} startMs={e5 ? e5 - FIVE_H : 0} endMs={e5} />
      <WindowBar label="7d · weekly" pct={a.rate_7d_pct} livePct={live7} startMs={e7 ? e7 - SEVEN_D : 0} endMs={e7} weekly />
      <BurnRow v={vel} />
      <Spark pts={pts} resets7={e7} />
    </div>
  );
}

// Staleness: how long since this account last reported (>15m = stale amber, >2h red)
function StaleBadge({ lastSeen }: { lastSeen: number }) {
  const age = Date.now() - (lastSeen || 0);
  if (!lastSeen || age < 15 * 60 * 1000) return null;
  const red = age > 2 * 3600 * 1000;
  return (
    <span className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${red ? "bg-danger/20 text-danger" : "bg-warn/20 text-warn"}`}
      title="no telemetry from this account recently — numbers may be stale">
      ⚠ ค้าง {ago(lastSeen)}
    </span>
  );
}

// Pooled REAL token usage this 5h window (from local transcripts, ccusage-style).
// One row per machine — all accounts share the machine's sessions.
function TranscriptPoolCard() {
  const rows = useTranscriptPool();
  if (!rows.length) return null;
  const fmtM = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : `${n}`;
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {rows.map((p: any) => {
        const stale = Date.now() - p.updated_at > 2 * 3600 * 1000;
        return (
          <div key={p.machine} className="bg-card border border-border rounded-xl p-4">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-bold text-gray-300">🧮 transcript pool · <span className="text-purple">{p.machine}</span></span>
              <span className="text-xs text-dim">real tokens this 5h window · {ago(p.updated_at)}{stale ? " ⚠" : ""}</span>
            </div>
            <div className="flex items-baseline gap-2 mb-2">
              <span className="text-3xl font-extrabold text-gray-100 tabular-nums">{fmtM(p.tokens)}</span>
              <span className="text-dim text-sm">tokens</span>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="bg-surface rounded-lg py-2"><div className="text-[10px] text-dim">messages</div><div className="font-bold tabular-nums">{p.messages.toLocaleString()}</div></div>
              <div className="bg-surface rounded-lg py-2"><div className="text-[10px] text-dim">burn / hr</div><div className="font-bold tabular-nums">{fmtM(p.burn_per_hr)}</div></div>
              <div className="bg-surface rounded-lg py-2"><div className="text-[10px] text-dim">5h resets in</div><div className="font-bold tabular-nums">{p.resets_at > Date.now() ? fmtRemain(p.resets_at - Date.now()) : "—"}</div></div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Fable usage (from Claude Code transcripts, not ccusage) ──
// Every assistant line in ~/.claude/projects/**/*.jsonl names its model; the
// publisher sums tokens per (day, model, session) and the server maps each
// session to its account through the statusline telemetry.
const isFable = (m: string) => m.includes("fable");
const tokSum = (r: { input: number; output: number; cache_create: number; cache_read: number }) => r.input + r.output + r.cache_create + r.cache_read;

type FableShare = { msgs: number; today: number; share: number };
// Fable's share of each account's tokens over the last 7 days.
function useFableShare(): Record<string, FableShare> {
  const data = useModelUsage(7);
  const out: Record<string, FableShare> = {};
  if (!data) return out;
  const today = new Date().toLocaleDateString("sv-SE");
  const all: Record<string, number> = {}, fab: Record<string, number> = {};
  for (const r of data.rows) {
    const k = r.account || "";
    const t = tokSum(r);
    all[k] = (all[k] || 0) + t;
    if (!isFable(r.model)) continue;
    fab[k] = (fab[k] || 0) + t;
    const f = (out[k] ||= { msgs: 0, today: 0, share: 0 });
    f.msgs += r.msgs;
    if (r.day === today) f.today += r.msgs;
  }
  for (const k in out) out[k].share = all[k] ? (fab[k] / all[k]) * 100 : 0;
  return out;
}

// Segmented bar: 20 cells, filled cells = Fable share (any use shows at least one).
function FableBar({ f }: { f: FableShare }) {
  const cells = 20;
  const on = Math.max(1, Math.round((f.share / 100) * cells));
  return (
    <div className="flex items-center gap-2 mt-1" title={`Fable: ${f.share.toFixed(1)}% of this account's tokens over 7 days · ${f.msgs} messages (${f.today} today)`}>
      <div className="flex gap-px flex-1 max-w-[220px]">
        {Array.from({ length: cells }, (_, i) => (
          <span key={i} className={`h-1.5 flex-1 rounded-[1px] ${i < on ? "bg-fuchsia-400" : "bg-zinc-800"}`} />
        ))}
      </div>
      <span className="text-[10px] tabular-nums text-fuchsia-300 whitespace-nowrap">
        Fable {f.share < 1 ? f.share.toFixed(1) : Math.round(f.share)}% · {f.msgs.toLocaleString()} msgs{f.today ? ` · +${f.today} today` : ""}
      </span>
    </div>
  );
}

// ── 7-day pace board (Avengers-style, ARRA-01/avengers js/core.jsx AccountRow) ──
// One row per account: 7d usage bar, a violet mark where usage SHOULD be now if
// the week's 100% were spent evenly (100% ÷ 7d × elapsed), a %/h pace badge and
// the reset countdown. Fill past the mark = burning ahead of budget.
const WEEK_MS = 7 * 86400 * 1000;
const TARGET_PER_H = 100 / 168; // 0.595 %/h = 14.3 %/day

// Colour by position against the budget mark, not by raw %: red only once the
// fill passes the mark (used > expected, i.e. pace > 1.0x). 98% at 94% elapsed
// is red; 83% at 85% elapsed is not. Amber = within 15% under the mark.
function paceBarColors(pct: number, markPct: number) {
  const red = { bg: "from-red-900 to-red-600", text: "text-red-300" };
  const amber = { bg: "from-amber-900 to-amber-600", text: "text-amber-200" };
  const green = { bg: "from-emerald-900 to-emerald-600", text: "text-emerald-300" };
  if (!(markPct > 0)) return pct >= 100 ? red : pct >= 80 ? amber : green; // no reset time known
  if (pct > markPct) return red;
  if (pct >= markPct * 0.85) return amber;
  return green;
}

function PaceRow({ a, vel, now, fable }: { a: AccountUsage; vel?: AccountVelocity; now: number; fable?: FableShare }) {
  const end = toMs(a.rate_7d_resets_at);
  const pct = Math.max(0, Math.min(a.rate_7d_pct || 0, 100));
  const start = end ? end - WEEK_MS : 0;
  const elapsedH = end ? Math.max(0, (now - start) / 3600000) : 0;
  const markPct = end ? Math.min(Math.max(((now - start) / WEEK_MS) * 100, 0), 100) : 0;
  const c = paceBarColors(pct, markPct);
  // %/h: measured 1d burn (fallback 3d), else the window average so far
  // a burn needs ≥2 samples over ≥6h to mean anything — one sample always reads 0
  const ok = (b?: { days: number; samples?: number } | null) => !!b && (b.samples ?? 0) >= 2 && b.days >= 0.25;
  const b1 = vel?.burns?.["1d"], b3 = vel?.burns?.["3d"];
  const burn = ok(b1) ? b1! : ok(b3) ? b3! : null;
  const measured = burn != null;
  const perH = measured ? burn!.rate / 24 : elapsedH > 0.5 ? pct / elapsedH : null;
  const verdict = perH == null ? null : perH > TARGET_PER_H * 1.15 ? "over" : perH < TARGET_PER_H * 0.85 ? "under" : "on";
  const badge = verdict === "over" ? "bg-amber-500/20 text-amber-400"
    : verdict === "on" ? "bg-zinc-700/50 text-zinc-400" : "bg-emerald-500/20 text-emerald-400";
  const active = a.last_seen && now - a.last_seen < 5 * 60 * 1000;
  const stale = !a.last_seen || now - a.last_seen > 30 * 60 * 1000;
  const e = end ? fmtDT(end) : null;
  return (
    <div className="grid grid-cols-[90px_44px_1fr_auto] gap-x-3 items-center py-2.5 border-b border-border/60 last:border-0">
      <div className="text-sm font-bold text-gray-300 leading-tight">
        <span className={`inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle ${stale ? "bg-warn" : "bg-ok"}`} />
        {a.account}
        <div className={`font-normal text-[10px] ml-3 ${stale ? "text-warn" : "text-dim"}`}>{ago(a.last_seen)}</div>
        {active && <div className="font-normal text-[10px] ml-3 text-amber-400">⚡active</div>}
        {perH != null && <div className="font-normal text-[10px] ml-3 text-cyan-400">+{perH.toFixed(2)}%/h</div>}
      </div>
      <div className={`text-right text-sm font-bold tabular-nums ${c.text}`}>{a.rate_7d_pct ?? 0}%</div>
      <div>
        <div className="relative h-6 bg-zinc-900 rounded overflow-hidden">
          <div className={`h-full bg-gradient-to-r ${c.bg} rounded transition-all duration-500`}
            style={{ width: `${pct}%`, minWidth: pct > 0 ? "10px" : 0 }} />
          {markPct > 0 && (
            <div className="absolute top-0 h-full w-0.5 bg-violet-400/80 rounded"
              style={{ left: `${markPct}%` }} title={`budget mark: ${markPct.toFixed(0)}% (100% ÷ 7d × elapsed)`} />
          )}
        </div>
        {fable && fable.msgs > 0 && <FableBar f={fable} />}
      </div>
      <div className="text-xs text-right tabular-nums whitespace-nowrap">
        {end && end > now ? <strong className="text-gray-200">{rlSegment(a.rate_7d_pct || 0, end, WIN_7D, now / 1000)}</strong> : <span className="text-dim">—</span>}
        {e && <span className="text-dim text-[10px] ml-1">({e.date} {e.time})</span>}
        {perH != null && (
          <span className={`ml-1.5 text-[10px] px-1 py-0.5 rounded ${badge}`}
            title={measured ? "measured burn (last day)" : "average since the window opened"}>
            {measured ? "" : "~"}{perH.toFixed(1)}%/h
          </span>
        )}
      </div>
    </div>
  );
}

function PaceBoard({ rows, vel }: { rows: AccountUsage[]; vel: Record<string, AccountVelocity> }) {
  const now = useNow();
  const fable = useFableShare();
  if (!rows.length) return null;
  const sorted = [...rows].sort((a, b) => (toMs(a.rate_7d_resets_at) || Infinity) - (toMs(b.rate_7d_resets_at) || Infinity));
  return (
    <div className="bg-card border border-border rounded-xl p-4">
      <div className="flex items-center justify-between mb-1">
        <span className="text-sm font-bold text-gray-300">7-DAY WINDOW <span className="text-dim font-normal">— pace vs 100% ÷ 7d</span></span>
        <span className="text-[10px] text-dim flex items-center gap-1.5">
          <span className="inline-block w-0.5 h-3 bg-violet-400/80" /> budget mark · target {TARGET_PER_H.toFixed(2)}%/h
          <span className="inline-block w-3 h-1.5 bg-fuchsia-400 rounded-[1px] ml-2" /> Fable share of tokens, 7d
        </span>
      </div>
      <div className="grid grid-cols-[90px_44px_1fr_auto] gap-x-3 text-[10px] text-dim border-b border-border pb-1 mb-1">
        <span>Account</span><span className="text-right">%</span><span>Usage</span><span className="text-right">Resets in</span>
      </div>
      {sorted.map((a) => <PaceRow key={a.account} a={a} vel={vel[a.account]} now={now} fable={fable[a.account]} />)}
    </div>
  );
}

// ── Cost tab: heat ledger over "npx ccusage daily --by-agent" ─────────────
// One row per day, newest first: exact cost + a stacked agent bar scaled to the
// range's peak day; a day folds open into its per-agent ccusage rows. Every
// number is ccusage's own (rows from /api/ccusage/table), nothing derived but
// shares and bar widths.
const AGENT_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", "pi-agent": "pi-agent", pi: "pi-agent", zcode: "ZCode", antigravity: "Antigravity", opencode: "OpenCode", hermes: "Hermes" };
const AGENT_FILL: Record<string, string> = { claude: "bg-purple", codex: "bg-cyan", antigravity: "bg-accent" };
const AGENT_TEXT: Record<string, string> = { claude: "text-purple", codex: "text-cyan", antigravity: "text-accent" };
const fillOf = (a: string) => AGENT_FILL[a] || "bg-dim";
const textOf = (a: string) => AGENT_TEXT[a] || "text-dim";
const n0 = (v: number | null | undefined) => (v ?? 0).toLocaleString("en-US");
const usd = (v: number | null | undefined) => `$${(v ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const shortModel = (m: string) => m.replace(/^claude-/, "");
const todayYmd = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

function Chevron({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"
      className={`transition-transform duration-200 ease-out ${open ? "rotate-90" : ""}`}>
      <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

type CcRow = { day: string; agent: string; models: string[]; input_tokens: number; output_tokens: number;
  cache_create: number; cache_read: number; total_tokens: number; cost_usd: number };

function LedgerDay({ day, all, agents, peak, isPeak, isToday, open, onToggle }: {
  day: string; all: CcRow; agents: CcRow[]; peak: number; isPeak: boolean; isToday: boolean; open: boolean; onToggle: () => void;
}) {
  const width = peak > 0 ? (all.cost_usd / peak) * 100 : 0;
  const sorted = [...agents].sort((a, b) => b.cost_usd - a.cost_usd);
  return (
    <li className="border-b border-border/70 last:border-0">
      <button type="button" onClick={onToggle} aria-expanded={open}
        className="w-full grid grid-cols-[minmax(0,1fr)_auto_1.25rem] sm:grid-cols-[8.5rem_9rem_minmax(0,1fr)_7rem_1.25rem] items-center gap-x-4 gap-y-2 px-4 py-3 text-left hover:bg-surface/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent">
        <span className="tabular-nums text-sm text-gray-300 flex items-center gap-2 whitespace-nowrap">
          {isToday && <span className="inline-block w-1.5 h-1.5 rounded-full bg-ok animate-pulse" title="today, still accruing" />}
          {day}
          {isPeak && <span className="hidden sm:inline text-[10px] font-bold text-warn tracking-wide">PEAK</span>}
        </span>
        <span className={`tabular-nums text-right font-bold leading-none ${isPeak ? "text-warn text-2xl" : "text-gray-100 text-xl"}`}>
          {usd(all.cost_usd)}
        </span>
        <span className="relative h-4 rounded-sm bg-surface overflow-hidden col-span-3 row-start-2 sm:col-span-1 sm:row-start-auto" title={sorted.map((a) => `${AGENT_LABEL[a.agent] || a.agent} ${usd(a.cost_usd)}`).join(" · ")}>
          <span className="ledger-bar absolute inset-y-0 left-0 flex" style={{ width: `${width}%` }}>
            {sorted.map((a) => (
              <span key={a.agent} className={`h-full ${fillOf(a.agent)} first:rounded-l-sm last:rounded-r-sm`}
                style={{ width: `${all.cost_usd > 0 ? (a.cost_usd / all.cost_usd) * 100 : 0}%` }} />
            ))}
          </span>
        </span>
        <span className="hidden sm:block text-right text-xs tabular-nums text-dim">{(all.total_tokens / 1e9).toFixed(2)}B tok</span>
        <span className="text-dim justify-self-end row-start-1 col-start-3 sm:row-start-auto sm:col-start-auto"><Chevron open={open} /></span>
      </button>
      {open && (
        <div className="px-4 pb-4 pt-1">
          <div className="rounded-lg bg-surface/60 border border-border/70 divide-y divide-border/60">
            {sorted.map((a) => (
              <div key={a.agent} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[9rem_6.5rem_4rem_minmax(0,1fr)] items-start gap-x-4 gap-y-1 px-3 py-2.5 text-sm">
                <span className="flex items-center gap-2 font-bold text-gray-200">
                  <span className={`inline-block w-2.5 h-2.5 rounded-sm ${fillOf(a.agent)}`} />
                  {AGENT_LABEL[a.agent] || a.agent}
                </span>
                <span className="tabular-nums text-right text-gray-100">{usd(a.cost_usd)}</span>
                <span className={`hidden sm:block tabular-nums text-right text-xs pt-0.5 ${textOf(a.agent)}`}>
                  {all.cost_usd > 0 ? `${((a.cost_usd / all.cost_usd) * 100).toFixed(1)}%` : "—"}
                </span>
                <div className="col-span-2 sm:col-span-1 min-w-0">
                  <div className="flex flex-wrap gap-1">
                    {a.models.map((m) => (
                      <span key={m} className="px-1.5 py-0.5 rounded bg-card border border-border text-[11px] text-gray-300">{shortModel(m)}</span>
                    ))}
                  </div>
                  <div className="mt-1 text-[11px] tabular-nums text-dim">
                    in {n0(a.input_tokens)} · out {n0(a.output_tokens)} · cache {n0(a.cache_create)} / {n0(a.cache_read)} · total {n0(a.total_tokens)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </li>
  );
}

// Year heatmap: every stored ccusage day as one cell, weeks left→right,
// Mon→Sun top→bottom. Shade = the day's cost quintile among spend days
// (gold token at 5 strengths); the peak day carries a ring. Click opens the
// same per-agent panel the ledger uses.
const HEAT_STEP = ["bg-warn/15", "bg-warn/35", "bg-warn/55", "bg-warn/80", "bg-warn"];
const ymdOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function CostHeatmap({ rows, onPick, picked }: { rows: CcRow[]; onPick: (d: string) => void; picked: string | null }) {
  const cost: Record<string, number> = {};
  for (const r of rows) if (r.agent === "all") cost[r.day] = r.cost_usd;
  const days = Object.keys(cost).sort();
  const vals = days.map((d) => cost[d]).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] ?? 0;
  const cuts = [q(0.2), q(0.4), q(0.6), q(0.8)];
  const step = (v: number) => (v <= 0 ? -1 : cuts.filter((c) => v > c).length);
  const peak = vals[vals.length - 1] ?? 0;
  // grid from the Monday on/before the first day through today
  const start = new Date((days[0] ?? ymdOf(new Date())) + "T00:00:00");
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const end = new Date(); end.setHours(0, 0, 0, 0);
  const weeks: Date[][] = [];
  for (const d = new Date(start); d <= end; ) {
    const w: Date[] = [];
    for (let i = 0; i < 7; i++) { w.push(new Date(d)); d.setDate(d.getDate() + 1); }
    weeks.push(w);
  }
  const monthAt = (w: Date[]) => { const f = w.find((d) => d.getDate() === 1); return f ? f.toLocaleString("en-US", { month: "short" }) : ""; };
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = scroller.current; if (el) el.scrollLeft = el.scrollWidth; }, [weeks.length]);
  if (!days.length) return null;
  const legend = ["< " + usd(cuts[0]), usd(cuts[0]) + "+", usd(cuts[1]) + "+", usd(cuts[2]) + "+", usd(cuts[3]) + "+"];
  return (
    <div className="space-y-3">
      {/* fills the header's width: week columns share it evenly; narrow screens scroll to the newest weeks */}
      <div ref={scroller} className="overflow-x-auto pb-1">
        <div className="grid gap-[3px]" style={{ gridTemplateColumns: `1.75rem repeat(${weeks.length}, minmax(0.8rem, 1fr))` }}>
          <span />
          {weeks.map((w, i) => <span key={i} className="text-[10px] text-dim leading-none h-3 whitespace-nowrap">{monthAt(w)}</span>)}
          {[0, 1, 2, 3, 4, 5, 6].map((wd) => (
            <Fragment key={wd}>
              <span className="text-[10px] text-dim leading-[0.9rem]">{wd % 2 === 0 ? ["Mon", "", "Wed", "", "Fri", "", "Sun"][wd] : ""}</span>
              {weeks.map((w, i) => {
                const d = w[wd], key = ymdOf(d), v = cost[key];
                if (d > end) return <span key={`${i}-${wd}`} />;
                const st = v != null ? step(v) : -1;
                const isPeak = v != null && v === peak && peak > 0;
                return (
                  <button key={`${i}-${wd}`} type="button" disabled={v == null}
                    onClick={() => onPick(key)} aria-pressed={picked === key}
                    aria-label={v != null ? `${key}: ${usd(v)}` : `${key}: no data`}
                    title={v != null ? `${key} · ${usd(v)}` : `${key} · no data`}
                    className={`w-full h-[0.9rem] rounded-[2px] ${st < 0 ? "bg-surface/70" : HEAT_STEP[st]} ${isPeak ? "ring-1 ring-warn ring-offset-1 ring-offset-card" : ""} ${picked === key ? "outline-2 outline-accent outline-offset-1" : ""} enabled:hover:outline-1 enabled:hover:outline-gray-300 focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default`} />
                );
              })}
            </Fragment>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-dim tabular-nums">
        <span className="flex items-center gap-1"><span className="inline-block w-[0.8rem] h-[0.8rem] rounded-[2px] bg-surface border border-border" /> no data</span>
        {HEAT_STEP.map((c, i) => (
          <span key={c} className="flex items-center gap-1"><span className={`inline-block w-[0.8rem] h-[0.8rem] rounded-[2px] ${c}`} /> {legend[i]}</span>
        ))}
        <span className="flex items-center gap-1"><span className="inline-block w-[0.8rem] h-[0.8rem] rounded-[2px] bg-warn ring-1 ring-warn ring-offset-1 ring-offset-card" /> peak {usd(peak)}</span>
      </div>
    </div>
  );
}

// the whole ccusage history, fetched once a minute; the header strip and the Cost tab both read it
function useCcTable() {
  const [data, setData] = useState<any>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try { const r = await fetch(`/api/ccusage/table?days=all`); if (r.ok && alive) setData(await r.json()); } catch {}
    };
    load();
    const id = setInterval(load, 60000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  return data;
}

// Year of spend, in the header on every tab: the total, then one cell per day.
// Click a day to open its breakdown right under the strip.
function CostStrip() {
  const data = useCcTable();
  const [picked, setPicked] = useState<string | null>(null);
  const allRows: CcRow[] = data?.rows || [];
  if (!data || !allRows.length) return null;
  const at = data.all_time;
  const allOf = (d: string) => allRows.find((r) => r.day === d && r.agent === "all");
  const agentsOf = (d: string) => allRows.filter((r) => r.day === d && r.agent !== "all");
  const peakAll = Math.max(0, ...allRows.filter((r) => r.agent === "all").map((r) => r.cost_usd));
  const today = todayYmd();
  return (
    <section className="mt-4 pt-4 border-t border-border/60" aria-label="Spend by day, all time">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-3">
        <span className="text-2xl font-bold text-warn tabular-nums leading-none">{at?.cost_usd != null ? usd(at.cost_usd) : "—"}</span>
        <span className="text-xs text-gray-300">spent since {at?.first_day ?? "—"} across {at?.days ?? 0} days</span>
        <span className="text-xs text-dim">· ccusage on {(data.machines || []).map((m: any) => `${m.machine} (${ago(m.updated_at)})`).join(", ") || "—"}</span>
      </div>
      <CostHeatmap rows={allRows} picked={picked} onPick={(d) => setPicked((p) => (p === d ? null : d))} />
      {picked && allOf(picked) && (
        <div className="mt-3 bg-card border border-border rounded-xl overflow-hidden">
          <ul>
            <LedgerDay day={picked} all={allOf(picked)!} agents={agentsOf(picked)} peak={peakAll}
              isPeak={allOf(picked)!.cost_usd === peakAll} isToday={picked === today} open={true} onToggle={() => setPicked(null)} />
          </ul>
        </div>
      )}
    </section>
  );
}

function CostTab() {
  const [range, setRange] = useState<string>("14");
  const data = useCcTable();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // the year heatmap and the all-time total sit in the header on every tab;
  // this tab is the day ledger for the chosen range

  const allRows: CcRow[] = data?.rows || [];
  const since = range === "all" ? "" : ymdOf(new Date(Date.now() - (Number(range) - 1) * 86400000));
  const rows = since ? allRows.filter((r) => r.day >= since) : allRows;
  const days = [...new Set(rows.map((r) => r.day))].sort().reverse();
  const allOfIn = (src: CcRow[], d: string) => src.find((r) => r.day === d && r.agent === "all");
  const allOf = (d: string) => allOfIn(allRows, d);
  const agentsOf = (d: string) => allRows.filter((r) => r.day === d && r.agent !== "all");
  const peak = Math.max(0, ...days.map((d) => allOf(d)?.cost_usd || 0));
  const peakDay = days.find((d) => (allOf(d)?.cost_usd || 0) === peak && peak > 0);
  const byAgent: Record<string, number> = {};
  for (const r of rows) if (r.agent !== "all") byAgent[r.agent] = (byAgent[r.agent] || 0) + r.cost_usd;
  const legend = Object.entries(byAgent).sort((a, b) => b[1] - a[1]);
  const sum = (k: keyof CcRow) => rows.filter((r) => r.agent === "all").reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const tot = { input_tokens: sum("input_tokens"), output_tokens: sum("output_tokens"), cache_create: sum("cache_create"),
    cache_read: sum("cache_read"), total_tokens: sum("total_tokens"), cost_usd: sum("cost_usd") };
  const rangeLabel = range === "all" ? "all time" : `last ${range} days`;
  const today = todayYmd();

  return (
    <div className="space-y-5">
      <style>{`
        @keyframes ledger-grow { from { transform: scaleX(0); } to { transform: scaleX(1); } }
        .ledger-bar { transform-origin: left center; animation: ledger-grow 700ms cubic-bezier(0.16, 1, 0.3, 1) both; }
        @media (prefers-reduced-motion: reduce) { .ledger-bar { animation: none; } }
      `}</style>

      {!data ? <div className="text-dim text-sm">loading…</div> : !allRows.length ? (
        <div className="text-dim text-sm py-10 text-center">No cost data yet. Run <code>contrib/ccusage-inject.sh</code> on a machine that has used Claude Code and its days appear here.</div>
      ) : (
        <>
          {/* bottom: the day ledger for the chosen range */}
          <section className="space-y-4" aria-label="Day ledger">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
                <span className="text-gray-300 tabular-nums"><span className="font-bold text-gray-100">{usd(tot.cost_usd)}</span> {rangeLabel}</span>
                {legend.map(([a, c]) => (
                  <span key={a} className="flex items-center gap-1.5 tabular-nums text-dim">
                    <span className={`inline-block w-2.5 h-2.5 rounded-sm ${fillOf(a)}`} />
                    <span className="text-gray-300">{AGENT_LABEL[a] || a}</span> {usd(c)}
                    <span>({tot.cost_usd ? ((c / tot.cost_usd) * 100).toFixed(1) : "0"}%)</span>
                  </span>
                ))}
              </div>
              <div className="flex gap-1" role="group" aria-label="Date range">
                {[["7", "7d"], ["14", "14d"], ["30", "30d"], ["90", "90d"], ["all", "all"]].map(([k, l]) => (
                  <button key={k} type="button" onClick={() => setRange(k)} aria-pressed={range === k}
                    className={`px-3 py-1.5 rounded text-xs border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${range === k ? "bg-accent text-surface border-accent font-bold" : "border-border text-dim hover:text-gray-200 hover:border-dim"}`}>{l}</button>
                ))}
              </div>
            </div>
            <div className="bg-card border border-border rounded-xl overflow-hidden">
              <ul>
                {days.map((d) => {
                  const all = allOfIn(rows, d);
                  if (!all) return null;
                  return (
                    <LedgerDay key={d} day={d} all={all} agents={agentsOf(d)} peak={peak}
                      isPeak={d === peakDay} isToday={d === today} open={!!open[d]}
                      onToggle={() => setOpen((o) => ({ ...o, [d]: !o[d] }))} />
                  );
                })}
              </ul>
              <div className="border-t border-border bg-surface/60 px-4 py-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 items-baseline">
                <div className="text-xs tabular-nums text-dim">
                  <span className="font-bold text-gray-200 mr-2">Total · {rangeLabel}</span>
                  in {n0(tot.input_tokens)} · out {n0(tot.output_tokens)} · cache {n0(tot.cache_create)} / {n0(tot.cache_read)} · total {n0(tot.total_tokens)}
                </div>
                <div className="text-xl font-bold text-warn tabular-nums">{usd(tot.cost_usd)}</div>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function UsageTab() {
  const rows = useAccountUsage();
  const vel = useAccountVelocity();
  const spark = useUsageSparkline();
  // sort by 7d (weekly) reset time ascending — soonest-to-reset on top
  const sorted = [...rows].sort(
    (a, b) => (toMs(a.rate_7d_resets_at) || Infinity) - (toMs(b.rate_7d_resets_at) || Infinity)
  );
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold text-gray-300">
          Account Usage Windows <span className="text-dim font-normal">— 5h &amp; 7d, live</span>
        </h2>
        <span className="text-xs text-dim flex items-center gap-1.5">
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-ok animate-pulse" /> live · {rows.length} accounts · 3s
        </span>
      </div>
      <PaceBoard rows={rows} vel={vel} />
      <TranscriptPoolCard />
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {sorted.map((a) => (
          <AccountCard key={a.account} a={a} vel={vel[a.account]} pts={spark[a.account]} />
        ))}
      </div>
      {rows.length === 0 && (
        <div className="text-dim text-sm py-10 text-center">
          No window data yet — needs the 5h/7d <code>resets_at</code> fields flowing from telemetry
          (start argus-server + telegraf, then wait for the next statusline publish).
        </div>
      )}
    </div>
  );
}

function AnalyticsTab() {
  const [modelChanges, setModelChanges] = useState<any[]>([]);
  const [accountSummary, setAccountSummary] = useState<any[]>([]);
  const [accountHistory, setAccountHistory] = useState<any[]>([]);
  const [selectedAccount, setSelectedAccount] = useState("");

  useEffect(() => {
    fetch("/api/model-changes").then(r => r.json()).then(setModelChanges).catch(() => {});
    fetch("/api/account-summary").then(r => r.json()).then(setAccountSummary).catch(() => {});
  }, []);

  useEffect(() => {
    if (!selectedAccount) return;
    fetch(`/api/account-history?account=${encodeURIComponent(selectedAccount)}`)
      .then(r => r.json()).then(setAccountHistory).catch(() => {});
  }, [selectedAccount]);

  return (
    <div className="space-y-6">
      {/* Account Summary Cards */}
      <div>
        <h2 className="text-sm font-bold text-gray-300 mb-3">Accounts</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {accountSummary.map((a: any) => {
            const pct = a.max_rate_7d || 0;
            const color = pct > 80 ? "border-danger/40" : pct > 50 ? "border-warn/40" : "border-ok/40";
            const isSelected = selectedAccount === a.account;
            return (
              <div key={a.account}
                onClick={() => setSelectedAccount(a.account)}
                className={`bg-card border ${isSelected ? "border-accent" : color} rounded-xl px-4 py-3 cursor-pointer hover:border-gray-500 transition-colors`}>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-purple font-bold text-sm">{a.account}</span>
                  <span className="text-dim text-xs">{a.sessions} sessions</span>
                </div>
                <div className="flex items-center gap-2 mb-1">
                  <span className="w-full h-2 rounded-full bg-border overflow-hidden">
                    <span className={`block h-full rounded-full ${pct > 80 ? "bg-danger" : pct > 50 ? "bg-warn" : "bg-ok"}`} style={{ width: `${pct}%` }} />
                  </span>
                  <span className="text-xs tabular-nums text-dim w-8">{pct}%</span>
                </div>
                <div className="flex justify-between text-xs text-dim">
                  <span>{fmtCost(a.total_cost)}</span>
                  <span>{a.oracles} oracles</span>
                </div>
                <div className="text-xs text-dim mt-1 truncate">models: {a.models_used}</div>
                {a.next_reset > 0 && <div className="text-xs text-dim mt-0.5">resets {fmtTime(a.next_reset)}</div>}
              </div>
            );
          })}
        </div>
      </div>

      {/* Account History (when selected) */}
      {selectedAccount && accountHistory.length > 0 && (
        <div>
          {/* SVG Chart — rate 7d over time */}
          <div className="bg-card border border-border rounded-xl p-4 mb-4">
            <h3 className="text-xs text-dim mb-2">Weekly Rate Limit — <span className="text-purple">{selectedAccount}</span></h3>
            <svg viewBox="0 0 800 120" className="w-full h-24">
              {(() => {
                const pts = [...accountHistory].reverse();
                if (pts.length < 2) return null;
                const maxT = pts[pts.length - 1].published_at;
                const minT = pts[0].published_at;
                const range = maxT - minT || 1;
                const path = pts.map((p: any, i: number) => {
                  const x = ((p.published_at - minT) / range) * 780 + 10;
                  const y = 110 - (p.rate_7d_pct / 100) * 100;
                  return `${i === 0 ? "M" : "L"}${x},${y}`;
                }).join(" ");
                const fill = path + ` L${((pts[pts.length-1].published_at - minT) / range) * 780 + 10},110 L10,110 Z`;
                return (
                  <>
                    <defs><linearGradient id="rg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#58a6ff" stopOpacity="0.3"/><stop offset="100%" stopColor="#58a6ff" stopOpacity="0"/></linearGradient></defs>
                    <line x1="10" y1="60" x2="790" y2="60" stroke="#30363d" strokeDasharray="4" />
                    <text x="795" y="63" fill="#8b949e" fontSize="9" textAnchor="end">50%</text>
                    <path d={fill} fill="url(#rg)" />
                    <path d={path} fill="none" stroke="#58a6ff" strokeWidth="2" />
                    {pts.map((p: any, i: number) => {
                      const x = ((p.published_at - minT) / range) * 780 + 10;
                      const y = 110 - (p.rate_7d_pct / 100) * 100;
                      return <circle key={i} cx={x} cy={y} r="2" fill="#58a6ff" />;
                    })}
                  </>
                );
              })()}
            </svg>
          </div>

          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-bold text-gray-300">
              History: <span className="text-purple">{selectedAccount}</span>
              <span className="text-dim font-normal ml-2">({accountHistory.length} data points)</span>
            </h2>
            <a href={`/api/export.csv?account=${encodeURIComponent(selectedAccount)}`}
              className="text-xs bg-card border border-border rounded px-2 py-1 text-accent hover:bg-gray-800">
              Export CSV
            </a>
          </div>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-[13px]">
              <thead>
                <tr>
                  <th className={TH}>Time</th>
                  <th className={TH}>Oracle</th>
                  <th className={TH}>Model</th>
                  <th className={TH}>Cost</th>
                  <th className={TH}>Rate 5h</th>
                  <th className={TH}>Rate 7d</th>
                  <th className={TH}>Context</th>
                  <th className={TH}>Lines</th>
                  <th className={TH}>Effort</th>
                </tr>
              </thead>
              <tbody>
                {accountHistory.slice(0, 50).map((r: any, i: number) => (
                  <tr key={i} className="border-b border-border hover:bg-card/80">
                    <td className="px-3 py-2 text-dim text-xs whitespace-nowrap">{fmtTime(r.published_at)}</td>
                    <td className="px-3 py-2 font-semibold">{r.oracle}</td>
                    <td className="px-3 py-2"><ModelBadge model={r.model} /></td>
                    <td className="px-3 py-2 tabular-nums">{fmtCost(r.cost_usd)}</td>
                    <td className="px-3 py-2"><PctBar value={r.rate_5h_pct} color="bg-purple" /></td>
                    <td className="px-3 py-2"><PctBar value={r.rate_7d_pct} color="bg-accent" /></td>
                    <td className="px-3 py-2"><PctBar value={r.context_used_pct} /></td>
                    <td className="px-3 py-2 text-dim tabular-nums">
                      <span className="text-ok">+{r.lines_added || 0}</span>{" "}
                      <span className="text-danger">-{r.lines_removed || 0}</span>
                    </td>
                    <td className="px-3 py-2 text-dim">{r.effort}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <CostPerDaySection />

      {/* Context Acceleration */}
      <ContextAccelSection />

      {/* Context by Project */}
      <ContextByProjectSection />

      {/* Model Changes */}
      <div>
        <h2 className="text-sm font-bold text-gray-300 mb-3">Model Changes</h2>
        {modelChanges.length === 0 ? (
          <div className="text-dim text-xs">No model changes detected yet</div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-[13px]">
              <thead>
                <tr>
                  <th className={TH}>Time</th>
                  <th className={TH}>Oracle</th>
                  <th className={TH}>From</th>
                  <th className={TH}></th>
                  <th className={TH}>To</th>
                  <th className={TH}>Session</th>
                  <th className={TH}>Cost</th>
                </tr>
              </thead>
              <tbody>
                {modelChanges.map((m: any, i: number) => (
                  <tr key={i} className="border-b border-border hover:bg-card/80">
                    <td className="px-3 py-2 text-dim text-xs whitespace-nowrap">{fmtTime(m.changed_at)}</td>
                    <td className="px-3 py-2 font-semibold">{m.oracle}</td>
                    <td className="px-3 py-2"><ModelBadge model={m.from_model} /></td>
                    <td className="px-3 py-2 text-dim">→</td>
                    <td className="px-3 py-2"><ModelBadge model={m.to_model} /></td>
                    <td className="px-3 py-2 font-mono text-xs text-dim">{m.session_id?.slice(0, 8)}</td>
                    <td className="px-3 py-2 tabular-nums">{fmtCost(m.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Export */}
      <div className="flex gap-3">
        <a href="/api/export.csv" className="bg-card border border-border rounded-lg px-4 py-2 text-xs text-accent hover:bg-gray-800 transition-colors">
          Export All CSV
        </a>
        {selectedAccount && (
          <a href={`/api/export.csv?account=${encodeURIComponent(selectedAccount)}`}
            className="bg-card border border-border rounded-lg px-4 py-2 text-xs text-purple hover:bg-gray-800 transition-colors">
            Export {selectedAccount} CSV
          </a>
        )}
      </div>
    </div>
  );
}

type Tab = "live" | "groups" | "history" | "oracles" | "analytics" | "usage" | "cost" | "setup";
const VALID_TABS: Tab[] = ["live", "groups", "history", "oracles", "analytics", "usage", "cost", "setup"];

// Live sessions grouped by account / project / repo / machine — answers
// "ตอนนี้ account ไหนถูกใช้อยู่ ที่ project/path/repo ไหน" at a glance.
function GroupsTab() {
  const { sessions } = useLive();
  const [mode, setMode] = useState<"account" | "project" | "repo" | "machine">("account");
  const [winMin, setWinMin] = useState(60);
  // pinned group keys float to the top, per grouping mode, remembered locally
  const [pins, setPins] = useState<string[]>([]);
  useEffect(() => {
    try { setPins(JSON.parse(localStorage.getItem(`argus-pins-${mode}`) || "[]")); } catch { setPins([]); }
  }, [mode]);
  const togglePin = (k: string) => {
    const next = pins.includes(k) ? pins.filter((p) => p !== k) : [...pins, k];
    setPins(next);
    localStorage.setItem(`argus-pins-${mode}`, JSON.stringify(next));
  };
  const now = Date.now();
  const keyOf = (s: Session): string =>
    mode === "account" ? ((s as any).account || "#unknown")
    : mode === "project" ? (project(s) || "(no project)")
    : mode === "repo" ? (s.repo_owner && s.repo_name ? maskText(`${s.repo_owner}/${s.repo_name}`) : "(no repo)")
    : (s.machine || "?");
  const active = sessions.filter(
    (s) => now - s.published_at < winMin * 60 * 1000 && s.oracle !== "usage-probe" && s.oracle !== "probe-cwd"
  );
  const groups = new Map<string, Session[]>();
  for (const s of active) {
    const k = keyOf(s);
    const arr = groups.get(k);
    if (arr) arr.push(s); else groups.set(k, [s]);
  }
  const sorted = [...groups.entries()]
    .map(([k, ss]) => [k, ss.sort((a, b) => b.published_at - a.published_at)] as const)
    .sort((a, b) => {
      const pa = pins.indexOf(a[0]), pb = pins.indexOf(b[0]);
      if (pa !== -1 || pb !== -1) return (pa === -1 ? Infinity : pa) - (pb === -1 ? Infinity : pb);
      return b[1][0].published_at - a[1][0].published_at;
    });
  const Chip = ({ children, on, onClick }: { children: any; on: boolean; onClick: () => void }) => (
    <button onClick={onClick}
      className={`px-2 py-0.5 rounded text-xs ${on ? "bg-accent text-white font-bold" : "bg-card border border-border text-dim hover:text-gray-200"}`}>
      {children}
    </button>
  );
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h2 className="text-sm font-bold text-gray-300">
          Group by <span className="text-accent">{mode}</span>{" "}
          <span className="text-dim font-normal">— active sessions, last {winMin >= 60 ? `${winMin / 60}h` : `${winMin}m`}</span>
        </h2>
        <span className="flex items-center gap-3 text-xs text-dim">
          <span className="flex items-center gap-1">
            {(["account", "project", "repo", "machine"] as const).map((m) => (
              <Chip key={m} on={mode === m} onClick={() => setMode(m)}>{m}</Chip>
            ))}
          </span>
          <span className="opacity-40">|</span>
          <span className="flex items-center gap-1">
            {[15, 60, 360, 1440].map((m) => (
              <Chip key={m} on={winMin === m} onClick={() => setWinMin(m)}>{m >= 60 ? `${m / 60}h` : `${m}m`}</Chip>
            ))}
          </span>
        </span>
      </div>
      {/* flat list, Live-table style: a header row per group, session rows beneath */}
      <div className="bg-card border border-border rounded-xl overflow-hidden">
        {sorted.map(([k, ss], gi) => {
          const latest = ss[0];
          return (
            <div key={k} className={gi > 0 ? "border-t border-border" : ""}>
              <div className="flex items-center gap-4 px-4 py-2 bg-surface/60">
                <button onClick={() => togglePin(k)}
                  title={pins.includes(k) ? "unpin" : "pin to top"}
                  className={`text-sm leading-none ${pins.includes(k) ? "" : "opacity-25 grayscale hover:opacity-70"}`}>
                  📌
                </button>
                <span className={`font-bold ${mode === "account" ? "text-purple" : "text-gray-100"}`}>
                  {mode === "machine" && "🖥 "}{k}
                </span>
                {mode === "account" && (
                  <span className="text-xs text-dim tabular-nums flex items-center gap-3">
                    <span>5h <span className={pctColor(latest.rate_5h_pct)}>{latest.rate_5h_pct}%</span></span>
                    <span>7d <span className={pctColor(latest.rate_7d_pct)}>{latest.rate_7d_pct}%</span></span>
                  </span>
                )}
                <span className="ml-auto text-xs text-dim tabular-nums">
                  {ss.length} session{ss.length > 1 ? "s" : ""} · {ago(latest.published_at)}
                </span>
              </div>
              {ss.map((s) => (
                <div key={s.session_id} className="flex items-center gap-3 px-4 py-1.5 text-xs border-t border-border/40 hover:bg-surface/40">
                  <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${now - s.published_at < 15 * 60 * 1000 ? "bg-ok" : "bg-border"}`} />
                  <span className="font-semibold text-gray-200 truncate w-40 shrink-0">{maskText(s.oracle)}</span>
                  {mode !== "account" && <span className="text-purple w-14 shrink-0 truncate">{(s as any).account || "—"}</span>}
                  <span className="text-dim truncate flex-1" title={project(s)}>{project(s)}</span>
                  <span className="text-dim w-12 shrink-0">{s.machine}</span>
                  <span className="w-24 shrink-0"><ModelBadge model={s.model} /></span>
                  <span className="text-dim tabular-nums w-12 text-right shrink-0">{ago(s.published_at)}</span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {sorted.length === 0 && (
        <div className="text-dim text-sm py-10 text-center">no active sessions in this window — widen it with the chips above</div>
      )}
    </div>
  );
}

function getTabFromHash(): Tab {
  const hash = window.location.hash.replace("#", "") as Tab;
  return VALID_TABS.includes(hash) ? hash : "live";
}

function DriftBanner() {
  const drifted = useDrift();
  if (!drifted.length) return null;
  return (
    <div className="mb-3 rounded-lg border border-danger/50 bg-danger/10 px-3 py-2">
      <div className="flex items-center gap-2 text-danger text-sm font-semibold">
        <span>⚠ {drifted.length} session{drifted.length > 1 ? "s" : ""} running the wrong account</span>
        <span className="text-dim font-normal text-xs">— mis-filing usage under the wrong label; restart / re-pin to fix</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {drifted.map((d) => (
          <span key={`${d.machine}-${d.pid}`} className="text-gray-300 whitespace-nowrap">
            <span className="text-dim">{d.machine}·</span>
            {d.session}{" "}
            <span className="text-warn">{d.assigned}</span>
            <span className="text-dim">→</span>
            <span className="text-danger font-medium">{d.running}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function ActivityBanner() {
  const a = useActivity();
  if (!a?.current) return null;
  const cur = a.current;
  const idle = cur.idle || cur.app === "(idle)";
  const topToday = (a.today || []).slice().sort((x: any, y: any) => y.ms - x.ms)[0];
  const fmtMs = (ms: number) => { const m = Math.floor(ms / 60000), h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : `${m}m`; };
  return (
    <div className="flex items-center gap-2 mb-4 text-sm border-t border-border pt-4">
      <span className={`inline-block w-2 h-2 rounded-full ${idle ? "bg-dim" : "bg-ok animate-pulse"}`} />
      <span className="text-dim">Now:</span>
      <span className="font-bold text-gray-100">{idle ? "idle" : cur.app}</span>
      {!idle && cur.title && <span className="text-dim truncate max-w-lg">— {cur.title}</span>}
      {topToday && <span className="text-dim ml-auto text-xs tabular-nums">today · {topToday.app} {fmtMs(topToday.ms)}</span>}
    </div>
  );
}

// Breadcrumb of the projects recently in focus (from display-census recent
// segments), joined with their screen (display-map) and current work (telemetry).
function FocusTrail() {
  const a = useActivity();
  const dmap = useDisplayMap();
  const work = useOracleWork();
  const recent: any[] = a?.recent || [];
  if (!recent.length) return null;
  const norm = (t: string) => (t || "").trim().replace(/-oracle$/, "");
  const trail: { oracle: string; screen?: number; model?: string }[] = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const o = norm(recent[i].title);
    if (!o || o === "-zsh" || o === "zsh") continue;
    if (trail.length && trail[trail.length - 1].oracle === o) continue; // dedupe consecutive
    const machine = work[o]?.machine || "";
    const screen = dmap[`${machine}|${o}`];
    const model = work[o]?.model;
    if (!screen && !model) continue; // skip non-oracle focus (browser tabs, apps)
    trail.push({ oracle: o, screen, model });
    if (trail.length >= 6) break;
  }
  if (!trail.length) return null;
  return (
    <div className="flex items-center gap-1.5 mt-2 text-xs overflow-x-auto pb-0.5">
      <span className="text-dim shrink-0">focus trail:</span>
      {trail.map((t, i) => (
        <span key={i} className="flex items-center gap-1.5 shrink-0">
          {i > 0 && <span className="text-dim">←</span>}
          <span className={`px-1.5 py-0.5 rounded ${i === 0 ? "bg-accent/20 text-accent font-bold" : "bg-card text-gray-300 border border-border"}`}>
            {t.oracle}
            {t.screen ? <span className="text-dim"> 🖥{t.screen}</span> : null}
            {t.model ? <span className="text-dim"> · {modelShort(t.model)}</span> : null}
          </span>
        </span>
      ))}
    </div>
  );
}

export default function App() {
  const [tab, setTabState] = useState<Tab>(getTabFromHash);
  const stats = useStats();
  const { mqttCount } = useLive();
  const cc = useCcusage();
  const block = cc?.blocks?.find((b) => b.end_at > Date.now()) ?? null;

  const setTab = useCallback((t: Tab) => {
    setTabState(t);
    window.location.hash = t;
  }, []);

  useEffect(() => {
    const onHash = () => setTabState(getTabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const tabs: { key: Tab; label: string }[] = [
    { key: "live", label: "Live" },
    { key: "groups", label: "Groups" },
    { key: "history", label: "History" },
    { key: "oracles", label: "Oracles" },
    { key: "analytics", label: "Analytics" },
    { key: "usage", label: "Usage Windows" },
    { key: "cost", label: "Cost · ccusage" },
    { key: "setup", label: "Setup" },
  ];

  return (
    <div className="w-full px-8 py-6">
      {/* Hero Header */}
      <div className="relative mb-6 rounded-2xl overflow-hidden bg-gradient-to-br from-gray-900 via-card to-gray-900 border border-border p-6">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(88,166,255,0.08),transparent_50%),radial-gradient(ellipse_at_bottom_right,rgba(188,140,255,0.06),transparent_50%)]" />
        <div className="relative">
          {/* Title row */}
          <div className="flex items-center justify-between mb-5">
            <div className="flex items-center gap-3">
              <span className="text-3xl">🔮</span>
              <div>
                <h1 className="text-2xl font-extrabold text-gray-100">
                  Claude & Codex Telemetry
                </h1>
                <p className="text-xs text-dim mt-0.5">statusline → Argus → SQLite</p>
              </div>
            </div>
            <div className="flex items-center gap-4 text-[13px]">
              <span className="flex items-center gap-1.5 text-dim">
                <span className="w-2 h-2 rounded-full bg-ok animate-pulse" />
                DB poll 5s
              </span>
              <span className="flex items-center gap-1.5 text-dim">
                <span className="w-2 h-2 rounded-full bg-cyan animate-pulse" />
                MQTT live
              </span>
              <span className="bg-cyan/20 text-cyan px-2 py-0.5 rounded-full text-xs font-bold tabular-nums border border-cyan/20">
                {mqttCount}
              </span>
            </div>
          </div>

          {/* KPI Grid */}
          {stats && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {cc && cc.total_usd > 0
                ? <KPI label="Cost · ccusage 30d" value={`$${cc.total_usd.toLocaleString(undefined, { maximumFractionDigits: 0 })}`} color="text-warn"
                    sub={`today $${Object.values(cc.machines).reduce((a, m) => a + m.today_usd, 0).toFixed(2)}${cc.all_time?.first_day ? ` · all-time $${Math.round(cc.all_time.usd).toLocaleString()} since ${cc.all_time.first_day}` : ""} · npx ccusage`} />
                : <KPI label="Total Cost" value={`$${(stats.totals.total_cost || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`} color="text-warn" sub={`since ${fmtTime(stats.totals.earliest_at).split(',')[0]} · updated ${fmtTime(stats.totals.latest_at)}`} />}
              <KPI label="Sessions" value={stats.totals.sessions.toLocaleString()} color="text-accent" sub="unique conversations" />
              <KPI label="Oracles" value={stats.totals.oracles} color="text-ok" sub="active identities" />
              <KPI label="Machines" value={stats.totals.machines} color="text-purple" sub="compute nodes" />
              {block
                ? <KPI label={`5h block · ${block.machine}`} value={`$${block.cost_usd.toFixed(2)}`} color="text-cyan"
                    sub={`$${block.cost_per_hr.toFixed(2)}/h → $${block.proj_cost_usd.toFixed(0)} · ends ${fmtRemain(Math.max(0, block.end_at - Date.now()))}`} />
                : <KPI label="MQTT Stream" value={mqttCount} color="text-cyan" sub="messages this session" />}
              <KPI label="Data Points" value={stats.totals.data_points.toLocaleString()} color="" sub="telemetry records" />
            </div>
          )}
          <CostStrip />
          <ActivityBanner />
          <FocusTrail />
        </div>
      </div>

      <DriftBanner />

      {/* Tabs */}
      <div className="flex gap-1 mb-3">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
              tab === t.key
                ? "bg-accent text-white"
                : "bg-card border border-border text-dim hover:text-gray-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {tab === "live" && <LiveTab />}
      {tab === "groups" && <GroupsTab />}
      {tab === "history" && <HistoryTab />}
      {tab === "oracles" && <OraclesTab />}
      {tab === "analytics" && <AnalyticsTab />}
      {tab === "usage" && <UsageTab />}
      {tab === "cost" && <CostTab />}
      {tab === "setup" && <SetupTab />}

      {/* Footer */}
      <div className="mt-4 py-3 text-xs text-dim text-center border-t border-border">
        Argus · {new Date().getFullYear()}
      </div>
    </div>
  );
}
