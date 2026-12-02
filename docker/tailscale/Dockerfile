FROM tailscale/tailscale:stable
COPY serve.json /config/serve.json
COPY entrypoint.sh /argus-entrypoint.sh
ENTRYPOINT ["/bin/sh", "/argus-entrypoint.sh"]
