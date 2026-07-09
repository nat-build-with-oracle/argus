import { useState, useEffect, useCallback, useRef } from "react";
import { useLive, useStats, useHistory, useFilters, useCostByDay, useAccountUsage, useAccountVelocity, useActiveRuns } from "./hooks";
import type { Session, OracleStats, AccountUsage, AccountVelocity } from "./types";
import { fmtTime, ago, fmtCost, fmtDuration, modelTier, modelShort, project, pctBarColor, maskText } from "./utils";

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

function KeyBadge({ account, rate7d, resetsAt }: { account?: string; rate7d: number; resetsAt?: number }) {
  const pct = rate7d || 0;
  if (!account && pct === 0) return <span className="text-dim text-xs">—</span>;
  const color = pct > 80 ? "text-danger" : pct > 50 ? "text-warn" : "text-ok";
  const bg = pct > 80 ? "bg-danger" : pct > 50 ? "bg-warn" : "bg-ok";
  const { text: ttl, urgent } = fmtTimeLeft(resetsAt || 0);
  return (
    <span className="inline-grid items-center text-xs tabular-nums" style={{ gridTemplateColumns: "5ch 2rem 3.5ch 4ch", gap: "4px" }}>
      <span className="text-purple font-bold truncate text-right">{account || "?"}</span>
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
    <div className="relative bg-card border border-border rounded-xl px-5 py-4 overflow-hidden group hover:border-gray-600 transition-colors">
      <div className={`absolute inset-0 opacity-[0.04] bg-gradient-to-br ${color === "text-accent" ? "from-blue-400" : color === "text-ok" ? "from-emerald-400" : color === "text-purple" ? "from-purple-400" : color === "text-cyan" ? "from-cyan-400" : "from-gray-400"} to-transparent`} />
      <div className="relative">
        <div className="text-xs uppercase tracking-widest text-dim font-medium">{label}</div>
        <div className={`text-3xl font-extrabold mt-1 tabular-nums ${color || "text-gray-100"}`}>{value}</div>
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

function SessionRow({ s, isMqtt, run }: { s: Session; isMqtt?: boolean; run?: { streak_ms: number; last_seen: number } }) {
  return (
    <tr className={`border-b border-border hover:bg-card/80 transition-colors ${isMqtt ? "bg-emerald-950/30" : ""}`}>
      <td className="px-3 py-2.5 w-4">
        {isMqtt && <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan animate-pulse" />}
      </td>
      <td className="px-3 py-2.5 text-dim text-xs tabular-nums whitespace-nowrap">{ago(s.published_at)}</td>
      <td className="px-3 py-2.5 text-dim text-xs whitespace-nowrap">{fmtTime(s.published_at)}</td>
      <td className="px-3 py-2.5 whitespace-nowrap"><KeyBadge account={(s as any).account} rate7d={s.rate_7d_pct} resetsAt={(s as any).rate_7d_resets_at} /></td>
      <td className="px-3 py-2.5 font-semibold text-gray-100 whitespace-nowrap">{maskText(s.oracle)}</td>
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

function QuotaSummary({ sessions }: { sessions: Session[] }) {
  const byAccount = new Map<string, { pct: number; resetsAt: number; publishedAt: number }>();
  for (const s of sessions) {
    const acc = (s as any).account || "";
    if (!acc || s.rate_7d_pct === 0) continue;
    const prev = byAccount.get(acc);
    if (!prev || s.published_at > prev.publishedAt) {
      byAccount.set(acc, { pct: s.rate_7d_pct, resetsAt: (s as any).rate_7d_resets_at || 0, publishedAt: s.published_at });
    }
  }
  const sorted = [...byAccount.entries()].sort((a, b) => a[1].resetsAt - b[1].resetsAt);
  if (sorted.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-3 mb-3">
      {sorted.map(([acc, { pct, resetsAt }]) => {
        const color = pct > 80 ? "text-danger" : pct > 50 ? "text-warn" : "text-ok";
        const bg = pct > 80 ? "bg-danger" : pct > 50 ? "bg-warn" : "bg-ok";
        const { text: ttl, urgent } = fmtTimeLeft(resetsAt);
        const resetDate = resetsAt ? fmtTime(resetsAt) : "";
        return (
          <div key={acc} className="bg-card border border-border rounded-lg px-3 py-2 flex items-center gap-2 text-xs tabular-nums">
            <span className="text-purple font-bold">{acc}</span>
            <span className="w-12 h-1.5 rounded-full bg-border overflow-hidden">
              <span className={`block h-full rounded-full ${bg}`} style={{ width: `${pct}%` }} />
            </span>
            <span className={color}>{pct}%</span>
            {ttl && <span className={urgent ? "text-warn font-bold" : "text-dim"}>{ttl}</span>}
            {resetDate && <span className="text-dim">→ {resetDate}</span>}
          </div>
        );
      })}
    </div>
  );
}

function LiveTab() {
  const { sessions, mqttCount } = useLive();
  const runs = useActiveRuns();
  return (
    <div>
      <QuotaSummary sessions={sessions} />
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
            {sessions.map((s) => (
              <SessionRow key={s.session_id} s={s} isMqtt={s.type === "mqtt"} run={runs[s.session_id]} />
            ))}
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

function WindowBar({ label, pct, startMs, endMs, weekly }: { label: string; pct: number; startMs: number; endMs: number; weekly?: boolean }) {
  const s = fmtDT(startMs), e = fmtDT(endMs);
  const flash = useFlash(pct);
  const now = Date.now();
  const rem = endMs > now ? endMs - now : 0;
  const p = pace(pct, startMs, endMs);
  // fill color reflects pace verdict (not just raw %)
  const fill = !p || p.fresh ? "bg-ok" : p.verdict === "over" ? "bg-danger" : p.verdict === "on" ? "bg-warn" : "bg-ok";
  const txt = !p || p.fresh ? "text-dim" : p.verdict === "over" ? "text-danger" : p.verdict === "on" ? "text-warn" : "text-ok";
  const dry = p && !p.fresh && p.verdict === "over" && p.hoursToCap < p.timeLeftH
    ? ` · dry ~${fmtRemain(p.hoursToCap * 3600000)}` : "";
  return (
    <div className="mb-3 last:mb-0">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-xs font-bold text-gray-300">{label}</span>
        <span className="text-xs tabular-nums text-dim">used {pct}%{flash && <DeltaChip delta={flash.delta} />} · resets in {fmtRemain(rem)}</span>
      </div>
      {/* dual-marker bar: fill = used% (verdict color), ▲ caret = time%; power-up FX on change */}
      <span className={`relative block w-full h-2.5 rounded-full bg-border mb-1 ${flash ? (flash.delta > 0 ? "ss-aura-up ss-pop" : "ss-aura-down ss-pop") : ""}`}>
        <span className={`absolute left-0 top-0 h-full rounded-full ${fill} transition-[width] duration-700 ease-out`} style={{ width: `${Math.min(pct, 100)}%` }} />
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

function UsageTab() {
  const rows = useAccountUsage();
  const vel = useAccountVelocity();
  const FIVE_H = 5 * 3600 * 1000;
  const SEVEN_D = 7 * 86400 * 1000;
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
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {sorted.map((a) => {
          const e5 = toMs(a.rate_5h_resets_at), e7 = toMs(a.rate_7d_resets_at);
          return (
            <div key={a.account} className="bg-card border border-border rounded-xl p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-purple font-bold">{a.account}</span>
                <span className="text-xs text-dim">{modelShort(a.model)} · {ago(a.last_seen)}</span>
              </div>
              <WindowBar label="5h" pct={a.rate_5h_pct} startMs={e5 ? e5 - FIVE_H : 0} endMs={e5} />
              <WindowBar label="7d · weekly" pct={a.rate_7d_pct} startMs={e7 ? e7 - SEVEN_D : 0} endMs={e7} weekly />
              <BurnRow v={vel[a.account]} />
            </div>
          );
        })}
      </div>
      {rows.length === 0 && (
        <div className="text-dim text-sm py-10 text-center">
          No window data yet — needs the 5h/7d <code>resets_at</code> fields flowing from telemetry
          (deploy worker + telegraf, then wait for the next statusline publish).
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

type Tab = "live" | "history" | "oracles" | "analytics" | "usage";
const VALID_TABS: Tab[] = ["live", "history", "oracles", "analytics", "usage"];

function getTabFromHash(): Tab {
  const hash = window.location.hash.replace("#", "") as Tab;
  return VALID_TABS.includes(hash) ? hash : "live";
}

export default function App() {
  const [tab, setTabState] = useState<Tab>(getTabFromHash);
  const stats = useStats();
  const { mqttCount } = useLive();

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
    { key: "history", label: "History" },
    { key: "oracles", label: "Oracles" },
    { key: "analytics", label: "Analytics" },
    { key: "usage", label: "Usage Windows" },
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
                <h1 className="text-2xl font-extrabold bg-gradient-to-r from-blue-400 via-purple-400 to-emerald-400 bg-clip-text text-transparent">
                  Claude & Codex Telemetry
                </h1>
                <p className="text-xs text-dim mt-0.5">MQTT → Telegraf → SQLite → React</p>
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
              <KPI label="Total Cost" value={`$${(stats.totals.total_cost || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`} color="text-warn" sub={`since ${fmtTime(stats.totals.earliest_at).split(',')[0]} · updated ${fmtTime(stats.totals.latest_at)}`} />
              <KPI label="Sessions" value={stats.totals.sessions.toLocaleString()} color="text-accent" sub="unique conversations" />
              <KPI label="Oracles" value={stats.totals.oracles} color="text-ok" sub="active identities" />
              <KPI label="Machines" value={stats.totals.machines} color="text-purple" sub="compute nodes" />
              <KPI label="MQTT Stream" value={mqttCount} color="text-cyan" sub="messages this session" />
              <KPI label="Data Points" value={stats.totals.data_points.toLocaleString()} color="" sub="telemetry records" />
            </div>
          )}
        </div>
      </div>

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
      {tab === "history" && <HistoryTab />}
      {tab === "oracles" && <OraclesTab />}
      {tab === "analytics" && <AnalyticsTab />}
      {tab === "usage" && <UsageTab />}

      {/* Footer */}
      <div className="mt-4 py-3 text-xs text-dim text-center border-t border-border">
        Homekeeper · m5 · {new Date().getFullYear()}
      </div>
    </div>
  );
}
