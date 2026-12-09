# syntax=docker/dockerfile:1

# ---- build: install the workspace, build web, bundle the Node server, deploy ----
FROM node:22-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# `corepack prepare` downloads pnpm from the registry; never prompt in a build.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate

WORKDIR /repo
# Manifests only first, so dependency installation is cached until the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/mcp/package.json packages/mcp/package.json
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter web build \
 && pnpm --filter @trafficlab/server build \
 && pnpm --filter @trafficlab/server deploy --legacy --prod /out

# ---- runtime: only the server bundle, its production deps, migrations and web dist ----
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATABASE_PATH=/data/trafficlab.db \
    MIGRATIONS_DIR=/app/drizzle \
    STATIC_DIR=/app/public

WORKDIR /app
# `pnpm deploy` output: package.json, dist/server.mjs, and prod node_modules
# (better-sqlite3 native binding + argon2-wasm-edge wasm assets).
COPY --from=build /out/ ./
COPY --from=build /repo/packages/server/dist ./dist
COPY --from=build /repo/packages/core/drizzle ./drizzle
COPY --from=build /repo/packages/web/dist ./public
COPY --from=build /repo/scripts/docker-entrypoint.sh ./docker-entrypoint.sh

# SQLite lives on the only writable path; the app itself is read-only for `node`.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data \
 && chmod +x ./docker-entrypoint.sh

USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/v1/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["./docker-entrypoint.sh"]
