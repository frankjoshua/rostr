# rostr test harness: a throwaway computer with its own herdr server, rostr server and rostr-node
# (test/harness/run). Build context: the repo root. herdr is not in the image: `run` bind-mounts the
# host's static binary, so scenarios run the herdr version this computer runs.
FROM node:22-slim AS deps
# better-sqlite3 downloads a prebuilt binary; these build it when none matches.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /rostr
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-slim
# git: the register scenario opens herdr linked worktrees (`herdr worktree create`).
RUN apt-get update && apt-get install -y --no-install-recommends jq curl procps git \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /rostr
COPY --from=deps /rostr/node_modules ./node_modules
COPY package.json ./
COPY openapi.yaml ./
COPY shared ./shared
COPY server ./server
COPY web ./web
COPY node ./node
COPY herdr-plugin ./herdr-plugin
COPY bin ./bin
COPY test ./test
# The host checkout's modes depend on its umask; the harness user must read and run everything.
RUN chmod -R a+rX /rostr
# Fake agents (omp, claude), the `cl` wrapper and the fake bridge come first on PATH.
ENV PATH=/rostr/test/harness/bin:/rostr/bin:$PATH SHELL=/bin/bash
USER node
WORKDIR /home/node
