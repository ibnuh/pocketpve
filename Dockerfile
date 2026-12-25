# syntax=docker/dockerfile:1

# PocketPVE container image.
#   docker build -t ghcr.io/ibnuh/pocketpve .
# The server is TypeScript that Node runs directly (type stripping), so there is no
# server build step: the runtime stage only needs the sources, the production
# dependencies and the Vite-built frontend in dist/.

# Node major line: package.json "engines" asks for >=24. Keep in sync with CI.
ARG NODE_VERSION=24

# The stages that install and build run on the builder's own architecture: dist/ and the
# production dependencies are plain JavaScript, the same for every platform, and pnpm and Vite
# are many times slower under emulation. Only the runtime stage is built per platform.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS pnpm
# pnpm_config_store_dir points pnpm's store at the cache mount the installs below use.
ENV CI=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    pnpm_config_store_dir=/pnpm/store \
    PATH=/pnpm:$PATH
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yam[l] .npmr[c] ./
# Installs the pnpm that package.json "packageManager" names.
RUN corepack enable && corepack install

# --- frontend build (all dependencies) ---------------------------------------
FROM pnpm AS build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# --- production dependencies only --------------------------------------------
FROM pnpm AS deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod \
 # All platforms share this stage, so a compiled dependency would be the wrong one on some.
 && native="$(find node_modules -name '*.node')" \
 && if [ -n "$native" ]; then echo "Compiled dependency, build this stage per platform: $native" >&2; exit 1; fi

# --- runtime -----------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime

# openssh-client + python3: optional SSH features (host temperatures, root node shell).
# tini: PID 1 that forwards signals and reaps the ssh/python children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-client python3 tini \
 && rm -rf /var/lib/apt/lists/* \
 # The package managers are not needed at runtime.
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 # ssh looks for its key and known_hosts in /data/ssh, so they survive a read-only
 # root filesystem and need no home directory. Unknown hosts are refused.
 && printf '%s\n' \
      'Host *' \
      '    IdentityFile /data/ssh/id_ed25519' \
      '    IdentitiesOnly yes' \
      '    UserKnownHostsFile /data/ssh/known_hosts' \
      '    StrictHostKeyChecking yes' \
      > /etc/ssh/ssh_config.d/pocketpve.conf \
 && mkdir -p /data && chown node:node /data

WORKDIR /app
COPY --from=deps  /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY server ./server

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8600 \
    DATA_DIR=/data

# /data is DATA_DIR: alerts.json (alerts, push subscriptions, VAPID keys), channels.json
# (notification channels), auth.json (passkeys, TOTP), agents.json (agent API tokens),
# temps.json and temps.log (temperature history) and activity.jsonl (the activity log), written by the
# server, so the volume must be writable by uid 1000. Optional files: hosts.json (HOSTS_FILE), the PVE CA
# certificate (PVE_CA_FILE=/data/pve-root-ca.pem) and ssh/id_ed25519 + ssh/known_hosts
# for the SSH features. Mounted read-only, alerts, passkeys, TOTP and the activity log are off.
VOLUME /data
EXPOSE 8600
USER node

# /api/health is exempt from APP_ALLOWED_HOSTS, so any Host header works; the probe still
# presents the first allowed name, which is harmless and matches what a proxy would send.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const h=(process.env.APP_ALLOWED_HOSTS||'').split(',')[0].trim();require('http').get({host:'127.0.0.1',port:process.env.PORT||8600,path:'/api/health',headers:h?{host:h}:{}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="PocketPVE" \
      org.opencontainers.image.description="Phone-first web app for managing a Proxmox VE host" \
      org.opencontainers.image.source="https://github.com/ibnuh/pocketpve" \
      org.opencontainers.image.url="https://github.com/ibnuh/pocketpve" \
      org.opencontainers.image.documentation="https://github.com/ibnuh/pocketpve/blob/main/docs/install.md" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/src/index.ts"]
