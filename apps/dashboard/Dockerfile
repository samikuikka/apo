# ---- SDK manifest with the release version zeroed ----
# An SDK release changes only the version line of the SDK manifest, and the
# dashboard's dependency install is keyed on that manifest. Zeroing the
# version turns it into an input the install can cache on: a copy is matched
# by content, so an unchanged zeroed manifest means a cached install. The
# fixed timestamp keeps that content identical between builds. The real
# manifest still ships, copied with the sources further down.
FROM node:22-slim AS sdk-manifest
COPY packages/sdk/package.json /sdk/package.json
RUN sed -i -E 's/^  "version": "[^"]*"/  "version": "0.0.0"/' /sdk/package.json \
    && touch -d @0 /sdk/package.json /sdk

FROM node:22-slim AS builder

WORKDIR /app

# Tools come before any manifest: a dependency bump must not reinstall apt
# and pnpm packages, only the project's own dependencies.
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*
# pnpm >=11 may resolve its standalone @pnpm/exe binary from npm, which
# needs libatomic.so.1, absent from node slim images.
RUN npm install -g pnpm@12.16.1

# @apo-ai/cli is not a dashboard dependency, so its manifest stays out of the
# image: a CLI release bump would otherwise invalidate the install layer below.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/dashboard/package.json ./apps/dashboard/package.json
COPY --from=sdk-manifest /sdk/package.json ./packages/sdk/package.json
# --filter dashboard... installs only what the dashboard and the SDK need;
# the unfiltered install also pulled in every example service's dependencies.
# The cache mount keeps the package store across builds, so a dependency
# change copies packages from the local store instead of downloading them.
RUN --mount=type=cache,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter dashboard... --store-dir=/pnpm/store

COPY apps/dashboard/ ./apps/dashboard/
COPY packages/sdk/ ./packages/sdk/

WORKDIR /app/apps/dashboard
ARG BACKEND_URL=http://backend:8000
ENV BACKEND_URL=$BACKEND_URL
ENV NEXT_STANDALONE_OUTPUT=true
RUN pnpm build

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node /app/apps/dashboard/.next/standalone ./
COPY --from=builder --chown=node:node /app/apps/dashboard/.next/static ./apps/dashboard/.next/static
# Public static assets (logos, brand SVGs, favicon, etc.) — Next.js does
# not bundle these into .next/standalone, so they must be copied separately
# or routes that read from /public (e.g. /brand/signal-sphere.svg) will 404.
COPY --from=builder --chown=node:node /app/apps/dashboard/public ./apps/dashboard/public

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
# The Next.js server is the internet-reachable process; it must not run as
# root (the backend container already runs as its own non-root appuser).
USER node
CMD ["node", "apps/dashboard/server.js"]
