// MCP endpoint for Argus: POST /mcp, Streamable HTTP, stateless.
//
// Speaks MCP 2026-07-28 (no initialize, no sessions: server/discover plus a
// per-request _meta envelope; results carry resultType, lists carry ttlMs and
// cacheScope) and still answers the legacy `initialize` handshake, so older
// clients connect too.
//
// What an AI gets:
//   tools      argus_usage, argus_live, argus_cost, argus_models      (any valid key)
//              argus_setup, argus_new_machine_key, argus_revoke_key   (admin key)
//   skills     every skills/<name>/SKILL.md, two ways: the Skills-over-MCP extension
//              (SEP-2640: skills/list, skills/get, resources/read on skill:// URIs) and,
//              for clients without it, the plain tools skills_index + skills_read.
//
// Auth: Authorization: Bearer <machine key or admin INGEST_TOKEN>.

const VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "argus", version: "1.0.0" };
const INSTRUCTIONS =
  "Argus tracks Claude Code and Codex usage. Read: argus_usage (5h/7d windows per account), argus_cost (ccusage $ per day), " +
  "argus_models (tokens per model), argus_live (running sessions). With the admin key: argus_setup, then argus_new_machine_key " +
  "to connect a machine. Read the 'argus' skill for the full setup procedure.";

export type Skill = { name: string; description: string; text: string };
type Ctx = { base: string; auth: string; admin: boolean; reader: boolean; skills: Skill[]; publicUrl: string };
type Tool = { name: string; description: string; inputSchema: any; admin?: boolean; run: (a: any, c: Ctx) => Promise<any> };

const get = async (c: Ctx, path: string) => {
  const r = await fetch(c.base + path, { headers: { Authorization: c.auth } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as any).error || `HTTP ${r.status} on ${path}`);
  return j;
};

