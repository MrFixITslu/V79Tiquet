ARG NODE_BASE=node@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
# ─────────────────────────────────────────────────────────────────────────────
# Stage 1 — Build the React/Vite frontend
# ─────────────────────────────────────────────────────────────────────────────
FROM ${NODE_BASE} AS builder

WORKDIR /app

# better-sqlite3 needs to compile a native addon on Alpine (musl) if no
# prebuilt binary matches this platform.
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# ─────────────────────────────────────────────────────────────────────────────
# Stage 2 — Production runtime. server/index.js serves the API + WebSocket AND
# the built frontend (express.static on ./dist when NODE_ENV=production) from
# a single container, sitting behind Nginx Proxy Manager on the shared
# proxy_network — same convention as the rest of the V79 app portfolio.
#
# NOTE: this replaces the previous static-nginx-only Dockerfile. That was no
# longer viable once real login, 2FA, and data storage were added — plain
# nginx can't run an API. Container name is kept unchanged from the original
# V79Tiquet setup. NOTE: the app listens on port 3050 (set via PORT in
# docker-compose.yml / .env, see server/index.js) — in Nginx Proxy Manager,
# the Proxy Host's "Forward Port" for this app MUST be 3050, not 8080.
# Pointing NPM at 8080 (nothing listens there) causes a 502 Bad Gateway.
# ─────────────────────────────────────────────────────────────────────────────
FROM ${NODE_BASE} AS production
ARG V79_SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.revision=$V79_SOURCE_COMMIT

RUN addgroup -S -g 101 appgroup && adduser -S -u 100 -G appgroup appuser

WORKDIR /app

COPY package.json package-lock.json ./

RUN apk upgrade --no-cache && apk add --no-cache python3 make g++ && \
    npm ci --omit=dev --no-audit --no-fund && \
    apk del python3 make g++ && \
    rm -rf /root/.npm /root/.node-gyp /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v1.22.22 && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg && \
    test ! -d node_modules/vite && test ! -d node_modules/esbuild

COPY server/ ./server/
COPY scripts/ ./scripts/
COPY --from=builder /app/dist ./dist

# Public assets must be readable by the non-root runtime user.
RUN find /app/dist -type d -exec chmod 755 {} + && \
    find /app/dist -type f -exec chmod 644 {} +

# Runtime volumes (mounted by docker-compose): /app/data holds the SQLite
# file, /app/uploads holds uploaded job/client files.
RUN mkdir -p data uploads logs && chown appuser:appgroup data uploads logs

ENV NODE_ENV=production
USER appuser

EXPOSE 3050

HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT:-3050}/health" || exit 1

CMD ["node", "server/index.js"]
