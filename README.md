# Argus — real-time Claude/Codex telemetry dashboard

> "The hundred-eyed watchman who never sleeps."

Fleet-wide cost and quota monitoring for Claude Code / Codex sessions. MQTT
telemetry in, a live React dashboard out — running entirely on Cloudflare's free
tier (Workers + D1 + a Durable Object).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/nat-build-with-oracle/argus)

One click provisions the Worker + D1 (schema applied from `worker/migrations`).
After it deploys, set the ingest secret and point Telegraf at it — see
[Quick start](#quick-start-one-click).

## What it does

- **Ingests** MQTT telemetry (`claude/#` + `codex/#`) via Telegraf → `POST /api/ingest`
- **Stores** it in Cloudflare D1 (SQLite)
- **Pushes** every row to the browser in real time over a WebSocket (Durable
  Object fan-out) — no polling lag, no broker credentials in the client
- **Tracks** cost, context %, and 5h/7d rate-limit windows per account / oracle / model / repo

## Architecture

```
statusline / app ──MQTT──▶ broker ──▶ Telegraf ──POST /api/ingest──▶ Worker ──▶ D1
                                                                        │
                                                          Durable Object (LiveHub)
                                                                        │
                                                              WebSocket /api/ws
                                                                        ▼
                                                                    browser (read-only, live)
```

The browser never talks to the broker and holds no credentials — the Worker is
the single fan-out point. See `worker/src/index.ts` (`LiveHub`).

## Quick start (one-click)

**Path A — Deploy button.** Click the button above → Cloudflare forks the repo,
creates the D1 database, applies the schema, and deploys. Then set the ingest
secret:

```bash
wrangler secret put INGEST_TOKEN   # any long random string; Telegraf sends it as Bearer
```

**Path B — scripted.** Prereqs: [Bun](https://bun.sh), a Cloudflare account, `wrangler login`.

```bash
cp .env.example .env          # fill in CF_ACCOUNT_ID, MQTT_*, INGEST_TOKEN …
bun run setup                 # creates D1, applies schema, sets secret, builds + deploys
```

### Setup prompt for AI agents

<details><summary>Copy this to Claude Code / Cursor to set it up for you</summary>

> Deploy this repo (Argus) to my Cloudflare account. It's a Hono Worker in
> `worker/` serving a Vite React app in `web/`, backed by D1 and a `LiveHub`
> Durable Object. Steps: `wrangler login`; create the D1 `claude-telemetry` and
> put its id in `worker/wrangler.toml`; apply `worker/migrations/0001_init.sql`;
> `wrangler secret put INGEST_TOKEN` (a random string); build `web/` then
> `wrangler deploy` from `worker/`. Then give me a `claude-telemetry.conf` from
> `claude-telemetry.conf.example` with my broker/topics filled in, and the
> `INGEST_URL` pointing at the deployed Worker.

</details>

Then point Telegraf at your Worker:

```bash
cp claude-telemetry.conf.example claude-telemetry.conf   # reads MQTT_* + INGEST_* from env
telegraf --config claude-telemetry.conf
```

Open the `*.workers.dev` URL `bun run setup` prints. Done.

Everything deploy-specific comes from **`.env`** — broker, topics, MQTT
credentials, ingest URL/token, Cloudflare account/D1 ids, custom domain, and the
optional `HELD_ACCOUNTS` account filter. Nothing is hardcoded.

## Structure

```
worker/          CF Worker (Hono) — API, WebSocket hub, serves the UI
  src/index.ts   routes: /api/ingest /api/live /api/ws /api/account-usage …
  schema.sql     D1 table schema
  wrangler.toml.example   deploy template (rendered by scripts/setup.ts)
web/             React + Tailwind + Vite dashboard
  src/hooks.ts   data hooks + shared live WebSocket
scripts/
  setup.ts       one-click installer
claude-telemetry.conf.example   Telegraf config (env-templated)
.env.example
```

## Manual deploy

```bash
cd worker && bun run deploy   # builds web/ first, then wrangler deploy
```

## Origin

Spun out of `laris-co/homelab/scripts/telegraf/`. Born 2026-07-03.
Named after Argus Panoptes — the hundred-eyed giant of Greek myth.
