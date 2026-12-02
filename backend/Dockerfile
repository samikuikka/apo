# Backend image for the self-hosted alpha topology.
#
# Build context MUST be the repo root so we can:
#   1. Build the agent-task runtime bundle from packages/sdk.
#   2. Copy that bundle into /app/agent-task-runtime so the backend can
#      run agent tasks without depending on dev-only tsx or live .ts
#      source imports.
#   3. Bundle the example-service demo task tree so the demo workspace
#      fixture works in the container without mounting the repo.
#
# Compose invocation:
#   docker compose build
# (the compose files set context: .. and dockerfile: backend/Dockerfile)

# ---- SDK manifest with the release version zeroed ----
# An SDK release changes only the version line of the SDK manifest, and every
# install keyed on that manifest would re-run on each release. Zeroing the
# version turns the manifest into an input the installs can cache on: a copy
# is matched by content, so an unchanged zeroed manifest means a cached
# install. The fixed timestamp keeps that content identical between builds.
# The real manifest still ships; it is copied again after the installs.
FROM node:22-slim AS sdk-manifest
COPY packages/sdk/package.json /sdk/package.json
RUN sed -i -E 's/^  "version": "[^"]*"/  "version": "0.0.0"/' /sdk/package.json \
    && touch -d @0 /sdk/package.json /sdk

# ---- Node builder: emit the agent-task runtime bundle ----
FROM node:22-slim AS agent-task-builder

WORKDIR /workspace

# pnpm >=11 may resolve its standalone @pnpm/exe binary from npm, which
# needs libatomic.so.1, absent from node slim images.
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.16.1

# Install only the SDK package + its dev deps so esbuild is available. The CLI
# and dashboard manifests are not inputs of this stage; copying them made their
# release bumps reinstall the SDK's dependency tree.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --from=sdk-manifest /sdk/package.json ./packages/sdk/package.json
# The cache mount keeps the package store across builds, so a dependency
# change copies packages from the local store instead of downloading them.
RUN --mount=type=cache,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter @apo-ai/sdk... --store-dir=/pnpm/store

# Copy SDK source, build its published entry points for task imports, then
# build the standalone runner. The demo task package resolves
# `@apo-ai/sdk/agent-task` through the package's default `dist` export; building
# only runner.mjs leaves that export dangling inside the backend image.
COPY packages/sdk/ ./packages/sdk/
RUN pnpm --filter @apo-ai/sdk build \
    && pnpm --filter @apo-ai/sdk build:agent-task-runtime

