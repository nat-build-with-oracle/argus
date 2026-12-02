# Argus

Copy everything in the block below and send it to your AI agent (Claude Code, Codex, any agent with a shell). It installs Argus and connects your machine.

`````markdown
---
name: argus
description: Install, run, connect, check and update Argus, a self-hosted dashboard for Claude Code and Codex usage (live sessions, 5-hour and 7-day limits per account with a pace mark, cost per day, tokens per model). Use when the user pastes this skill or says "install argus", "set up a claude usage dashboard", "connect my statusline to argus", "argus key", "push ccusage to argus", "argus status", "update argus".
---

# Argus: install it, connect machines, keep it running

You are an AI agent with a shell. Do the work yourself, one step at a time, and
check each step before the next. Ask the user only where a line says ASK.

Argus is one small container (Bun + SQLite, about 20 MB of RAM). Claude Code sends
it the JSON it already gives a statusline, on every render. No cloud service, no
polling, nothing calls the Anthropic or OpenAI APIs.

```
 claude sessions ──statusline JSON──► statusline-publish.sh ──POST /api/ingest──► argus
                                                                                   │
            agents ──MCP /mcp──► argus_usage, argus_cost, argus_setup …             ▼
                                                                          browser dashboard
```

Rules that hold for every step:

- Never print a key or token back to the user, into a log, or into any file other
  than the one a step names. The one exception: a new machine key is shown once.
- Never expose the dashboard to the public internet. It has no login and shows
  usage and cost. Localhost, a VPN/tailnet address, or a reverse proxy with auth.
- Add optional parts (HTTPS sidecar, scheduler, cron) only when the user asks.
- Never write inside `~/.claude` except `settings.json` (one key) and
  `statusline-publish.sh`. Back up `settings.json` first.

## A. Install the server

Run this on the machine that will host Argus.

### A1. Prerequisites

```bash
docker compose version && git --version && jq --version && curl --version | head -1
```

Anything missing: tell the user the install command for their system and stop.

### A2. Get the code and make the secret

```bash
git clone https://github.com/nat-build-with-oracle/argus ~/argus && cd ~/argus
cp .env.example .env
sed -i.bak "s/^INGEST_TOKEN=$/INGEST_TOKEN=$(openssl rand -hex 24)/" .env && rm .env.bak
chmod 600 .env
```

`INGEST_TOKEN` is the admin key. It unlocks the Setup tab and manages machine keys.
If `~/argus/.env` already exists, keep it: never regenerate a token in place.

### A3. Decide who can reach it (ASK once)

ASK: "Will other machines send to this Argus, or only this one?"

| Answer | Set in `.env` |
|---|---|
| only this machine | leave `ARGUS_BIND=127.0.0.1` |
| others, on a tailnet / VPN | `ARGUS_BIND=<this machine's VPN address>`, or use section D (HTTPS sidecar) and keep `127.0.0.1` |
| others, on a trusted LAN | `ARGUS_BIND=0.0.0.0` |

Set them with `sed` (one line per value; change only what applies):

```bash
cd ~/argus
PORT=8787                                            # change if the check below says it is taken
lsof -nP -iTCP:$PORT -sTCP:LISTEN && echo "$PORT is taken: set PORT to a free one and rerun"
sed -i.bak "s/^MACHINE=.*/MACHINE=$(hostname -s | tr '[:upper:]' '[:lower:]')/" .env
sed -i.bak "s#^TZ=.*#TZ=Asia/Bangkok#" .env          # the user's zone: days are cut in it
sed -i.bak "s/^ARGUS_PORT=.*/ARGUS_PORT=$PORT/" .env
sed -i.bak "s/^ARGUS_BIND=.*/ARGUS_BIND=127.0.0.1/" .env
rm -f .env.bak && grep -E '^(MACHINE|TZ|ARGUS_PORT|ARGUS_BIND)=' .env
```

### A4. Start and check

```bash
docker compose up -d --build
docker compose ps                      # argus must say "healthy"
. ./.env
curl -fsS "http://${ARGUS_BIND}:${ARGUS_PORT}/api/stats" >/dev/null && echo "argus is up"
```

Not healthy after a minute: `docker compose logs --tail 40 argus`. The usual causes
are a taken port and an `INGEST_TOKEN` shorter than 16 characters (the server
refuses to start without one).

### A5. Tell the user

- the dashboard address, `http://<ARGUS_BIND>:<ARGUS_PORT>`;
- that the **Setup** tab unlocks with the admin key in `~/argus/.env` (tell them
  where it is; do not print it);
- that nothing shows until a machine is connected: do section B now for this one.

## B. Connect a machine

Run this on each machine whose Claude Code should report. The host itself may use
the admin key; every other machine gets its own key.

### B1. Get a key for this machine

On the Argus host. For the host itself, create the key straight into the config so
it is never printed:

