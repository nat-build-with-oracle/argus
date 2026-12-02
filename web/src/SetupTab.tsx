// Setup: provision Argus from the browser. One surface, one column of steps that
// reads top to bottom; each step is a row (what it is on the left, the control on
// the right), aligned to the same left edge as the tabs above it.
//   1. where machines send (Tailscale sidecar: login link, then the HTTPS URL)
//   2. hand the rest to an AI agent over MCP (the usual path: people rarely do setup by hand)
//   3. machine keys: create (shown once), list, revoke
//   4. connect a statusline by hand
// The admin key (INGEST_TOKEN) unlocks the page and stays in this tab's sessionStorage.
import { useCallback, useEffect, useState } from "react";

type Key = { id: number; name: string; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null };
type Setup = {
  ingest_url: string; origin: string;
  tailscale: { enabled: boolean; state?: string; auth_url?: string | null; hostname?: string | null; url?: string | null; tailnet?: string | null; age_s?: number; error?: string };
  stats: { rows: number; sessions: number; machines: number; last_row: number | null };
  keys: Key[];
};

const SS = "argus-admin-key";
const ago = (ms: number | null) => {
  if (!ms) return "never";
  const m = Math.floor((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};

const btn = "px-3 py-1.5 rounded-md bg-accent text-white text-sm font-medium hover:brightness-110 active:brightness-95 disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const field = "bg-surface border border-border rounded-md px-3 py-1.5 text-sm text-gray-100 placeholder:text-dim focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

function Step({ n, title, hint, done, children }: { n: number; title: string; hint: string; done?: boolean; children: React.ReactNode }) {
  return (
    <section className="grid grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)] gap-x-8 gap-y-3 px-6 py-6 border-t border-border first:border-t-0">
      <div>
        <h3 className="flex items-center gap-2.5 min-h-[34px] text-sm font-semibold text-gray-100">
          <span className={`inline-flex items-center justify-center w-6 h-6 shrink-0 rounded-full text-xs tabular-nums ${done ? "bg-ok/20 text-ok" : "bg-surface border border-border text-dim"}`}
            aria-label={done ? `step ${n}, done` : `step ${n}`}>
            {done ? (
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>
            ) : n}
          </span>
          {title}
        </h3>
        <p className="mt-0.5 md:pl-[34px] text-[13px] leading-relaxed text-dim">{hint}</p>
      </div>
      <div className="min-w-0 text-sm text-gray-300">{children}</div>
    </section>
  );
}

function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button"
      onClick={async () => { await navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1500); }}
      className="shrink-0 text-xs px-2.5 py-1 rounded-md border border-border text-gray-300 hover:text-white hover:border-dim focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
      {ok ? "Copied" : label}
    </button>
  );
}

// A command the reader copies: wraps at spaces, with the copy button beside it
// (never on top of the text).
function Command({ shown, copy, copyLabel }: { shown: string; copy?: string; copyLabel?: string }) {
  return (
    <div className="flex items-start gap-3 rounded-md border border-border bg-surface px-3 py-[6px]">
      <pre className="flex-1 min-w-0 text-[12.5px] leading-5 text-gray-200 whitespace-pre-wrap [overflow-wrap:anywhere]">{shown}</pre>
      <span className="-my-[3px] flex"><Copy text={copy ?? shown} label={copyLabel} /></span>
    </div>
  );
}

