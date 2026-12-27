# syntax=docker/dockerfile:1

FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build:server

FROM node:24-slim AS runtime-base
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    OPENRELAY_DATABASE=/data/openrelay.sqlite

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/status').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Managed production mode by default: supply SETUP_SECRET and OPENRELAY_PUBLIC_URL via environment.
# For zero-config local self-hosting, see docker-compose.yml (uses --local with /data/.dev.vars).
CMD ["node", "server/start.mjs"]

# Tags use the archive from release verification. BuildKit skips the source builder.
FROM runtime-base AS verified
ADD --chown=node:node openrelay-server.tar.gz ./

# The default target builds a fresh checkout for local Compose users.
FROM runtime-base AS runtime
COPY --from=builder --chown=node:node /app/server ./server
COPY --from=builder --chown=node:node /app/dist/server/worker.mjs ./dist/server/worker.mjs
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/migrations ./migrations
COPY --from=builder --chown=node:node /app/scripts/setup-local.mjs ./scripts/setup-local.mjs
COPY --from=builder --chown=node:node /app/scripts/owner-init.mjs ./scripts/owner-init.mjs
COPY --from=builder --chown=node:node /app/LICENSE /app/NOTICE /app/THIRD_PARTY_NOTICES.txt /app/START-HERE.md ./
