# syntax=docker/dockerfile:1
FROM node:24.20.0-bookworm-slim@sha256:6642ef280aebc09c4541bee0b15c9f89f0f3f3c247ddee79ae1d37eddfdcbbaa AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json
RUN npm ci --no-audit --no-fund
COPY server/ ./server/
COPY web/ ./web/
RUN test "$(find server/migrations -maxdepth 1 -name '003_*.sql' -type f | wc -l)" -eq 1 \
    && test -f server/migrations/004_permissions.sql && test -f server/migrations/102_chat_device.sql && npm run build

FROM node:24.20.0-bookworm-slim@sha256:6642ef280aebc09c4541bee0b15c9f89f0f3f3c247ddee79ae1d37eddfdcbbaa AS runtime
ARG SELF_STORAGE_SOURCE_SHA
LABEL io.r2drive.self-storage=managed io.r2drive.self-storage.source-sha=${SELF_STORAGE_SOURCE_SHA} io.r2drive.self-storage.lifecycle=logical-retention-v1 io.r2drive.self-storage.permissions=acl-v1 io.r2drive.self-storage.device-chat=v2
ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=192
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build --chown=node:node /app/server/dist ./server/dist
COPY --from=build --chown=node:node /app/server/migrations ./server/migrations
COPY --from=build --chown=node:node /app/web/dist ./web/dist
COPY --chown=node:node deploy/start.mjs ./deploy/start.mjs
COPY --chown=node:node deploy/healthcheck.cjs ./deploy/healthcheck.cjs
USER node
EXPOSE 3000
CMD ["node", "deploy/start.mjs"]
