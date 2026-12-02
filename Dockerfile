# Argus — one image for the server and the two collectors.
FROM oven/bun:1 AS web
WORKDIR /app/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web/ ./
RUN bun run build

FROM oven/bun:1 AS app
WORKDIR /app
COPY server/package.json server/bun.lock server/
RUN cd server && bun install --frozen-lockfile --production
COPY server/ server/
COPY scripts/ scripts/
COPY contrib/ contrib/
COPY skills/ skills/
COPY --from=web /app/web/dist web/dist
ENV HOST=0.0.0.0 PORT=8787 SQLITE_PATH=/data/argus.sqlite WEB_DIST=/app/web/dist CONTRIB_DIR=/app/contrib SKILLS_DIR=/app/skills
VOLUME /data
EXPOSE 8787
WORKDIR /app/server
CMD ["bun", "run", "src/index.ts"]

# Scheduler: the same app plus Dagu, which runs dags/*.yaml.
FROM app AS scheduler
COPY --from=ghcr.io/dagucloud/dagu:2.28.1 /usr/local/bin/dagu /usr/local/bin/dagu
COPY dags/ /app/dags/
WORKDIR /app
EXPOSE 8080
CMD ["dagu", "start-all"]

# default target: the dashboard server
FROM app
