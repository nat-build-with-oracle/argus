#!/usr/bin/env bash
# Manage per-machine write keys. Run on the Argus host, in the repo directory
# (it reads the admin INGEST_TOKEN from .env).
#
#   contrib/argus-key.sh new <machine-name>   # prints the key ONCE
#   K=$(contrib/argus-key.sh new <machine-name> --key-only)   # just the key, for a script
#   contrib/argus-key.sh list
#   contrib/argus-key.sh revoke <id>
#
# A machine uses its key as INGEST_TOKEN in ~/.config/argus/argus.env. Argus
# stores only the key's SHA-256, so a lost key cannot be shown again: make a new
# one and revoke the old.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
. ./.env
URL="${ARGUS_URL:-http://${ARGUS_BIND:-127.0.0.1}:${ARGUS_PORT:-8787}}"
auth=(-H "Authorization: Bearer $INGEST_TOKEN")
case "${1:-}" in
  new)    [ -n "${2:-}" ] || { echo "usage: $0 new <machine-name> [--key-only]" >&2; exit 2; }
          res=$(curl -fsS -X POST "$URL/api/keys" "${auth[@]}" -H "Content-Type: application/json" -d "{\"name\":\"$2\"}")
          if [ "${3:-}" = "--key-only" ]; then printf '%s\n' "$res" | jq -r '.key'
          else printf '%s\n' "$res" | jq -r '"id \(.id)  \(.name)\nkey \(.key)\n(\(.note))"'; fi ;;
  list)   curl -fsS "$URL/api/keys" "${auth[@]}" | jq -r '.[] |
            "\(.id)\t\(.name)\t\(.prefix)…\t" +
            (if .revoked_at then "REVOKED" elif .last_used_at then "last used \((now*1000 - .last_used_at)/60000 | floor)m ago" else "never used" end)' ;;
  revoke) [ -n "${2:-}" ] || { echo "usage: $0 revoke <id>" >&2; exit 2; }
          curl -fsS -X DELETE "$URL/api/keys/$2" "${auth[@]}" | jq -c . ;;
  *)      sed -n '2,12p' "$0"; exit 2 ;;
esac
