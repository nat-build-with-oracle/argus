export function fmtTime(ts: number): string {
  if (!ts || ts < 1e6) return "—";
  const ms = ts > 1e12 ? ts : ts * 1000;
  return new Date(ms).toLocaleString("en-GB", {
    timeZone: "Asia/Bangkok",
    month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function ago(ts: number): string {
  if (!ts || ts < 1e6) return "";
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = Date.now() - ms;
  if (d < 60000) return `${Math.floor(d / 1000)}s`;
  if (d < 3600000) return `${Math.floor(d / 60000)}m`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h`;
  return `${Math.floor(d / 86400000)}d`;
}

export function fmtCost(v: number | null | undefined): string {
  if (v == null || v <= 0) return "—";
  return `$${v.toFixed(2)}`;
}

export function fmtDuration(ms: number): string {
  if (!ms) return "—";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function modelTier(model: string): string {
  if (!model) return "";
  const clean = model.replace("claude-", "").replace("[1m]", "");
  if (clean.startsWith("opus")) return "opus";
  if (clean.startsWith("sonnet")) return "sonnet";
  if (clean.startsWith("haiku")) return "haiku";
  if (clean.startsWith("fable")) return "fable";
  if (model.startsWith("gpt") || model === "codex") return "gpt";
  return "";
}

export function modelShort(model: string): string {
  if (!model) return "";
  return model.replace("claude-", "").replace("[1m]", "");
}

const MASKED_PATTERNS = ["youngdo", "dryoungdo"];

export function maskText(text: string): string {
  let result = text;
  for (const p of MASKED_PATTERNS) {
    result = result.replace(new RegExp(p, "gi"), "•••");
  }
  return result;
}

export function project(s: { short_dir?: string; repo_owner?: string; repo_name?: string }): string {
  let p = "";
  if (s.short_dir) p = s.short_dir;
  else if (s.repo_owner && s.repo_name) p = `${s.repo_owner}/${s.repo_name}`;
  return maskText(p);
}

export function pctColor(pct: number): string {
  if (pct > 80) return "text-danger";
  if (pct > 50) return "text-warn";
  return "text-ok";
}

export function pctBarColor(pct: number): string {
  if (pct > 80) return "bg-danger";
  if (pct > 50) return "bg-warn";
  return "bg-ok";
}

// ── Statusline format, ported 1:1 from ~/.claude/statusline-command.sh ──────
// So the dashboard prints the SAME string a pane shows, e.g.
//   🟢 72% 1d15h 0.9x     🔴 ▓▓▓▓▓ 99% 6h22m     🟢 ctx 15% 146k/1000k
// Times are epoch SECONDS like the statusline (ms inputs are normalized).
const toSec = (t: number) => (t > 1e12 ? Math.floor(t / 1000) : t);

/** qdot: flat threshold — green <50, yellow 50-79, red 80+ */
export function qdot(pct: number): string {
  return pct >= 80 ? "🔴" : pct >= 50 ? "🟡" : "🟢";
}

/** expected% through a window, or null when <10 or >90 (too young/old to divide by) */
function expectedPct(reset: number, window: number, nowSec: number): number | null {
  if (!(reset > 0) || !(window > 0)) return null;
  let remaining = toSec(reset) - nowSec;
  if (remaining < 0) remaining = 0;
  if (remaining > window) remaining = window;
  const expected = Math.floor(((window - remaining) * 100) / window);
  return expected < 10 || expected > 90 ? null : expected;
}

/** qdot_pace: colour by used/expected — <1.00 green, <1.25 yellow, else red */
export function qdotPace(pct: number, reset: number, window: number, nowSec = Date.now() / 1000): string {
  const e = expectedPct(reset, window, nowSec);
  if (e == null) return qdot(pct);
  const ratio = Math.floor((pct * 100) / e);
  return ratio >= 125 ? "🔴" : ratio >= 100 ? "🟡" : "🟢";
}

/** burn_rate: actual/expected as "0.9x"; "" when the window is too young/old */
export function burnRate(pct: number, reset: number, window: number, nowSec = Date.now() / 1000): string {
  const e = expectedPct(reset, window, nowSec);
  if (e == null) return "";
  const r = Math.floor((pct * 10) / e);
  return `${Math.floor(r / 10)}.${r % 10}x`;
}

/** fmt_until: 1d15h / 6h22m / 12m / now */
export function fmtUntil(reset: number, nowSec = Date.now() / 1000): string {
  const secs = Math.floor(toSec(reset) - nowSec);
  if (secs <= 0) return "now";
  if (secs >= 86400) return `${Math.floor(secs / 86400)}d${Math.floor((secs % 86400) / 3600)}h`;
  if (secs >= 3600) return `${Math.floor(secs / 3600)}h${Math.floor((secs % 3600) / 60)}m`;
  return `${Math.floor(secs / 60)}m`;
}

/** qbar5: 5 half-width segments, ▓ filled ░ empty */
export function qbar5(pct: number): string {
  const p = Math.max(0, Math.min(100, pct));
  const t = Math.floor((p + 10) / 20);
  return "▓".repeat(t) + "░".repeat(5 - t);
}

export const RL_MIN_PCT = 75;      // bar appears at/above this
export const RL_5H_SHOW_PCT = 50;  // 5h segment hidden below this
export const WIN_5H = 18000, WIN_7D = 604800;

/** one window segment: "🟢 72% 1d15h 0.9x" (bar added at ≥75%) */
export function rlSegment(pct: number, reset: number, window: number, nowSec = Date.now() / 1000): string {
  const bar = pct >= RL_MIN_PCT ? `${qbar5(pct)} ` : "";
  const b = burnRate(pct, reset, window, nowSec);
  return `${qdotPace(pct, reset, window, nowSec)} ${bar}${pct}% ${fmtUntil(reset, nowSec)}${b ? ` ${b}` : ""}`;
}

/** the 5h + 7d part of the usage line, joined by "  ·  " like the statusline */
export function rlLine(r: { rate_5h_pct: number; rate_5h_resets_at: number; rate_7d_pct: number; rate_7d_resets_at: number },
                       nowSec = Date.now() / 1000): string {
  const parts: string[] = [];
  if (r.rate_5h_resets_at && toSec(r.rate_5h_resets_at) > nowSec && r.rate_5h_pct >= RL_5H_SHOW_PCT)
    parts.push(rlSegment(r.rate_5h_pct, r.rate_5h_resets_at, WIN_5H, nowSec));
  if (r.rate_7d_resets_at && toSec(r.rate_7d_resets_at) > nowSec)
    parts.push(rlSegment(r.rate_7d_pct, r.rate_7d_resets_at, WIN_7D, nowSec));
  return parts.join("  ·  ");
}

/** ctx segment: "🟢 ctx 15% 146k/1000k" (bar added at ≥300k used) */
export function ctxSegment(pct: number, windowSize: number): string {
  const maxK = Math.floor((windowSize || 0) / 1000);
  const usedK = Math.floor((pct * maxK) / 100);
  const bar = usedK >= 300 ? `${qbar5(pct)} ` : "";
  return `${qdot(pct)} ctx ${bar}${pct}% ${usedK}k/${maxK}k`;
}

/** a "#…" account is an unresolved statusline fallback (#oauth / #<hash>), not an account */
export const isRealAccount = (a?: string | null) => !!a && !a.startsWith("#");