```bash
cd ~/argus
mkdir -p ~/.config/argus
K=$(contrib/argus-key.sh new "$(hostname -s)" --key-only)
. ./.env
printf 'ARGUS_URL=http://%s:%s\nINGEST_TOKEN=%s\n' "$ARGUS_BIND" "$ARGUS_PORT" "$K" > ~/.config/argus/argus.env
chmod 600 ~/.config/argus/argus.env && unset K
```

On the host, that is all of B1 and the config part of B3: skip B2's `ARGUS_URL=`
line (use the one in argus.env: `. ~/.config/argus/argus.env`) and skip the `printf`
in B3. For another machine,
`contrib/argus-key.sh new <machine-name>` prints the key once (it starts with `ak_`):
hand it to that machine only. Argus stores only its SHA-256, so a
lost key cannot be shown again: make a new one and revoke the old
(`contrib/argus-key.sh list`, `contrib/argus-key.sh revoke <id>`). The Setup tab
does the same with buttons.

If you are not on the host, ASK the user for the Argus address and a machine key.

### B2. Check the address from this machine

```bash
ARGUS_URL=<address>            # e.g. http://127.0.0.1:8787 or https://argus.example.ts.net
curl -fsS -o /dev/null -w "%{http_code}\n" "$ARGUS_URL/api/stats"     # must print 200
command -v jq curl
```

### B3. Config, publisher, settings

```bash
mkdir -p ~/.config/argus
# skip the next two lines if B1 already wrote argus.env on this machine
printf 'ARGUS_URL=%s\nINGEST_TOKEN=%s\n' "$ARGUS_URL" '<machine key>' > ~/.config/argus/argus.env
chmod 600 ~/.config/argus/argus.env
mkdir -p ~/.claude
curl -fsSL "$ARGUS_URL/contrib/statusline-publish.sh" -o ~/.claude/statusline-publish.sh
chmod +x ~/.claude/statusline-publish.sh && bash -n ~/.claude/statusline-publish.sh
```

Keep the user's current statusline, if there is one:

```bash
[ -f ~/.claude/settings.json ] && jq '.statusLine // "none"' ~/.claude/settings.json || echo '"none" (no settings.json yet)'
```

A command other than `statusline-publish.sh`: append
`ARGUS_NEXT_STATUSLINE=<that command>` to `~/.config/argus/argus.env`. The publisher
sends to Argus, then runs that command, so the status line looks the same as before.

Then set one key, with a backup:

```bash
[ -f ~/.claude/settings.json ] && cp ~/.claude/settings.json ~/.claude/settings.json.bak-argus
tmp=$(mktemp)
jq '.statusLine = {"type":"command","command":"~/.claude/statusline-publish.sh"}' \
  ~/.claude/settings.json 2>/dev/null > "$tmp" \
  || echo '{"statusLine":{"type":"command","command":"~/.claude/statusline-publish.sh"}}' > "$tmp"
cat "$tmp" > ~/.claude/settings.json && rm -f "$tmp"   # cat keeps the file's own mode (mv would leave 600)
```

### B4. Prove it

```bash
echo '{"session_id":"argus-connect-test","model":{"id":"connect-test","display_name":"connect test"},"context_window":{"used_percentage":1}}' \
  | ~/.claude/statusline-publish.sh
sleep 2
curl -fsS "$ARGUS_URL/api/live" | jq '[.[] | select(.session_id=="argus-connect-test")] | length'   # 1 or more
```

`0` means the row did not arrive:

| Check | Cause | Fix |
|---|---|---|
| `curl -s -o /dev/null -w "%{http_code}" -X POST "$ARGUS_URL/api/ingest" -H "Authorization: Bearer <key>" -d '{}'` prints 401 | wrong or revoked key | new key (B1) |
| `/api/stats` is not 200 | network / VPN | reconnect |
| the publisher printed nothing | `jq` missing | install it |

### B5. Account labels

Usage windows are grouped by account name. A session's account is
`CLAUDE_TOKEN_NAME` (or `ARGUS_ACCOUNT`) in the shell that starts Claude Code, else
`default`. Someone with several Claude accounts sets it per shell or per repo
`.envrc`. Offer this; do not invent names.

Undo: `mv ~/.claude/settings.json.bak-argus ~/.claude/settings.json` and
`rm -r ~/.config/argus ~/.claude/statusline-publish.sh`.

## C. Give agents access (MCP)

Argus serves MCP at `/mcp` (Streamable HTTP, stateless).

```bash
claude mcp add --transport http argus <address>/mcp --header "Authorization: Bearer <key>"
```

| Tool | Key | What |
|---|---|---|
| `argus_usage` | any | 5h / 7d % per account, reset time, pace against even spend |
| `argus_live` | any | recent sessions |
| `argus_cost` | any | cost per day, range total, all-time total |
| `argus_models` | any | messages and tokens per model and account |
| `skills_index`, `skills_read` | any | the skills this server ships, as text |
| `argus_setup` | admin | address to send to, Tailscale state, counts, keys |
| `argus_new_machine_key` | admin | makes a key and returns the commands for that machine |
| `argus_revoke_key` | admin | revoke a key |

