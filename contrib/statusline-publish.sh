#!/usr/bin/env bash
# Claude Code statusLine command that also sends the session to Argus.
#
# Claude Code pipes a JSON object (model, cost, context window, rate limits...)
# to the statusLine command on every render. This script forwards that JSON to
# Argus, then prints a one-line status (or hands the same JSON to your existing
# statusline: ARGUS_NEXT_STATUSLINE=~/.claude/my-statusline.sh).
#
# Setup:
#   1. ~/.config/argus/argus.env
#        ARGUS_URL=http://argus-host:8787
#        INGEST_TOKEN=...
#      (or, with the optional MQTT profile: ARGUS_MQTT_HOST / _PORT / _USER / _PASSWORD)
#   2. ~/.claude/settings.json:
#        "statusLine": { "type": "command", "command": "~/.claude/statusline-publish.sh" }
# Needs: jq and curl (MQTT mode: mosquitto_pub).
input=$(cat)

conf="${ARGUS_CONF:-$HOME/.config/argus/argus.env}"
# shellcheck disable=SC1090
[ -f "$conf" ] && . "$conf"

if { [ -n "${ARGUS_URL:-}" ] || [ -n "${ARGUS_MQTT_HOST:-}" ]; } && command -v jq >/dev/null; then
  cwd=$(printf '%s' "$input" | jq -r '.workspace.current_dir // .cwd // empty')
  sid=$(printf '%s' "$input" | jq -r '.session_id // "unknown"')
  top=$(git -C "${cwd:-.}" rev-parse --show-toplevel 2>/dev/null)
  project=$(basename "${top:-${cwd:-unknown}}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9._-\n' '-')
  branch=$(git -C "${cwd:-.}" branch --show-current 2>/dev/null)
  machine=$(hostname -s | tr '[:upper:]' '[:lower:]')
  payload=$(printf '%s' "$input" | jq -c \
    --arg oracle "$project" --arg machine "$machine" --arg branch "${branch:-}" \
    --arg account "${CLAUDE_TOKEN_NAME:-${ARGUS_ACCOUNT:-default}}" --arg dir "$(basename "${cwd:-}")" \
    --argjson published_at "$(($(date +%s) * 1000))" \
    '. + {oracle: $oracle, machine: $machine, branch: $branch, account: $account, short_dir: $dir, published_at: $published_at}' 2>/dev/null)
  if [ -n "$payload" ] && [ -n "${ARGUS_MQTT_HOST:-}" ] && command -v mosquitto_pub >/dev/null; then
    (printf '%s' "$payload" | mosquitto_pub -h "$ARGUS_MQTT_HOST" -p "${ARGUS_MQTT_PORT:-1883}" \
      -u "${ARGUS_MQTT_USER:-argus}" -P "${ARGUS_MQTT_PASSWORD:-}" \
      -t "claude/$machine/$(whoami)/$project/$sid" -s -q 0 -r >/dev/null 2>&1 &)
  elif [ -n "$payload" ] && [ -n "${ARGUS_URL:-}" ]; then
    # backgrounded with a short timeout: a slow or absent server never delays the prompt
    (printf '%s' "$payload" | curl -fsS -m 3 -X POST "$ARGUS_URL/api/ingest" \
      -H "Content-Type: application/json" -H "Authorization: Bearer ${INGEST_TOKEN:-}" --data-binary @- >/dev/null 2>&1 &)
  fi
fi

if [ -n "${ARGUS_NEXT_STATUSLINE:-}" ]; then
  printf '%s' "$input" | eval "$ARGUS_NEXT_STATUSLINE"
else
  printf '%s' "$input" | jq -r '"\(.model.display_name // "?") · ctx \(.context_window.used_percentage // 0)%" +
    (if .rate_limits.seven_day then " · 7d \(.rate_limits.seven_day.used_percentage|floor)%" else "" end)' 2>/dev/null
fi
