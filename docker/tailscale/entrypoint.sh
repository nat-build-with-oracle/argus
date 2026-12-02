#!/bin/sh
# Start the normal Tailscale container boot, and every 3 s write its status to a
# shared volume so the Argus Setup page can show the login link and the URL.
/usr/local/bin/containerboot &
boot=$!
while kill -0 "$boot" 2>/dev/null; do
  if tailscale --socket=/tmp/tailscaled.sock status --json --peers=false > /status/ts.json.tmp 2>/dev/null; then
    mv /status/ts.json.tmp /status/ts.json
  fi
  sleep 3
done
wait "$boot"