The same skills are plain files at `<address>/skills/<name>/SKILL.md`.

## D. HTTPS on a tailnet (optional)

Only if the user wants an `https://` address on their Tailscale network.

```bash
cd ~/argus
docker compose --profile tailscale up -d --build
```

Leave `TS_AUTHKEY` empty to log in by hand: open the Setup tab, press
**Log in to Tailscale**, approve the machine. Or put an auth key in `.env` as
`TS_AUTHKEY=tskey-auth-…` before starting. `TS_HOSTNAME` (default `argus`) is the
machine name; the address becomes `https://<TS_HOSTNAME>.<tailnet>.ts.net`.

Check:

```bash
. ./.env
curl -fsS "http://${ARGUS_BIND}:${ARGUS_PORT}/api/setup" -H "Authorization: Bearer $INGEST_TOKEN" \
  | jq '.tailscale | {state, url}'
```

`state` must be `Running` and `url` set. Machines then use that URL in section B.

## E. Cost numbers (optional)

Argus does not compute dollars. `ccusage` does, from the local logs; push its numbers
from any machine that has run Claude Code:

```bash
curl -fsSL "$ARGUS_URL/contrib/ccusage-inject.sh" -o ~/.config/argus/ccusage-inject.sh
chmod +x ~/.config/argus/ccusage-inject.sh
DAYS=35 ~/.config/argus/ccusage-inject.sh
```

It reads `~/.config/argus/argus.env`, posts the daily totals, reads every day back
and exits non-zero on any difference. Report its last line as it is
(`verified: N days match ccusage, total $X`). For a continuous feed offer a cron
line (`*/10 * * * * ~/.config/argus/ccusage-inject.sh`); do not install it unasked.
Needs `npx` (or set `CCUSAGE="bunx ccusage@latest"`).

## F. Tokens per model, Codex (optional)

```bash
cd ~/argus && docker compose --profile scheduler up -d --build
```

Adds Dagu, which runs `dags/model-usage.yaml` every minute: it reads
`~/.claude/projects` and `~/.codex/sessions` (mounted read-only) and posts tokens per
model. Codex rate limits become a `codex` account row. Dagu's page is at
`http://127.0.0.1:<DAGU_PORT>` (default 8080). It uses about 200 MB of RAM, which is
why it is off by default.

## G. Continue from another Argus (optional)

```bash
cd ~/argus
docker compose cp /path/to/old-argus.sqlite argus:/data/import.sqlite
docker compose exec -T argus bun /app/scripts/import-sqlite.ts /data/import.sqlite
docker compose exec -T argus rm -f /data/import.sqlite
```

A merge, safe to run twice. It prints rows before and after per table. Keys are
never imported.

## H. Status and update

```bash
cd ~/argus && docker compose ps
. ./.env
curl -fsS "http://${ARGUS_BIND}:${ARGUS_PORT}/api/setup" -H "Authorization: Bearer $INGEST_TOKEN" \
  | jq '{stats, keys: [.keys[] | {name, last_used_at, revoked: (.revoked_at != null)}]}'
```

A machine whose key shows no recent `last_used_at` is not sending: redo B4 there.

Update: `cd ~/argus && git pull && docker compose up -d --build && docker compose ps`.
Data lives in the `argus-data` volume and survives it. Back up with
`docker compose cp argus:/data/argus.sqlite ./argus-backup.sqlite`.

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `INGEST_TOKEN` | required | admin key, at least 16 characters |
| `ARGUS_BIND` / `ARGUS_PORT` | `127.0.0.1` / `8787` | dashboard and ingest address |
| `MACHINE` | `local` | label on this host's rows |
| `TZ` | `UTC` | zone used to cut days |
| `TS_AUTHKEY` / `TS_HOSTNAME` | empty / `argus` | HTTPS sidecar (`--profile tailscale`) |
| `DAGU_BIND` / `DAGU_PORT` | `127.0.0.1` / `8080` | scheduler page (`--profile scheduler`) |
| `CLAUDE_HOME` / `CODEX_DIR` | empty = `~/.claude` / `~/.codex` | log folders the scheduler reads |
| `MQTT_USER` / `MQTT_PASSWORD` / `MQTT_BIND` / `MQTT_PORT` | `argus` / empty / `0.0.0.0` / `1883` | broker (`--profile mqtt`), unused otherwise |
| `CODEX_ACCOUNT` | `codex` | account name for Codex |
| `USAGE_PROBE_ONLY` | unset | `1` = usage windows only from rows a dedicated probe wrote |

## When you finish

Tell the user, in a few lines: the dashboard address, which machines are connected
and proven (B4 printed 1), what optional parts are on, where the admin key lives,
and the one command to update.
`````
