---
name: argus-connect
description: Connect THIS machine's Claude Code to an Argus usage dashboard, so its sessions, context use and 5-hour / 7-day limits show up there in real time. Use when the user pastes this skill, or says "connect this machine to Argus", "send my Claude usage to Argus", "hook my statusline to Argus".
---

# Connect this machine to Argus

You are setting up one machine so that Claude Code reports to an Argus server.
Do every step yourself and check each one. Ask the user only for what is marked ASK.

- Argus address: `{{ARGUS_URL}}`
- Machine key: `{{ARGUS_KEY}}`

If either line above still shows a placeholder in double curly braces, ASK the user
for it (the address looks like `https://argus.example.ts.net`; the key starts with
`ak_` and comes from the Setup tab of their Argus, step "Machine keys").

Never print the key again after this point, and never put it in a file other than
the one named below.

## 1. Check the tools

```bash
command -v jq curl && echo ok
curl -fsS -o /dev/null -w "%{http_code}\n" {{ARGUS_URL}}/api/stats
```

`jq` or `curl` missing: tell the user the install command for their system
(`brew install jq`, `sudo apt install jq curl`) and stop until it is there.
The second command must print `200`. Anything else: the address is wrong or the
machine cannot reach it (VPN / tailnet not connected). Say which and stop.

## 2. Write the config (key stays in one file, mode 600)

```bash
mkdir -p ~/.config/argus
printf 'ARGUS_URL=%s\nINGEST_TOKEN=%s\n' '{{ARGUS_URL}}' '{{ARGUS_KEY}}' > ~/.config/argus/argus.env
chmod 600 ~/.config/argus/argus.env
```

## 3. Install the statusline publisher

```bash
curl -fsSL {{ARGUS_URL}}/contrib/statusline-publish.sh -o ~/.claude/statusline-publish.sh
chmod +x ~/.claude/statusline-publish.sh
bash -n ~/.claude/statusline-publish.sh && echo "script ok"
```

Read the script before you rely on it (it is about 50 lines): it reads the JSON
Claude Code gives a statusline, adds the machine and project name, and POSTs it to
`{{ARGUS_URL}}/api/ingest` in the background with a 3 second timeout.

## 4. Keep the user's current statusline

```bash
[ -f ~/.claude/settings.json ] && jq '.statusLine // "none"' ~/.claude/settings.json || echo '"none" (no settings.json yet)'
```

- Prints `"none"` or the file does not exist: nothing to keep.
- Prints a command other than `statusline-publish.sh`: keep it. Append this line to
  `~/.config/argus/argus.env`, with that command in place of `<command>`:
  `ARGUS_NEXT_STATUSLINE=<command>`
  The publisher sends to Argus and then runs that command, so the user sees the
  same status line as before.

## 5. Point Claude Code at the publisher

Back up, then set one key. Do not touch any other key in the file.

```bash
[ -f ~/.claude/settings.json ] && cp ~/.claude/settings.json ~/.claude/settings.json.bak-argus
tmp=$(mktemp)
jq '.statusLine = {"type":"command","command":"~/.claude/statusline-publish.sh"}' \
  ~/.claude/settings.json 2>/dev/null > "$tmp" || echo '{"statusLine":{"type":"command","command":"~/.claude/statusline-publish.sh"}}' > "$tmp"
cat "$tmp" > ~/.claude/settings.json && rm -f "$tmp"   # cat keeps the file's own mode (mv would leave 600)
jq '.statusLine' ~/.claude/settings.json
```

Show the user the before and after of that one key.

## 6. Prove it works

Send one test render and read it back:

```bash
echo '{"session_id":"argus-connect-test","model":{"id":"connect-test","display_name":"connect test"},"context_window":{"used_percentage":1}}' \
  | ~/.claude/statusline-publish.sh
sleep 2
curl -fsS {{ARGUS_URL}}/api/live | jq '[.[] | select(.session_id=="argus-connect-test")] | length'
```

The last line must print `1` or more. If it prints `0`:

| What you see | Cause | Fix |
|---|---|---|
| `curl` to `/api/ingest` returns 401 (run the publisher's curl by hand) | the key is wrong or was revoked | ASK for a new key from the Setup tab |
| `/api/stats` no longer returns 200 | network or VPN dropped | reconnect, rerun step 6 |
| the script printed nothing | `jq` is missing | step 1 |

## 7. Tell the user

- that the next prompt in any Claude Code session on this machine will show up in
  the Live tab of `{{ARGUS_URL}}`;
- which account label it uses: the value of `CLAUDE_TOKEN_NAME` (or `ARGUS_ACCOUNT`)
  in the shell that starts Claude Code, else `default`. Offer to set one if they
  run more than one account;
- how to undo: `mv ~/.claude/settings.json.bak-argus ~/.claude/settings.json` and
  `rm -r ~/.config/argus ~/.claude/statusline-publish.sh`.

## Optional: cost numbers

Argus does not compute dollars itself. If the user wants the Cost tab filled:

```bash
curl -fsSL {{ARGUS_URL}}/contrib/ccusage-inject.sh -o ~/.config/argus/ccusage-inject.sh
chmod +x ~/.config/argus/ccusage-inject.sh
DAYS=35 ~/.config/argus/ccusage-inject.sh
```

It runs `ccusage` locally, posts the daily totals and verifies every day reads back
equal. Report its last line as it is. Offer a cron entry; do not install one unasked.