const TOOLS: Tool[] = [
  {
    name: "argus_usage",
    description: "Current 5-hour and 7-day usage % per account, with reset times and pace (used vs the even-spend mark).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (_a, c) => {
      const rows: any[] = await get(c, "/api/account-usage");
      const now = Date.now() / 1000;
      return rows.map((r) => {
        const reset = r.rate_7d_resets_at > 1e12 ? r.rate_7d_resets_at / 1000 : r.rate_7d_resets_at;
        const elapsed = reset ? Math.min(Math.max((now - (reset - 604800)) / 604800, 0), 1) : 0;
        return {
          account: r.account, five_hour_pct: r.rate_5h_pct, seven_day_pct: r.rate_7d_pct,
          seven_day_resets_at: reset ? new Date(reset * 1000).toISOString() : null,
          pace: elapsed > 0.1 ? Math.round((r.rate_7d_pct / (elapsed * 100)) * 100) / 100 : null,
          over_pace: elapsed > 0.1 ? r.rate_7d_pct > elapsed * 100 : null,
          last_seen: r.last_seen ? new Date(r.last_seen).toISOString() : null,
        };
      });
    },
  },
  {
    name: "argus_live",
    description: "Sessions seen recently: project, machine, account, model, context %, cost, last update.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } }, additionalProperties: false },
    run: async (a, c) => {
      const rows: any[] = await get(c, "/api/live");
      return rows.slice(0, a.limit || 20).map((r) => ({
        session: String(r.session_id || "").slice(0, 8), project: r.oracle, machine: r.machine, account: r.account,
        model: r.model, context_pct: r.context_used_pct, cost_usd: r.cost_usd,
        updated: r.published_at ? new Date(r.published_at).toISOString() : null,
      }));
    },
  },
  {
    name: "argus_cost",
    description: "Cost per day from ccusage (pushed by ccusage-inject.sh), with the range total and all-time total.",
    inputSchema: { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 400, default: 7 } }, additionalProperties: false },
    run: async (a, c) => {
      const d: any = await get(c, `/api/ccusage/table?days=${a.days || 7}`);
      const perDay = (d.rows || []).filter((r: any) => r.agent === "all").map((r: any) => ({ day: r.day, usd: Math.round(r.cost_usd * 100) / 100 }));
      return { days: perDay, range_usd: d.range?.cost_usd ?? null, all_time_usd: d.all_time?.cost_usd ?? null };
    },
  },
  {
    name: "argus_models",
    description: "Messages and tokens per model (Fable, Opus, Sonnet, GPT/Codex) and account over the last N days.",
    inputSchema: { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 90, default: 7 } }, additionalProperties: false },
    run: async (a, c) => {
      const d: any = await get(c, `/api/model-usage?days=${a.days || 7}`);
      const agg: Record<string, any> = {};
      for (const r of d.rows || []) {
        const k = `${r.model}|${r.account || "-"}`;
        const t = (agg[k] ||= { model: r.model, account: r.account || null, msgs: 0, output_tokens: 0, total_tokens: 0 });
        t.msgs += r.msgs; t.output_tokens += r.output; t.total_tokens += r.input + r.output + r.cache_create + r.cache_read;
      }
      return Object.values(agg).sort((x: any, y: any) => y.total_tokens - x.total_tokens);
    },
  },
  {
    name: "skills_index",
    description: "List the skills this Argus serves (name + what each is for). Then call skills_read and follow the skill.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (_a, c) => c.skills.map(({ name, description }) => ({ name, description })),
  },
  {
    name: "skills_read",
    description: "Return one skill's full SKILL.md, with this server's address filled in. Follow it exactly.",
    inputSchema: { type: "object", properties: { skill: { type: "string" } }, required: ["skill"], additionalProperties: false },
    run: async (a, c) => {
      const sk = c.skills.find((x) => x.name === a.skill);
      if (!sk) throw new Error(`unknown skill ${a.skill}; have: ${c.skills.map((x) => x.name).join(", ")}`);
      return { name: sk.name, skill_md: sk.text };
    },
  },
  {
    name: "argus_setup",
    description: "Admin: where machines should send (URL), Tailscale sidecar state and login link, row counts, machine keys.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    admin: true,
    run: async (_a, c) => get(c, "/api/setup"),
  },
  {
    name: "argus_new_machine_key",
    description: "Admin: create a write key for one machine and return the exact commands to connect that machine's Claude Code statusline. The key is shown once.",
    inputSchema: { type: "object", properties: { name: { type: "string", pattern: "^[A-Za-z0-9._-]+$", description: "machine name, e.g. laptop" } }, required: ["name"], additionalProperties: false },
    admin: true,
    run: async (a, c) => {
      const setup: any = await get(c, "/api/setup");
      const r = await fetch(c.base + "/api/keys", { method: "POST", headers: { Authorization: c.auth, "Content-Type": "application/json" }, body: JSON.stringify({ name: a.name }) });
      const k: any = await r.json();
      if (!r.ok) throw new Error(k.error || `HTTP ${r.status}`);
      const url = setup.ingest_url;
      return {
        machine: k.name, key_id: k.id, key: k.key, url,
        run_on_that_machine: [
          "mkdir -p ~/.config/argus",
          `printf 'ARGUS_URL=%s\\nINGEST_TOKEN=%s\\n' '${url}' '${k.key}' > ~/.config/argus/argus.env && chmod 600 ~/.config/argus/argus.env`,
          `curl -fsSL ${url}/contrib/statusline-publish.sh -o ~/.claude/statusline-publish.sh && chmod +x ~/.claude/statusline-publish.sh`,
        ],
        then: "In ~/.claude/settings.json set \"statusLine\": {\"type\":\"command\",\"command\":\"~/.claude/statusline-publish.sh\"}. If a statusLine command already exists, put it in argus.env as ARGUS_NEXT_STATUSLINE=<command> first. After the next prompt the session appears in argus_live.",
        note: "Argus keeps only the key's hash. Do not echo the key anywhere else.",
      };
    },
  },
  {
    name: "argus_revoke_key",
    description: "Admin: revoke a machine key by id (see argus_setup). That machine can no longer send.",
    inputSchema: { type: "object", properties: { id: { type: "integer", minimum: 1 } }, required: ["id"], additionalProperties: false },
    admin: true,
    run: async (a, c) => {
      const r = await fetch(`${c.base}/api/keys/${a.id}`, { method: "DELETE", headers: { Authorization: c.auth } });
      const j: any = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      return j;
    },
  },
];

