# Ringside production images (build context = the repository root; see docker-compose.yml).
#   social  the backend: social API + paper perps (node:sqlite database in /data), runs as the non-root `node` user
#   web     Caddy with the static paper-only app baked in (TLS, security headers, /social/* reverse proxy)
# Node 22: the backend uses node:sqlite, which is built in from 22.13 (CI uses 22 too).

# Node is pinned the same way as Caddy below (multi-arch index digest of node:22-bookworm-slim). Bump deliberately: check the new digest, then rebuild.
# ---- build: compile the backend and the web app --------------------------------------------------------------------
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
# A 1 GB droplet builds slowly but fits with the swapfile that setup.sh adds.
ENV NODE_OPTIONS=--max-old-space-size=1024
WORKDIR /repo/client
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
# The app imports the committed IDLs by relative path (../../target/idl).
COPY target/idl /repo/target/idl
# Paper-only web app (no launch, spot, real perps or transactions) on mainnet. No RPC URL is baked in: the browser never calls an RPC.
RUN npx tsc --outDir dist \
 && VITE_PAPER_ONLY=1 VITE_NETWORK=mainnet npx vite build \
 && test -f /repo/client/dist-app/index.html

# ---- production dependencies only -----------------------------------------------------------------------------------
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS prod-deps
WORKDIR /app
COPY client/package.json client/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- social: the backend ---------------------------------------------------------------------------------------------
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS social
ENV NODE_ENV=production \
    SOCIAL_HOST=0.0.0.0 \
    SOCIAL_PORT=8791 \
    SOCIAL_DB=/data/social.db
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /repo/client/package.json ./package.json
COPY --from=build /repo/client/dist ./dist
# dist also holds the memecoin backtest commands (dist/paper/cli/*.js, compiled by the same tsc step; they import nothing but node built-ins and dist itself).
# They write to /data/backtest, see deploy/README.md "Memecoin backtest".
# The SQLite database lives in the /data volume, owned by the unprivileged `node` user (uid 1000).
RUN mkdir -p /data && chown node:node /data
# The program IDL, for the optional /zk routes (default ZK_IDL_PATH ../target/idl/... from /app). Harmless when they are off.
COPY --from=build /repo/target/idl/ringside_zk_perps.json /target/idl/ringside_zk_perps.json
VOLUME /data
USER node
EXPOSE 8791
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.SOCIAL_PORT||8791)+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/social/main.js"]

# ---- zk-keeper: the devnet ZK pilot keeper + mark-bot, and the tester faucet (optional; docker compose --profile zk or watchtower, see docs/zk-devnet.md) ---------
# Same compiled client (and program IDL) as `social`. Not built unless the zk or watchtower profile is enabled. One image, three services: `zk-keeper` runs keeper-cli
# (no listener), `zk-faucet` runs faucet-cli (8792 on the compose network, never published) and `zk-watchtower` runs watchtower-cli (8793 and
# /health on 8794, compose network only), each with only its own key mounted. No database.
FROM social AS zk-keeper
# The faucet's claims log and the watchtower's ladders live on named volumes (uid 1000 must own the mount points; the root filesystem is
# read-only at runtime). The watchtower checks every uploaded refresh proof against the refresh circuit's verifying key, copied in here
# with the other two: at start it refuses keys that are not the ones the IDL's KEYS_FINGERPRINT names.
USER root
RUN mkdir -p /data/zk-faucet /data/zk-watchtower && chown node:node /data/zk-faucet /data/zk-watchtower
COPY zk/spec/vkeys/open_vkey.json /app/zk/open_vkey.json
COPY zk/spec/vkeys/refresh_vkey.json /app/zk/refresh_vkey.json
COPY zk/spec/vkeys/settle_vkey.json /app/zk/settle_vkey.json
USER node
HEALTHCHECK NONE
CMD ["node", "dist/zk/keeper-cli.js"]

# ---- web: Caddy + the built app ------------------------------------------------------------------------------------
# Pinned (tag + multi-arch index digest) so the TLS stack cannot change under us. 2.10+ negotiates the post-quantum hybrid
# X25519MLKEM768 by default (docs/security.md). Bump deliberately: update both the tag and the digest, then run scripts/check-pq-tls.sh.
FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b AS web
COPY --from=build /repo/client/dist-app /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
