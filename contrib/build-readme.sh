#!/usr/bin/env bash
# README.md is the full skill, verbatim, in one code block: nothing to keep in sync
# by hand. Run after editing skills/argus/SKILL.md.   contrib/build-readme.sh [--check]
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mktemp)
{
  printf '# Argus\n\n'
  printf 'Copy everything in the block below and send it to your AI agent (Claude Code, Codex, any agent with a shell). It installs Argus and connects your machine.\n\n'
  printf '`````markdown\n'
  cat skills/argus/SKILL.md
  printf '`````\n'
} > "$out"
if [ "${1:-}" = "--check" ]; then
  diff -q "$out" README.md >/dev/null && echo "README.md is current" || { echo "README.md is stale: run contrib/build-readme.sh" >&2; rm -f "$out"; exit 1; }
  rm -f "$out"
else
  mv "$out" README.md && echo "wrote README.md ($(wc -l < README.md) lines)"
fi
