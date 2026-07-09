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