const sha256hex = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
export const frontmatter = (md: string) => {
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  const fm: Record<string, string> = {};
  if (m) for (const line of m[1].split("\n")) { const i = line.indexOf(":"); if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return fm;
};

const meta = { "io.modelcontextprotocol/serverInfo": SERVER_INFO };
const done = (extra: any) => ({ resultType: "complete", ...extra, _meta: meta });
const listy = (extra: any) => done({ ...extra, ttlMs: 60000, cacheScope: "private" });

async function one(msg: any, c0: Ctx): Promise<any | null> {
  // skills go out with this server's address already filled in
  const c: Ctx = { ...c0, skills: c0.skills.map((sk) => ({ ...sk, text: sk.text.replaceAll("{{ARGUS_URL}}", c0.publicUrl) })) };
  const { id, method, params = {} } = msg || {};
  const isNote = id === undefined || id === null;
  const ok = (result: any) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  const asked = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (asked && !VERSIONS.includes(asked)) return fail(-32022, `unsupported protocol version ${asked}; supported: ${VERSIONS.join(", ")}`);

  const caps = { tools: { listChanged: false }, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } };
  const uriOf = (n: string) => `skill://${n}/SKILL.md`;
  const entry = (sk: Skill) => ({
    uri: uriOf(sk.name),
    frontmatter: { name: sk.name, description: sk.description },
    resources: [{ uri: uriOf(sk.name), digest: `sha256:${sha256hex(sk.text)}`, size: Buffer.byteLength(sk.text) }],
  });
  const byUri = (u: string) => c.skills.find((sk) => uriOf(sk.name) === u);
  const visible = TOOLS.filter((t) => !t.admin || c.admin);

  switch (method) {
    case "server/discover":
      return ok(done({ supportedVersions: VERSIONS, capabilities: caps, instructions: INSTRUCTIONS, ttlMs: 60000, cacheScope: "private" }));
    case "initialize": // legacy handshake
      return ok({ protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: { listChanged: false }, resources: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    case "notifications/initialized":
      return null;
    case "ping":
      return ok({});
    case "tools/list":
      return ok(listy({ tools: visible.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }));
    case "tools/call": {
      const t = TOOLS.find((x) => x.name === params.name);
      if (!t) return fail(-32602, `unknown tool ${params.name}`);
      if (t.admin && !c.admin) return ok(done({ isError: true, content: [{ type: "text", text: "This tool needs the admin key (INGEST_TOKEN)." }] }));
      try {
        const out = await t.run(params.arguments || {}, c);
        return ok(done({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: Array.isArray(out) ? { items: out } : out }));
      } catch (e) {
        return ok(done({ isError: true, content: [{ type: "text", text: String((e as Error).message || e) }] }));
      }
    }
    case "skills/list":
      return ok(listy({ skills: c.skills.map(entry) }));
    case "skills/get": {
      const sk = byUri(params.uri);
      if (!sk) return fail(-32602, `unknown skill ${params.uri}`);
      return ok(listy({ skill: entry(sk) }));
    }
    case "resources/list":
      return ok(listy({ resources: c.skills.map((sk) => ({ uri: uriOf(sk.name), name: `${sk.name} skill`, mimeType: "text/markdown" })) }));
    case "resources/read": {
      const sk = byUri(params.uri);
      if (!sk) return fail(-32602, `unknown resource ${params.uri}`);
      return ok(listy({ contents: [{ uri: uriOf(sk.name), mimeType: "text/markdown", text: sk.text }] }));
    }
    default:
      return isNote ? null : fail(-32601, `method not found: ${method}`);
  }
}

export async function handleMcp(body: any, ctx: Ctx) {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => one(m, ctx)))).filter(Boolean);
    return out.length ? out : null;
  }
  return one(body, ctx);
}