# ---- Python builder: compile C extensions, install deps ----
FROM python:3.13-slim AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc g++ libpq-dev && rm -rf /var/lib/apt/lists/*

# Install dependencies directly into the system Python so the install
# paths are stable across builder and runner stages. A venv built on the
# host (or in a prior layer) would carry absolute symlinks pointing at
# host-specific paths and break when copied into the runner stage.
# The cache mount holds pip's wheel cache across builds without growing
# the layer, which is what --no-cache-dir used to guarantee.
COPY backend/pyproject.toml backend/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/pip,sharing=locked \
    pip install uv \
    && uv export --frozen --no-dev --no-editable -o /tmp/requirements.txt \
    && pip install --prefix=/install -r /tmp/requirements.txt

# ---- Runner stage: minimal runtime image ----
# Steps are ordered by how often their input changes: base tools first, the
# SDK and demo tree next, the backend sources last. Every step after a changed
# step re-runs, so backend sources used to be copied before three npm installs
# and a recursive chown that then ran again on every backend change.
FROM python:3.13-slim AS runner

# Copy Node 22 from the agent-task-builder stage so the runner gets
# --experimental-strip-types support (Node 20.x lacks it). Without that
# flag, plain node cannot load the .ts task files that real task sources
# ship. npm comes along for the ride.
COPY --from=agent-task-builder /usr/local/bin/node /usr/local/bin/node
COPY --from=agent-task-builder /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# the runtime needs:
#   - curl, dumb-init, libpq5: process + DB client
#   - git: required so synced Git task sources can clone/fetch
#   - jq: used by the operator smoke script
#   - the demo task tree must be inside the image for the demo fixture
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl dumb-init libpq5 git jq \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1000 appuser

# Install pnpm + yarn directly via npm (avoids corepack version-pinning
# issues across Node releases). npm itself shipped with Node above; pip
# ships with Python. The cache mount spares the registry round trips.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm install -g pnpm@9.15.0 yarn
# npm 10 (node:22-slim default) hits an arborist crash ("edgesOut" of null)
# on current registry metadata for the SDK deps; npm 12 resolves fine.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm install -g npm@12 --no-audit --no-fund

# Install uv standalone so the installer policy can satisfy uv.lock
# workspaces. The Astral standalone installer keeps the image smaller
# than `pip install uv` and pins to a single version.
#
# The installer itself and the uv binary MUST succeed — if either fails,
# the build fails loudly (no `|| true`). uvx is best-effort because
# older installer versions don't ship it.
RUN curl -LsSf https://astral.sh/uv/0.7.8/install.sh | sh \
    && test -x /root/.local/bin/uv \
    && mv /root/.local/bin/uv /usr/local/bin/uv \
    && if [ -f /root/.local/bin/uvx ]; then mv /root/.local/bin/uvx /usr/local/bin/uvx; fi

# Install Poetry so the installer policy can satisfy poetry.lock
# workspaces. Pure-Python install via pip keeps the image bloat minimal.
RUN --mount=type=cache,target=/root/.cache/pip,sharing=locked \
    pip install poetry==1.8.5

WORKDIR /app

# Copy the installed Python packages from the builder into the system
# site-packages. Both stages use python:3.13-slim, so the install prefix
# is compatible.
COPY --from=builder /install /usr/local

# Create every named-volume mountpoint BEFORE anything is copied into the
# image. Docker seeds a named volume's ownership from the image only when the
# mountpoint dir exists at build time; a missing mountpoint is created
# root-owned at runtime and the non-root backend (USER appuser) can never
# write into it.
# The other directories are the parents of the appuser-owned trees copied
# below. The copies set ownership themselves (--chown), so the parents are
# created here with the same owner and no recursive chown pass is needed.
RUN mkdir -p /app/data \
        /app/apps/example-service/e2e \
        /app/apps/example-service/app/lib \
        /var/lib/apo/task-sources \
    && chown appuser:appuser /app/data \
        /app/apps /app/apps/example-service \
        /app/apps/example-service/e2e \
        /app/apps/example-service/app /app/apps/example-service/app/lib \
        /var/lib/apo /var/lib/apo/task-sources

# Make the demo task tree self-contained so its tasks can run without the
# monorepo's node_modules. Demo files import:
#   - @apo-ai/sdk/agent-task  (install the locally built SDK package)
#   - zod, ai, @ai-sdk/openai (real npm deps the demo adapters use)
# Installing these here (rather than relying on the task-dependency installer)
# bakes them into the image so first-run latency is zero and there's no
# committed lockfile to keep in sync with the monorepo. Installing the local
# SDK package also installs its runtime dependencies beside the task tree.
#
# Only the SDK manifest is an install input. Copying the whole package first
# meant every SDK source change re-ran all the installs below; the built dist
# is layered on afterwards instead.
#
# Versions are pinned exactly (not ^ranges) because the demo tree intentionally
# has no lockfile: a fresh build re-resolves from npm, and a caret range lets
# an upstream release break the build with no warning. zod is on the 4.x line
# because @anthropic-ai/claude-agent-sdk (declared by the demo's package.json)
# has a hard peer dependency on zod ^4.0.0; installing zod 3.x makes npm abort
# with ERESOLVE. ai@^6 and @ai-sdk/openai@^3 both accept zod 3 or 4.
COPY --from=sdk-manifest /sdk/package.json /app/_sdk-source/package.json
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    cd /app/_sdk-source \
    && npm install --omit=dev --no-audit --no-fund --package-lock=false
COPY --from=agent-task-builder /workspace/packages/sdk/dist /app/_sdk-source/dist

# agent-task runtime bundle built in the first stage.
COPY --chown=appuser:appuser --from=agent-task-builder \
    /workspace/packages/sdk/dist/agent-task-runtime /app/agent-task-runtime

# bundle the example-service demo task tree so the
# demo workspace works in the container without mounting the repo.
COPY --chown=appuser:appuser apps/example-service/e2e/agent-task-demo \
    /app/apps/example-service/e2e/agent-task-demo
# The demo adapters deliberately exercise the real example agent instead of
# duplicating its model/tool loop inside the fixture.
COPY --chown=appuser:appuser apps/example-service/app/lib/agent \
    /app/apps/example-service/app/lib/agent

# npm runs as root because it also writes into /app/_sdk-source. The
# node_modules it leaves inside the appuser-owned demo tree are handed over
# in the same step, link included.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    cd /app/apps/example-service/e2e/agent-task-demo \
    && npm install --no-save --no-audit --no-fund \
        zod@4.4.3 ai@6.0.230 @ai-sdk/openai@3.0.86 /app/_sdk-source \
    && ln -s /app/apps/example-service/e2e/agent-task-demo/node_modules \
        /app/apps/example-service/node_modules \
    && chown -h appuser:appuser /app/apps/example-service/node_modules \
    && chown -R appuser:appuser /app/apps/example-service/e2e/agent-task-demo/node_modules
# The real SDK manifest replaces the zeroed copy the installs were keyed on.
COPY packages/sdk/package.json /app/_sdk-source/package.json

# The backend sources are the most frequently changed input, so they come
# last: a backend-only change re-runs this copy and nothing above it.
COPY backend/ ./

# Pin the runtime location so the backend status probe and the task runner
# agree on the path.
ENV AGENT_TASK_RUNTIME_DIR=/app/agent-task-runtime
# Point the demo workspace at the bundled task tree. The discovery root is the
# directory that directly contains the per-agent task folders; pointing it one
# level higher leaks the ``tasks/`` segment into every task id and breaks
# dashboard routing.
ENV DEMO_TASK_ROOT=/app/apps/example-service/e2e/agent-task-demo/tasks

USER appuser

EXPOSE 8000

ENTRYPOINT ["dumb-init", "--"]
CMD ["uvicorn", "apo.api:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips=*"]
