#!/usr/bin/env bash
# Push this machine's `ccusage` numbers into Argus, then check they landed.
# Argus does not bundle ccusage; run this from the host (by hand, cron, or the
# /argus skill) on any machine whose cost you want on the Cost tab.
#
#   contrib/ccusage-inject.sh            # last 2 days
#   DAYS=35 contrib/ccusage-inject.sh    # backfill
#
# Config: env or ~/.config/argus/argus.env
#   ARGUS_URL=http://127.0.0.1:8787  INGEST_TOKEN=...  MACHINE=my-laptop
# Needs: npx (or bunx via CCUSAGE="bunx ccusage@latest"), jq, curl.
set -euo pipefail
conf="${ARGUS_CONF:-$HOME/.config/argus/argus.env}"
# shellcheck disable=SC1090
[ -f "$conf" ] && . "$conf"
: "${ARGUS_URL:=http://127.0.0.1:8787}"
: "${INGEST_TOKEN:?set INGEST_TOKEN (env or $conf)}"
: "${MACHINE:=$(hostname -s | tr '[:upper:]' '[:lower:]')}"
: "${DAYS:=2}"
: "${CCUSAGE:=npx -y ccusage@latest}"

if date -v-1d +%Y%m%d >/dev/null 2>&1; then since=$(date -v-"$((DAYS - 1))"d +%Y%m%d)   # BSD/macOS
else since=$(date -d "$((DAYS - 1)) days ago" +%Y%m%d); fi                              # GNU

daily=$($CCUSAGE daily --json --by-agent --since "$since")
block=$($CCUSAGE blocks --active --json 2>/dev/null | jq -c '[.blocks[]? | select(.isActive)][0] // null' || echo null)
[ -n "$block" ] || block=null

body=$(jq -cn --arg machine "$MACHINE" --argjson d "$daily" --argjson block "$block" '{machine: $machine, daily: ($d.daily // []), block: $block}')
resp=$(printf '%s' "$body" | curl -fsS -X POST "$ARGUS_URL/api/ccusage" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $INGEST_TOKEN" --data-binary @-)
echo "posted: $resp"

# verify: every day just sent must read back with the same cost
want=$(printf '%s' "$daily" | jq -c '[.daily[]? | {day: (.period // .date), cost: (.totalCost * 100 | round)}]')
got=$(curl -fsS "$ARGUS_URL/api/ccusage/table?days=all" | jq -c --arg m "$MACHINE" \
  '[.rows[]? | select(.agent == "all" and (.machine // $m) == $m) | {day, cost: (.cost_usd * 100 | round)}]')
bad=$(jq -n --argjson want "$want" --argjson got "$got" \
  '[$want[] | . as $w | select(($got | map(select(.day == $w.day and .cost == $w.cost)) | length) == 0)]')
if [ "$(printf '%s' "$bad" | jq length)" = "0" ]; then
  echo "verified: $(printf '%s' "$want" | jq length) days match ccusage, total \$$(printf '%s' "$daily" | jq '.totals.totalCost // 0 | . * 100 | round / 100')"
else
  echo "MISMATCH on: $bad" >&2; exit 1
fi
