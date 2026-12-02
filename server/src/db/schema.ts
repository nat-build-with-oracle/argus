// Drizzle schema — port of worker/schema.sql (D1) to real sqlite file.
// Column shapes kept 1:1 with D1 so raw queries in src/index.ts need zero rewrite.
import { sqliteTable, text, integer, real, uniqueIndex, index, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  oracle: text("oracle").notNull().default("unknown"),
  machine: text("machine").notNull().default("unknown"),
  model: text("model"),
  branch: text("branch"),
  repoOwner: text("repo_owner"),
  repoName: text("repo_name"),
  sessionId: text("session_id"),
  sessionName: text("session_name"),
  shortDir: text("short_dir"),
  costUsd: real("cost_usd"),
  durationMs: integer("duration_ms"),
  apiDurationMs: integer("api_duration_ms"),
  linesAdded: integer("lines_added"),
  linesRemoved: integer("lines_removed"),
  contextUsedPct: integer("context_used_pct"),
  contextRemainingPct: integer("context_remaining_pct"),
  contextWindowSize: integer("context_window_size"),
  rate5hPct: integer("rate_5h_pct"),
  rate7dPct: integer("rate_7d_pct"),
  rate5hResetsAt: integer("rate_5h_resets_at").default(0),
  rate7dResetsAt: integer("rate_7d_resets_at").default(0),
  account: text("account").default(""),
  effort: text("effort"),
  version: text("version"),
  federation: text("federation"),
  branchDirty: integer("branch_dirty").default(0),
  fastMode: integer("fast_mode").default(0),
  over200k: integer("over_200k").default(0),
  publishedAt: integer("published_at"),
  createdAt: integer("created_at").default(sql`(unixepoch() * 1000)`),
}, (t) => ({
  uqSessionPublished: uniqueIndex("uq_session_published").on(t.sessionId, t.publishedAt),
  idxOracle: index("idx_oracle").on(t.oracle),
  idxMachine: index("idx_machine").on(t.machine),
  idxPublished: index("idx_published").on(t.publishedAt),
  idxSessionId: index("idx_session_id").on(t.sessionId),
}));

export const displayMap = sqliteTable("display_map", {
  machine: text("machine").notNull(),
  oracle: text("oracle").notNull(),
  display: integer("display").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.machine, t.oracle] }),
}));

export const transcriptPool = sqliteTable("transcript_pool", {
  machine: text("machine").primaryKey(),
  tokens: integer("tokens").notNull(),
  messages: integer("messages").notNull(),
  burnPerHr: integer("burn_per_hr").notNull(),
  resetsAt: integer("resets_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

// not in worker/schema.sql originally — created ad hoc in D1 (see
// worker/src/index.ts INSERT INTO drift). Defined properly here.
export const drift = sqliteTable("drift", {
  machine: text("machine").notNull(),
  pid: integer("pid").notNull(),
  cwd: text("cwd").notNull().default(""),
  assigned: text("assigned").notNull().default(""),
  running: text("running").notNull().default(""),
  org: text("org").notNull().default(""),
  started: text("started").notNull().default(""),
  updatedAt: integer("updated_at").notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.machine, t.pid] }),
}));

export const ccusageDaily = sqliteTable("ccusage_daily", {
  machine: text("machine").notNull(),
  day: text("day").notNull(),
  costUsd: real("cost_usd").notNull(),
  totalTokens: integer("total_tokens").notNull(),
  models: text("models").notNull().default(""),
  updatedAt: integer("updated_at").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.machine, t.day] }) }));

export const ccusageBlock = sqliteTable("ccusage_block", {
  machine: text("machine").primaryKey(),
  startAt: integer("start_at").notNull(),
  endAt: integer("end_at").notNull(),
  costUsd: real("cost_usd").notNull(),
  totalTokens: integer("total_tokens").notNull(),
  costPerHr: real("cost_per_hr").notNull(),
  tokensPerMin: real("tokens_per_min").notNull(),
  projCostUsd: real("proj_cost_usd").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const ccusageAgent = sqliteTable("ccusage_agent", {
  machine: text("machine").notNull(),
  day: text("day").notNull(),
  agent: text("agent").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  cacheCreate: integer("cache_create").notNull(),
  cacheRead: integer("cache_read").notNull(),
  totalTokens: integer("total_tokens").notNull(),
  costUsd: real("cost_usd").notNull(),
  models: text("models").notNull().default(""),
  updatedAt: integer("updated_at").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.machine, t.day, t.agent] }) }));

export const modelUsage = sqliteTable("model_usage", {
  machine: text("machine").notNull(),
  src: text("src").notNull(),
  sessionId: text("session_id").notNull().default(""),
  project: text("project").notNull().default(""),
  account: text("account").notNull().default(""),
  day: text("day").notNull(),
  model: text("model").notNull(),
  msgs: integer("msgs").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  cacheCreate: integer("cache_create").notNull(),
  cacheRead: integer("cache_read").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.machine, t.src, t.day, t.model] }), idxDay: index("idx_model_usage_day").on(t.day) }));