export function SetupTab() {
  const [admin, setAdmin] = useState(() => sessionStorage.getItem(SS) || "");
  const [draft, setDraft] = useState("");
  const [data, setData] = useState<Setup | null>(null);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<{ name: string; key: string } | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);
  const [skill, setSkill] = useState("");
  useEffect(() => { fetch("/skills/argus-connect/SKILL.md").then((r) => (r.ok ? r.text() : "")).then(setSkill).catch(() => {}); }, []);

  const api = useCallback(async (path: string, init: RequestInit = {}) => {
    const r = await fetch(path, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${admin}`, "Content-Type": "application/json" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }, [admin]);

  const load = useCallback(async () => {
    if (!admin) return;
    try { setData(await api("/api/setup")); setErr(""); }
    catch (e) {
      const msg = String((e as Error).message);
      if (msg.includes("admin key")) { sessionStorage.removeItem(SS); setAdmin(""); setErr("That key was not accepted. Use INGEST_TOKEN from the server's .env."); }
      else setErr(`Could not load setup: ${msg}`);
    }
  }, [admin, api]);

  useEffect(() => { load(); const id = setInterval(load, 4000); return () => clearInterval(id); }, [load]);

  if (!admin) {
    return (
      <div className="bg-card border border-border rounded-xl px-5 py-6 max-w-xl">
        <h2 className="text-sm font-semibold text-gray-100">Unlock setup</h2>
        <p className="mt-1.5 mb-4 text-[13px] leading-relaxed text-dim">Enter the admin key, <code className="text-gray-300">INGEST_TOKEN</code> from the server's <code className="text-gray-300">.env</code>. It stays in this browser tab and is cleared when you close it.</p>
        <form onSubmit={(e) => { e.preventDefault(); sessionStorage.setItem(SS, draft.trim()); setErr(""); setAdmin(draft.trim()); setDraft(""); }} className="flex gap-2">
          <label className="sr-only" htmlFor="admin-key">Admin key</label>
          <input id="admin-key" type="password" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Admin key" className={`${field} flex-1 min-w-0`} autoFocus />
          <button type="submit" disabled={draft.trim().length < 16} className={btn}>Unlock</button>
        </form>
        {err && <p role="alert" className="text-[13px] text-danger mt-3">{err}</p>}
      </div>
    );
  }
  if (!data) return <div className="text-dim text-sm py-10">{err || "Loading setup…"}</div>;

  const ts = data.tailscale;
  const url = data.ingest_url;
  const active = data.keys.filter((k) => !k.revoked_at);
  const revoked = data.keys.length - active.length;
  const rows = showRevoked ? data.keys : active;
  const reporting = active.some((k) => k.last_used_at);
  const tsReady = !ts.enabled || (ts.state === "Running" && !!ts.url);

  const mcpShown = `claude mcp add --transport http argus ${url}/mcp \\\n  --header "Authorization: Bearer <admin key>"`;
  const mcpCopy = `claude mcp add --transport http argus ${url}/mcp --header "Authorization: Bearer ${admin}"`;
  const manual = `mkdir -p ~/.config/argus
printf 'ARGUS_URL=%s\\nINGEST_TOKEN=%s\\n' '${url}' '${fresh?.key || "<machine key>"}' > ~/.config/argus/argus.env
chmod 600 ~/.config/argus/argus.env
curl -fsSL ${url}/contrib/statusline-publish.sh -o ~/.claude/statusline-publish.sh
chmod +x ~/.claude/statusline-publish.sh`;
  const settingsLine = `"statusLine": { "type": "command", "command": "~/.claude/statusline-publish.sh" }`;

  return (
    <div>
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-sm font-bold text-gray-300">Setup <span className="text-dim font-normal">— {data.stats.machines} machines reporting · {data.stats.sessions.toLocaleString()} sessions · last row {ago(data.stats.last_row)}</span></h2>
        <button type="button" onClick={() => { sessionStorage.removeItem(SS); setAdmin(""); setData(null); }}
          className="text-xs text-dim hover:text-gray-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent rounded">Lock</button>
      </div>

      <div className="bg-card border border-border rounded-xl">
        <Step n={1} title="Address" hint="Where every machine and agent sends to." done={tsReady}>
          {!ts.enabled ? (
            <>
              <div className="flex flex-wrap items-center gap-3 min-h-[34px]"><code className="text-gray-100 [overflow-wrap:anywhere]">{url}</code><Copy text={url} /></div>
              <p className="mt-2 text-[13px] leading-relaxed text-dim max-w-[70ch]">For HTTPS on your tailnet, run <code className="text-gray-300">docker compose --profile tailscale up -d</code>. A login button appears here.</p>
            </>
          ) : ts.state === "Running" && ts.url ? (
            <>
              <div className="flex flex-wrap items-center gap-3 min-h-[34px]"><a href={ts.url} className="text-accent underline underline-offset-4 [overflow-wrap:anywhere]" target="_blank" rel="noreferrer">{ts.url}</a><Copy text={ts.url} /></div>
              <p className="mt-2 text-[13px] text-dim">On your tailnet as <span className="text-gray-300">{ts.hostname}</span>{ts.tailnet ? ` (${ts.tailnet})` : ""}.</p>
            </>
          ) : ts.auth_url ? (
            <>
              <div className="flex items-center min-h-[34px]"><a href={ts.auth_url} target="_blank" rel="noreferrer" className={btn}>Log in to Tailscale</a></div>
              <p className="mt-2 text-[13px] leading-relaxed text-dim max-w-[70ch]">Approve this machine in the page that opens. The HTTPS address shows here a few seconds later. Until then machines can use <code className="text-gray-300">{url}</code>.</p>
            </>
          ) : (
            <p className="text-[13px] text-dim">Tailscale is starting ({ts.state}{ts.error ? `: ${ts.error}` : ""}).</p>
          )}
        </Step>

        <Step n={2} title="Let an AI agent do it" hint="Recommended. It creates keys and connects machines for you, and reads usage afterwards.">
          <Command shown={mcpShown} copy={mcpCopy} copyLabel="Copy with admin key" />
          <p className="mt-2 text-[13px] leading-relaxed text-dim max-w-[70ch]">Run it in Claude Code, then ask: <span className="text-gray-300">"connect this machine to Argus"</span>. The agent reads the skills from the server and follows them.</p>

          {skill && (
            <>
              <h4 className="mt-6 mb-1 text-sm font-semibold text-gray-100">Or paste this skill into any AI</h4>
              <p className="mb-2 text-[13px] leading-relaxed text-dim max-w-[70ch]">
                The whole procedure, with this server's address filled in. Send it to the AI on the machine you want to connect.
                {fresh ? <> The key for <span className="text-gray-300">{fresh.name}</span> is included when you copy.</> : <> Create a key in step 3 first and it is included when you copy.</>}
              </p>
              <div className="rounded-md border border-border bg-surface">
                <div className="flex items-center justify-between gap-3 px-3 py-[6px] border-b border-border">
                  <span className="text-xs text-dim tabular-nums">argus-connect/SKILL.md · {skill.split("\n").length} lines</span>
                  <Copy text={fresh ? skill.split("{{ARGUS_KEY}}").join(fresh.key) : skill} label={fresh ? "Copy with key" : "Copy skill"} />
                </div>
                <pre tabIndex={0} className="max-h-96 overflow-auto px-3 py-2 text-[12.5px] leading-5 text-gray-200 whitespace-pre-wrap [overflow-wrap:anywhere] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{skill.split("{{ARGUS_KEY}}").join(fresh ? fresh.key.slice(0, 9) + "… (full key is copied)" : "{{ARGUS_KEY}}")}</pre>
              </div>
            </>
          )}
        </Step>

        <Step n={3} title="Machine keys" hint="One key per machine, so one can be revoked without touching the rest." done={active.length > 0}>
          <form className="flex gap-2" onSubmit={async (e) => {
            e.preventDefault();
            try { const r = await api("/api/keys", { method: "POST", body: JSON.stringify({ name }) }); setFresh({ name: r.name, key: r.key }); setName(""); setErr(""); load(); }
            catch (e2) { setErr(`Could not create the key: ${(e2 as Error).message}`); }
          }}>
            <label className="sr-only" htmlFor="key-name">Machine name</label>
            <input id="key-name" value={name} onChange={(e) => setName(e.target.value.replace(/[^A-Za-z0-9._-]/g, ""))} placeholder="Machine name, e.g. laptop" className={`${field} flex-1 min-w-0 max-w-sm`} />
            <button type="submit" disabled={!name} className={btn}>Create key</button>
          </form>

          {fresh && (
            <div className="mt-3 rounded-md border border-warn/50 bg-warn/10 px-3 py-2.5">
              <p className="text-[13px] text-gray-100">Key for <b>{fresh.name}</b>. Copy it now: Argus keeps only its hash and cannot show it again.</p>
              <div className="mt-2 flex items-start gap-3"><code className="text-[12.5px] text-gray-100 break-all">{fresh.key}</code><Copy text={fresh.key} /></div>
            </div>
          )}

          {rows.length === 0 ? (
            <p className="mt-3 text-[13px] text-dim">No machine keys yet. Create one for each machine that will report.</p>
          ) : (
            <table className="mt-3 w-full max-w-3xl text-[13px]">
              <thead><tr className="text-dim text-left"><th className="py-1.5 font-normal w-10">#</th><th className="font-normal">Machine</th><th className="font-normal">Key</th><th className="font-normal">Last used</th><th className="w-16" /></tr></thead>
              <tbody>
                {rows.map((k) => (
                  <tr key={k.id} className={`border-t border-border/60 ${k.revoked_at ? "text-dim" : ""}`}>
                    <td className="py-2 tabular-nums">{k.id}</td>
                    <td className={k.revoked_at ? "" : "text-gray-100"}>{k.name}</td>
                    <td><code>{k.prefix}…</code></td>
                    <td className="tabular-nums">{k.revoked_at ? "Revoked" : ago(k.last_used_at)}</td>
                    <td className="text-right">
                      {!k.revoked_at && (
                        <button type="button" className="text-danger hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-danger rounded"
                          onClick={async () => { if (confirm(`Revoke the key for ${k.name}? That machine stops reporting until it gets a new key.`)) { await api(`/api/keys/${k.id}`, { method: "DELETE" }).catch((e) => setErr(`Could not revoke: ${e.message}`)); load(); } }}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {revoked > 0 && (
            <button type="button" onClick={() => setShowRevoked((v) => !v)} className="mt-2 text-xs text-dim hover:text-gray-200 underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent rounded">
              {showRevoked ? "Hide" : "Show"} {revoked} revoked
            </button>
          )}
        </Step>

        <Step n={4} title="Connect a machine by hand" hint="Run on the machine that should report. Needs jq and curl." done={reporting}>
          <Command shown={manual} />
          <p className="mt-3 mb-2 text-[13px] text-dim">Then add this to <code className="text-gray-300">~/.claude/settings.json</code>:</p>
          <Command shown={settingsLine} />
          <p className="mt-2 text-[13px] leading-relaxed text-dim max-w-[70ch]">
            {fresh ? "The key you just created is filled in above. " : "Create a key in step 3 and it is filled in above. "}
            Already have a statusline? Add <code className="text-gray-300">ARGUS_NEXT_STATUSLINE=&lt;its command&gt;</code> to <code className="text-gray-300">argus.env</code> to keep it. The session shows in Live after the next prompt.
          </p>
        </Step>
      </div>

      {err && <p role="alert" className="text-[13px] text-danger mt-3">{err}</p>}
    </div>
  );
}
