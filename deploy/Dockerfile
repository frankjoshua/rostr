# rostr server image. Build context: the repo root (see deploy/docker-compose.yml).
FROM node:22-slim AS deps
# better-sqlite3 downloads a prebuilt binary; these build it when none matches.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY openapi.yaml ./
COPY shared ./shared
COPY server ./server
COPY web ./web
# The checkout's modes follow its umask (0600 files under umask 077); the node user must read them.
RUN chmod -R a+rX /app && mkdir /data /backup && chown node:node /data /backup
USER node
# In a container the published ports decide who reaches a listener, so both bind every interface; outside one the
# Tailscale listener defaults to loopback.
ENV NODE_ENV=production ROSTR_DB=/data/rostr.db PORT=8787 HOST=0.0.0.0 ROSTR_TAILSCALE_HOST=0.0.0.0
EXPOSE 8787
CMD ["node", "server/index.js"]
