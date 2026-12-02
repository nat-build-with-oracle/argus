# Argus reference (for people)

Self-hosted dashboard for Claude Code and Codex usage: live sessions, 5-hour and
7-day usage windows per account with a pace mark, cost per day, and tokens per
model (Fable, Opus, Sonnet, GPT/Codex). The default install is **one small
container** fed straight from your Claude Code statusline. No cloud services.

## Install

```
git clone https://github.com/<owner>/argus && cd argus
cp .env.example .env        # set INGEST_TOKEN (openssl rand -hex 24)
docker compose up -d --build
```

Dashboard: http://127.0.0.1:8787

Using Claude Code? Copy `skills/argus` into `~/.claude/skills/` and run `/argus install`.

## How it works

```
 claude sessions ──statusline JSON──► contrib/statusline-publish.sh
                                              │ POST /api/ingest (curl, background)
                                              ▼
                                      argus  (bun + sqlite, one container)
                                              │
                                              ▼
                                   browser  (+ /api/ws live push)

 optional, off by default
   --profile scheduler   Dagu runs dags/model-usage.yaml every minute:
                         tokens per model from ~/.claude/projects and ~/.codex/sessions
   --profile mqtt        mosquitto + telegraf, if you want a broker in between
   contrib/ccusage-inject.sh   push `ccusage` cost numbers from any machine, verified
```

| Piece | Runs | What it does |
|---|---|---|
| `tailscale` | `--profile tailscale` | sidecar: HTTPS on your tailnet, its own machine name |
| `argus` | always | Bun + Elysia server, SQLite in the `argus-data` volume, web UI and `/api` |
| `statusline-publish.sh` | on each machine | forwards the statusline JSON on every render; real time, no polling |
| `scheduler` | `--profile scheduler` | Dagu: per-model token collector with a run history UI |
| `mosquitto`, `telegraf` | `--profile mqtt` | MQTT path into the same `/api/ingest` |
| `ccusage-inject.sh` | by hand, cron or `/argus cost` | posts `ccusage daily --by-agent` and checks every day reads back equal |

## HTTPS on your tailnet

```
# .env: TS_AUTHKEY=tskey-auth-...   TS_HOSTNAME=argus
docker compose --profile tailscale up -d
```

A Tailscale sidecar joins your tailnet as its own machine and serves Argus at
`https://argus.<your-tailnet>.ts.net` with a real certificate. Nothing on the host
changes (no host tailscale, no sudo, no published port needed: set `ARGUS_BIND` to
`127.0.0.1` or drop the port). Statuslines then use that https URL.

## For AI agents: MCP

Argus serves MCP at `/mcp` (Streamable HTTP, stateless, spec 2026-07-28, legacy
`initialize` also answered). An agent connects once and can read usage and set up
machines without anyone following this README:

```
claude mcp add --transport http argus https://<argus host>/mcp --header "Authorization: Bearer <key>"
```

| Tool | Key | What |
|---|---|---|
| `argus_usage` | any | 5h / 7d % per account, reset time, pace |
| `argus_live` | any | recent sessions |
| `argus_cost` | any | ccusage $ per day, totals |
| `argus_models` | any | messages and tokens per model and account |
| `argus_setup` | admin | URL to send to, Tailscale state and login link, keys |
| `argus_new_machine_key` | admin | creates a key and returns the commands to connect a machine |
| `argus_revoke_key` | admin | revoke a key |

The `argus` skill (how to run and connect Argus) is served over MCP too
(Skills-over-MCP extension), so clients that support it list it as `argus:argus`.

## Keys

`INGEST_TOKEN` in `.env` is the admin key. Give every other machine its own key,
so one can be revoked without touching the rest:

```
contrib/argus-key.sh new laptop-a     # prints the key once
contrib/argus-key.sh list             # name, prefix, last used, revoked
contrib/argus-key.sh revoke 3
```

Argus stores only the SHA-256 of each key (keys are 32 random bytes, so a hash is
enough; nothing is stored that could be shown again). Machine keys can write
(`/api/ingest`, `/api/ccusage`, `/api/model-usage`) but cannot manage keys.

## Connect a machine's statusline

Claude Code passes a JSON object (model, context window, rate limits) to the
`statusLine` command on every render. `contrib/statusline-publish.sh` sends it to
Argus in the background and then prints a status line, or hands the JSON to your
existing one.

```
mkdir -p ~/.config/argus && cat > ~/.config/argus/argus.env <<CONF
ARGUS_URL=http://<argus host>:8787
INGEST_TOKEN=<this machine's key from argus-key.sh new>
# ARGUS_NEXT_STATUSLINE=~/.claude/my-statusline.sh
CONF
chmod 600 ~/.config/argus/argus.env
cp contrib/statusline-publish.sh ~/.claude/
# ~/.claude/settings.json: "statusLine": {"type":"command","command":"~/.claude/statusline-publish.sh"}
```

Needs `jq` and `curl`. Set `CLAUDE_TOKEN_NAME` (or `ARGUS_ACCOUNT`) per shell or
per repo `.envrc` to label which account a session uses.

## Cost numbers (ccusage)

Argus does not bundle ccusage. Push its numbers from any machine:

```
contrib/ccusage-inject.sh             # last 2 days, then verifies
DAYS=35 contrib/ccusage-inject.sh     # backfill
```

It reads the same `~/.config/argus/argus.env`, posts to `/api/ccusage`, reads the
days back and exits non-zero if any day differs. Put it in cron if you want it
continuous.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `INGEST_TOKEN` | required | admin key: writes and manages machine keys, at least 16 characters |
| `ARGUS_BIND` / `ARGUS_PORT` | `127.0.0.1` / `8787` | dashboard and ingest address; no login, keep it private |
| `MACHINE` | `local` | label on this machine's rows |
| `TZ` | `UTC` | timezone used to cut days |
| `DAGU_BIND` / `DAGU_PORT` | `127.0.0.1` / `8080` | scheduler UI (`--profile scheduler`) |
| `CLAUDE_HOME` / `CODEX_DIR` | `~/.claude` / `~/.codex` | log directories, mounted read-only (`--profile scheduler`) |
| `CODEX_ACCOUNT` | `codex` | account name for Codex on the pace board |
| `MQTT_USER` / `MQTT_PASSWORD` / `MQTT_PORT` | `argus` / empty / `1883` | broker (`--profile mqtt`) |

## Per-account split of model usage

The model-usage collector names a session's account from `CLAUDE_TOKEN_NAME` in the
`.envrc` of the repo the session ran in. Mount your repo root read-only at the same
path to enable it, in `docker-compose.override.yml`:

```
services:
  scheduler:
    volumes:
      - /home/me/code:/home/me/code:ro
```

## Move or merge history

To continue from another Argus (an older install, another machine), merge its
database into this one. Idempotent: running it twice adds nothing.

```
docker compose cp old-argus.sqlite argus:/data/import.sqlite
docker compose exec -T argus bun /app/scripts/import-sqlite.ts /data/import.sqlite
```

## Notes

- Everything is local. The collectors read logs from disk; nothing calls the
  Anthropic or OpenAI APIs.
- Resource use: the default install is one Bun process and one SQLite file.
- Codex (`--profile scheduler`): each `token_usage_record` in `~/.codex/sessions` is one response; its rate
  limits (5-hour and weekly) become the `codex` row on the pace board.
- Re-sending is safe: collectors post absolute totals keyed by file, day and model.

## Development

```
cd server && bun install && INGEST_TOKEN=dev-token-0123456789 bun run dev
cd web && bun install && bun run dev
```

MIT licensed.
