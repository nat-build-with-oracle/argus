#!/usr/bin/env bun
/**
 * setup.ts — one-click install for Argus.
 *
 *   1. cp .env.example .env   &&  fill it in
 *   2. wrangler login          (if not already)
 *   3. bun run setup           (this script)
 *
 * Creates the D1 database, writes worker/wrangler.toml from the template + your
 * .env, applies the schema, stores the ingest secret, builds the UI, and deploys.
 * Bun auto-loads .env, so values are read from process.env.
 */
import { $ } from "bun";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) { console.error(`✗ missing ${k} in .env (copy .env.example → .env and fill it in)`); process.exit(1); }
  return v;
};

const ACCOUNT = need("CF_ACCOUNT_ID");
const DB_NAME = process.env.D1_DATABASE_NAME || "claude-telemetry";
const INGEST_TOKEN = need("INGEST_TOKEN");
const DOMAIN = process.env.CUSTOM_DOMAIN?.trim();
const HELD = process.env.HELD_ACCOUNTS?.trim();

console.log("🔭 Argus setup\n");

// 1. Create (or find) the D1 database → capture its id.
console.log("① D1 database…");
let dbId = process.env.D1_DATABASE_ID?.trim();
if (!dbId) {
  const out = await $`wrangler d1 create ${DB_NAME}`.text().catch((e) => e.stdout?.toString() ?? "");
  dbId = out.match(/database_id\s*=\s*"([0-9a-f-]+)"/)?.[1]
      ?? out.match(/"uuid":\s*"([0-9a-f-]+)"/)?.[1];
  if (!dbId) {
    console.error("  couldn't parse database_id — run `wrangler d1 create " + DB_NAME + "` and set D1_DATABASE_ID in .env");
    process.exit(1);
  }
}
console.log(`  database_id = ${dbId}`);

// 2. Render worker/wrangler.toml from the template.
console.log("② wrangler.toml…");
let toml = await Bun.file("worker/wrangler.toml.example").text();
toml = toml.replace("YOUR_CLOUDFLARE_ACCOUNT_ID", ACCOUNT).replace("YOUR_D1_DATABASE_ID", dbId!);
if (DOMAIN) {
  toml = toml.replace(
    /# \[\[routes\]\]\n# pattern = "argus\.example\.com"\n# custom_domain = true/,
    `[[routes]]\npattern = "${DOMAIN}"\ncustom_domain = true`,
  );
}
if (HELD) toml = toml.replace(/# \[vars\]\n# HELD_ACCOUNTS = ".*"/, `[vars]\nHELD_ACCOUNTS = "${HELD}"`);
await Bun.write("worker/wrangler.toml", toml);
console.log("  wrote worker/wrangler.toml");

// 3. Apply schema.
console.log("③ schema…");
await $`wrangler d1 execute ${DB_NAME} --remote --file worker/schema.sql`.cwd("worker");

// 4. Ingest secret.
console.log("④ ingest secret…");
await $`echo ${INGEST_TOKEN} | wrangler secret put INGEST_TOKEN`.cwd("worker").nothrow();

// 5. Build UI + deploy.
console.log("⑤ build + deploy…");
await $`bun install`.cwd("web").nothrow();
await $`bun run build`.cwd("web");
await $`wrangler deploy`.cwd("worker");

console.log(`
✅ Done.
   • Point Telegraf at this Worker: set INGEST_URL to  https://<your-worker>/api/ingest
     (use claude-telemetry.conf.example — it reads MQTT + ingest config from env)
   • Open the dashboard at your *.workers.dev URL${DOMAIN ? ` or https://${DOMAIN}` : ""}
`);
