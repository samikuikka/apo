---
title: Configuration
description: "Every environment variable across backend, CLI, SDK, and the task runner."
---

apo is configured through environment variables, no config files. This page is the complete reference. For operator guidance (databases, scheduler ownership, email, troubleshooting), see [Self-Hosting: Configuration](/self-hosting/configuration/).

## Backend

The backend reads these on start. Set them in `backend/.env` (or your container env).

### Required for non-dev

| Variable | Purpose |
|---|---|
| `AUTH_SECRET` | Session signing secret. **Required for any non-dev deploy.** Empty in dev → open-dev mode (auth bypassed). Generate with `openssl rand -hex 32`. Must be ≥32 chars, not a placeholder. |
| `DATABASE_URL` | Database DSN. When unset, apo uses its persistent SQLite file; this is the supported default for trials and small single-node alpha teams. The optional Compose Postgres profile sets a `postgresql://...` DSN for longer-lived shared installations or heavier concurrent writes, best-effort, as the test suite runs against SQLite. |

### LLM (agent-task runs)

Where apo picks a model at all, it picks a deliberately cheap one (`deepseek/deepseek-v4.1-flash`) —
stronger models are opt-in only. Under Source-Owned Execution, Tasks run on
the user's machine via `apo task run` or `apo connect`, so provider
credentials are read from the local environment:

| Variable | Default | Purpose |
|---|---|---|
| `OPENROUTER_API_KEY` | - | OpenRouter API key. Required for LLM-judge checks and adapter LLM calls. |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter-compatible base URL. |
| `OPENROUTER_MODEL` | - | Judge model fallback for local runs (`apo task run`, `apo connect`): read when `AGENT_TASK_OPENROUTER_MODEL` is unset, with `OPENAI_MODEL` as the next alternative. When no model name is set at all, `t.judge` records a setup error instead of guessing. |
| `AGENT_TASK_OPENROUTER_MODEL` | - | The documented judge model name: local CLI runs and the packaged task runtime (backend-spawned runs) read it alike, so one `.env` serves both. Wins over `OPENROUTER_MODEL` when both are set; the packaged runtime's final fallback is `deepseek/deepseek-v4.1-flash`. |
| `AGENT_TASK_JUDGE_MODEL` | - | Judge model override: wins over every other model name on local and backend-spawned runs alike. With no provider env set, the judge client resolves wire, endpoint, and key from the model id. |
| `OPENAI_API_KEY` | - | OpenAI API key. Alternative to OpenRouter for local/dev judge calls. |
| `OPENAI_BASE_URL` | - | OpenAI-compatible base URL. |
| `OPENAI_MODEL` | - | OpenAI model for local/dev judge calls. Read when `OPENROUTER_MODEL` is unset. |
| `ANTHROPIC_MODEL` | - | Anthropic model for judge calls, direct against `api.anthropic.com` (Messages API). Read only when neither `OPENROUTER_MODEL` nor `OPENAI_MODEL` is set: lowest precedence, so adding it never changes an existing setup. `AGENT_TASK_ANTHROPIC_MODEL` is its alias at the same lowest precedence, honored by local and backend-spawned runs alike. |
| `ANTHROPIC_API_KEY` | - | Anthropic API key (`x-api-key` auth). For the judge, read only on the Anthropic wire. |
| `ANTHROPIC_AUTH_TOKEN` | - | Anthropic bearer token (OAuth/plan-credit style, sent as `Authorization: Bearer`). Alternative to `ANTHROPIC_API_KEY`. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Anthropic base URL override (an Anthropic-protocol gateway). Read only on the Anthropic wire. |

### Embeddings (`t.semantic`)

Embedding-similarity checks call any OpenAI-compatible `/embeddings` endpoint. Deliberately unlike the judge chain: `OPENROUTER_MODEL` names a chat model and is never consulted — an existing API key is reused with an embedding-appropriate default model instead. Anthropic and Groq offer no embeddings API, so they are not in the fallback chain.

| Variable | Default | Purpose |
|---|---|---|
| `APO_EMBEDDING_MODEL` | - | Embedding model id for `t.semantic`, in the provider's namespace (`openai/text-embedding-3-small` on OpenRouter, `text-embedding-3-small` on OpenAI direct, local model names on Ollama/vLLM). Wins over the key-reuse defaults below. |
| `APO_EMBEDDING_API_KEY` | - | API key for the embeddings endpoint. |
| `APO_EMBEDDING_BASE_URL` | - | Base URL for a local/self-hosted embeddings server (Ollama `http://localhost:11434/v1`, vLLM, LM Studio). |
| `APO_EMBEDDING_DIMENSIONS` | - | Best-effort dimension truncation (models that support it; a fixed-dimensionality model's rejection is retried once without it). |
| *(key reuse)* | `openai/text-embedding-3-small` via OpenRouter | With `APO_EMBEDDING_MODEL` unset: an existing `OPENROUTER_API_KEY` grades via OpenRouter's embeddings endpoint, else `OPENAI_API_KEY` grades direct (model `text-embedding-3-small` on `api.openai.com/v1`). Unconfigured, a `t.semantic` call records a setup error with this guidance, never a vacuous pass. |

Config can also be set in code — `runTask({ embedding })`, a task-level `embedding` layer, or per call — including a custom `embed` function for providers that don't speak the OpenAI embeddings wire (Cohere, Voyage). See [Assertions API → `t.semantic`](/reference/assertions/#t-semanticvalue-reference-opts-async).

### Scheduler

| Variable | Default | Purpose |
|---|---|---|
| `SCHEDULER_ENABLED` | `true` | Set `false` to disable schedule dispatch. Schedules stay visible but don't fire. **Never run two backends with this `true` against the same database**: the scheduler is in-process and single-owner. |
| `AGENT_TASK_MAX_CONCURRENT_BATCHES` | `1` | How many scheduled batches may be in flight at once. Clamped to 1–8; an invalid value falls back to the default rather than failing startup. Surfaced (read-only) in the runtime-config API. |

### Automations

| Variable | Default | Purpose |
|---|---|---|
| `AUTOMATION_WINDOW_EVALUATION_INTERVAL_SECONDS` | `300` | How often the backend re-evaluates [window automations](/concepts/automations/). Each pass computes every enabled window automation's metric over its window; a threshold crossing fires on the rising edge, so shortening the interval speeds detection but never sends more than one alert per breach. |

### Task source

| Variable | Default | Purpose |
|---|---|---|
| `TASK_SOURCE_CACHE_DIR` | `<repo>/.cache/task-sources` | Writable dir for cloned Git task sources. Mount a persistent volume in container deploys. |
| `TASK_SOURCE_GIT_TIMEOUT_SECONDS` | `60` | Per-clone/fetch timeout. |

### Deployment profile and public origin

| Variable | Default | Purpose |
|---|---|---|
| `APO_DEPLOYMENT_PROFILE` | (unset → `development`) | One of `development`, `local`, `server`. Release profiles (`local`, `server`) enable production auth behavior; unset/`development` is the only profile where dev conveniences (see `DEV_SIGNIN_ENABLED`) default on. |
| `APO_PUBLIC_URL` | - | The origin people and agents use to reach this installation (e.g. `https://apo.example.com`). Must be a single origin without a path. The dashboard's first-run onboarding builds its copy-paste `apo login` command from it. |
| `DEV_SIGNIN_ENABLED` | on only when profile is unset/`development` | One-click "Sign in as dev" button that provisions a seeded demo workspace (`dev@apo.local` + the `agent-demo` project). Release profiles must set `true` explicitly to enable it; any other value disables it. |
| `APO_DEV_PROJECT_ID` | `agent-demo` | Id of the seeded dev workspace project. |
| `APO_DEV_SEED_MODEL` | `deepseek/deepseek-v4.1-flash` | Model label used for the seeded demo runs. |

### URLs

| Variable | Default | Purpose |
|---|---|---|
| `BACKEND_URL` | `http://127.0.0.1:8000` | Backend URL for CORS, redirects, and runtime config; the frontend also uses it for direct server-rendered requests. In Compose this is the internal service URL (`http://backend:8000`), not the public dashboard origin. |
| `FRONTEND_URL` | `http://localhost:3000` | Frontend URL (CORS, redirects). |

### Email (optional)

Off by default. The platform works fully without email. To enable delivery:

| Variable | Purpose |
|---|---|
| `EMAIL_TRANSPORT_URL` | `smtp://USER:PASS@smtp.provider.com:587` (any SMTP) or `ses://us-east-1` (AWS SES). |
| `EMAIL_FROM_ADDRESS` | From address. |
| `EMAIL_FROM_NAME` | From name (optional, defaults to "apo"). |
| `EMAIL_SMTP_TLS` | Override TLS auto-detection: unset = auto (465 implicit TLS, 587 STARTTLS, other ports plain), `true` = force on, `false` = disable. |
| `EMAIL_SMTP_TIMEOUT` | SMTP timeout in seconds (default 30). |

## CLI

The `apo` CLI reads these. Precedence: flag > env > stored credentials (`~/.apo/credentials`).

| Variable | Purpose |
|---|---|
| `APO_TASK_ROOT` | Directory to scan for tasks (default `./e2e`). |
| `APO_BACKEND_URL` | Backend URL (default `http://localhost:8000`). |
| `APO_PROJECT_ID` | Active project id. |
| `APO_ACTOR` | Label written on the runs you start (the trigger's `actor`). Who actually requested them is recorded server-side from your credential and shown as `Requested by` in `apo runs show` / `apo batch show`. |
| `APO_API_KEY` | API key for backend auth. |
| `APO_COLLECTOR` | `1`/`true` or `0` forces the [local collector sidecar](/cli/task-run/#trace-durability-on-remote-backends) on or off for `apo task run` / `apo connect`. Unset, the sidecar runs only when the backend is remote — a loopback backend is the same reliability class as local disk, so the sidecar would only add a process. |
| `APO_COLLECTOR_BIN`, `APO_COLLECTOR_DATA_DIR`, `APO_COLLECTOR_PORT`, `APO_COLLECTOR_HEALTH_PORT`, `APO_COLLECTOR_METRICS_PORT`, `APO_COLLECTOR_MAX_QUEUE_BYTES` | Override seams for the sidecar: where the `otelcol` binary lives (default: downloaded and pinned by the CLI), where its root directory sits, and its ports and queue cap (default 512 MiB). For debugging and constrained machines, not day-to-day configuration. |

## SDK (`@apo-ai/sdk`)

The tracing SDK (`@apo-ai/sdk/otel`) reads these environment variables:

| Variable | Purpose |
|---|---|
| `APO_OTLP_ENDPOINT` | OTLP traces endpoint (default `http://localhost:8000/api/public/otel/v1/traces`). |
| `APO_PROJECT` | Project id, sent as a diagnostic resource attribute only (tenancy is auth-derived). |
| `APO_PUBLIC_KEY` | Public identifier (`pk-apo-…`) for HTTP Basic auth. Server-side only, pair with `APO_SECRET_KEY`. |
| `APO_SECRET_KEY` | Secret key (`sk-apo-…`) for HTTP Basic auth. Server-side only. |
| `APO_AUTH_TOKEN` | Bearer token, read by `buildApoAuthHeaders`: short-lived task-run/attempt tokens and secret-bearing legacy keys. Ignored when a Basic pair is provided. |

`NEXT_PUBLIC_APO_PUBLIC_KEY` is intentionally **not** read. The
public identifier does not authorize ingestion by itself, and publishing
it in a browser bundle creates a misleading direct-browser integration.
Telemetry submission requires both halves of an API-key pair encoded as
HTTP Basic. There is no supported browser-public ingestion credential.

### Second judge and judge behavior (optional)

Read by the SDK's check engine during `apo task run` and `apo runs rejudge`:

| Variable | Purpose |
|---|---|
| `APO_SECOND_JUDGE_MODEL` | Set to anything non-empty to arm a second judge on judged checks (different model recommended). |
| `APO_SECOND_JUDGE_BASE_URL` | OpenAI-compatible base URL for the second judge (defaults to the primary judge's base URL). |
| `APO_SECOND_JUDGE_API_KEY` | API key for the second judge (defaults to the primary judge's key). |
| `APO_SECOND_JUDGE_PROVIDER` | Forces the second judge's decisions-endpoint dialect: `openrouter`, `openai`, or `anthropic`. Unset, the base URL's host decides (`api.openai.com` → openai, `api.anthropic.com` → anthropic, any other host → openrouter). The `openai` and `anthropic` dialects are reserved — their decisions endpoints are not implemented yet — so a call that reaches one records `error` evidence on the check instead of sending a guessed request; an unknown value records `error` evidence too, never a failed check. |
| `APO_JUDGE_VERDICT_FIRST` | `true` makes `t.judge` ask for the verdict before the commentary, so a mid-response failure still leaves a usable verdict. |
| `APO_JUDGE_MODE` | `cascade` lets a confident second judge (native confidence ≥ 0.95) decide `t.judge` checks without calling the primary judge; any other value is ignored. |
| `APO_JUDGE_TEMPERATURE` | Sampling temperature for `t.judge` calls (a call-level `judge.temperature` wins; default 0). `off` sends none, for models that reject the parameter (Claude 5.5). The valid range depends on the wire: 0–1 on the Anthropic Messages wire, 0–2 on the OpenAI-compatible wire — an invalid value records a judge error on the check before any request. See [Temperature](/reference/assertions/#temperature). |
| `APO_JUDGE_CONCURRENCY` | Same-prefix `t.judge` calls dispatch up to this many at a time once the first (cache-warming) call settles; default 1. Raising it trades prompt-cache hits for wall time. See [Concurrency and the prompt cache](/reference/assertions/#concurrency-and-the-prompt-cache). |
| `APO_JUDGE_LOOP_GUARD` | `0` turns off the guard that cuts a `t.judge` call whose streamed reasoning degenerates into repetition. See [Timeouts](/reference/assertions/#timeouts). |

## Task runner

Under Source-Owned Execution these are set automatically by `apo task run`
(or `apo connect`) when running a Task on the user's machine. The Control
Plane never spawns Task subprocesses. The child receives task-scoped values
and allow-listed provider configuration, never the backend database DSN,
source OAuth token, or ArtifactStore credentials.

| Variable | Purpose |
|---|---|
| `AGENT_TASK_DIR` | The task folder being run. |
| `AGENT_TASK_PROJECT` | Project context (default `"default"`). |
| `AGENT_TASK_RUN_ID` | The run id this subprocess belongs to. |
| `AGENT_TASK_TRACE_ENDPOINT` | Where the subprocess sends trace data. |
| `AGENT_TASK_TRACE_REQUIRED` | Whether tracing is mandatory for this run. |
| `AGENT_TASK_RUN_METADATA` | JSON metadata attached to the run. |
| `AGENT_TASK_ENVIRONMENT` | The run environment label. |
| `APO_AUTH_TOKEN` | Auth token for the subprocess. |
| `AGENT_TASK_JUDGE_MODEL` | Override the judge model for this run. |
| `AGENT_TASK_ANTHROPIC_MODEL` | Anthropic judge model override, consulted after `AGENT_TASK_OPENROUTER_MODEL` when the judge runs on the Anthropic wire. |
| `OPENROUTER_MODEL` | Passed through to the subprocess for LLM calls. |
| `OPENROUTER_BASE_URL` | Passed through to the subprocess. |

## Telemetry ingest limits

Caps on incoming OTLP trace traffic, request sizes, span counts, and
rate limits. These bound how much a single run or a runaway agent can
push into the store per request/minute; they do not cap total storage
(see maintenance above for that).

| Variable | Default | Purpose |
|---|---|---|
| `APO_TELEMETRY_MAX_REQUEST_BYTES` | `10485760` | Max decoded OTLP request body (10 MiB). |
| `APO_OTLP_MAX_DECOMPRESSED_BYTES` | `10485760` | Max decompressed gzip payload (10 MiB). |
| `APO_OTLP_MAX_SPANS_PER_REQUEST` | `2048` | Max spans accepted per request. |
| `APO_TELEMETRY_REQUESTS_PER_MINUTE` | `600` | Per-identity request rate (batched clients flush ~2/s per run; keep this well above your sustained runs × rate). |
| `APO_TELEMETRY_REQUEST_BURST` | `60` | Per-identity request burst allowance. |
| `APO_TELEMETRY_GLOBAL_REQUESTS_PER_MINUTE` | `2400` | Deployment-wide request rate. |
| `APO_TELEMETRY_GLOBAL_REQUEST_BURST` | `200` | Deployment-wide request burst allowance. |
| `APO_TELEMETRY_UNITS_PER_MINUTE` | `12000` | Per-identity span rate — the real quota. |
| `APO_TELEMETRY_UNIT_BURST` | `2048` | Per-identity span burst allowance. |
| `APO_TELEMETRY_GLOBAL_UNITS_PER_MINUTE` | `30000` | Deployment-wide span rate. |
| `APO_TELEMETRY_GLOBAL_UNIT_BURST` | `4096` | Deployment-wide span burst allowance. |
| `APO_TELEMETRY_BYTES_PER_MINUTE` | `31457280` | Per-identity ingest rate (30 MiB/min). |
| `APO_TELEMETRY_BYTE_BURST` | `10485760` | Per-identity burst allowance (10 MiB). |
| `APO_TELEMETRY_GLOBAL_BYTES_PER_MINUTE` | `62914560` | Deployment-wide ingest rate (60 MiB/min). |
| `APO_TELEMETRY_GLOBAL_BYTE_BURST` | `20971520` | Deployment-wide burst allowance (20 MiB). |
| `APO_TELEMETRY_MAX_CONCURRENT_REQUESTS` | `4` | Concurrent telemetry requests in flight. |
| `APO_TELEMETRY_INVALID_AUTH_PER_MINUTE` | `30` | Requests with invalid credentials per client IP. |
| `APO_TELEMETRY_INVALID_AUTH_BURST` | `10` | Invalid-auth burst allowance. |

## Request body limits

Byte caps on non-telemetry write routes, enforced before the body is
buffered. Oversized bodies get `413`. There is no disable flag: `0` never
means unlimited — an invalid value fails startup.

| Variable | Default | Purpose |
|---|---|---|
| `APO_RESULT_MAX_BODY_BYTES` | `10485760` | Max task-run `result` submission body (10 MiB). |
| `APO_RESULT_EVIDENCE_MAX_BODY_BYTES` | `104857600` | Max body for one out-of-band result-evidence part upload (100 MiB). Parts let document-heavy runs record transcripts/deliverables/checks larger than the result envelope. |
| `APO_ARTIFACT_UPLOAD_MAX_BODY_BYTES` | `104857600` | Max artifact upload body (100 MiB). |
| `APO_WRITE_MAX_BODY_BYTES` | `10485760` | Max body for other member writes: executor-protocol `result`/`failure` (v1/v2), judgments, comments, and `/v1/runs` POSTs (create, custom-metrics, bulk-export, reproject). |

## Live stream limits

Bounds on Server-Sent Events: how many streams one caller may hold open,
and how much may sit buffered for a subscriber that reads slowly. An
over-cap stream open gets `429`; a full subscriber queue drops its oldest
events. Same contract as the write caps: no disable flag, `0` never means
unlimited.

| Variable | Default | Purpose |
|---|---|---|
| `APO_MAX_STREAMS_PER_IDENTITY` | `10` | Concurrent open event streams (run events and trace streams combined) one caller may hold. Anonymous demo traffic shares one bucket. |
| `APO_SSE_QUEUE_MAX_EVENTS` | `4096` | Max events buffered for one stream subscriber before the oldest are dropped (covers a whole max-size OTLP batch). |
| `APO_SSE_QUEUE_MAX_BYTES` | `2097152` | Max characters buffered for one subscriber (2 MiB). Binds when single events are abnormally large. |

## Export budgets

Byte caps on export renders, enforced while the document is assembled:
an export past its budget fails with `413` instead of buffering without
bound inside the memory-capped backend. Same contract as the write caps:
no disable flag, `0` never means unlimited. A run whose artifacts and
trace legitimately exceed the run-export budget exports only on
deployments that also raised the backend memory limit.

| Variable | Default | Purpose |
|---|---|---|
| `APO_RUN_EXPORT_MAX_BYTES` | `268435456` | Max rendered size of one task-run export bundle (256 MiB), including base64 artifact bytes and the trace calls. |
| `APO_BULK_EXPORT_MAX_BYTES` | `134217728` | Max rendered size of one `/v1/runs/bulk-export` response (128 MiB), JSON or CSV. |

## Auth and sessions

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_SECRET` | - | Session signing secret (see Backend above). |
| `AUTH_SESSION_MAX_AGE_DAYS` | `7` | How long a login session stays valid. |
| `AUTH_RATE_LIMIT_MAX_ATTEMPTS` | `10` | Max login attempts before lockout. |
| `AUTH_RATE_LIMIT_WINDOW_SECONDS` | `300` | Lockout window length. |
| `AUTH_EMAIL_VERIFICATION_REQUIRED` | `false` | Require email verification before login. |
| `APO_SIGNUP_MODE` | `invite_only` | `self_serve` lets a visitor request a hosted-access invitation for their own email on `/join`; the accept link is mailed and never shown anywhere else. Requires a configured email transport, otherwise startup fails. |
| `APO_SELF_SERVE_INVITE_TTL_HOURS` | `24` | How long a self-serve invitation link stays valid. |
| `APO_SELF_SERVE_REQUESTS_PER_HOUR_PER_IP` | `3` | Self-serve requests one IP may send per hour. |
| `APO_SELF_SERVE_MAX_OUTSTANDING` | `200` | Cap on unaccepted, unexpired self-serve invitations installation-wide; above it the request endpoint answers 429 until rows are accepted or expire. |
| `APO_DISPOSABLE_DOMAIN_ALLOWLIST` | - (bundled list only) | Comma-separated domains exempt from the bundled disposable-email blocklist (a shipped snapshot of throwaway-inbox domains). Every path that admits a person by email (hosted-access invitations, project invitations, admin user creation) refuses disposable domains; the first-run `/auth/setup` bootstrap is exempt. A domain matches exactly or as a dot-suffix (`sub.mailinator.com` is caught, `notmailinator.com` is not), and major consumer providers are never blocked. An invalid value fails startup instead of passing silently. |
| `APO_TRUSTED_PROXY_RANGES` | loopback + private (`127.0.0.0/8, ::1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7`) | Comma-separated CIDR ranges whose direct peers are trusted proxies. Client-IP resolution (login lockout, ingest rate limits) honors `x-forwarded-for` only when the connection's peer address falls inside these ranges — otherwise the peer address itself is used, so a spoofed header from an untrusted host changes nothing. When you front apo with your own nginx/Traefik (see [Publish on a Domain](/self-hosting/public-server/)), set this to the proxy's address or range; narrower is safer. |
| `ADMIN_API_KEY` | - | Admin-level API key for privileged routes. |

## Bootstrap, retention, and maintenance

A daily maintenance pass always runs, once a day inside a quiet-hour
window (`APO_MAINTENANCE_WINDOW_START_HOUR` to `APO_MAINTENANCE_WINDOW_END_HOUR`,
03:00 to 05:00 UTC by default): it blanks raw OTLP ingest payloads past
their replay window, fails artifact uploads abandoned past their TTL,
deletes expired credential tokens, and refreshes the database's query
planner statistics. A restart no longer pays for the pass: outside the
window it runs only when the last recorded pass is more than 24 h old
(so a missed day is caught up), and an invalid window value fails
startup instead of surfacing at 03:00.
Retention is **two-tier**: verdicts (run status, pass/fail, check counts,
costs, corrections, the regression timeline) are never deleted
automatically, while run *evidence* can expire on a window. Setting
`APO_EVIDENCE_RETENTION_DAYS` drops the evidence tier (transcripts,
traces, check reports, rejudge check evidence, deliverables, attempt
diagnostics) of old runs, bookmarked runs keep everything. Full deletion
of old runs/traces happens only under `APO_RETENTION_DAYS`, which also
purges the OTLP spans of what it deletes.

| Variable | Default | Purpose |
|---|---|---|
| `INIT_USER_EMAIL` | - | First-run admin email (seeds an account on startup). |
| `INIT_USER_PASSWORD` | - | First-run admin password. |
| `INIT_USER_NAME` | - | First-run admin display name. |
| `APO_RETENTION_DAYS` | `0` | Days to keep runs/traces entirely (verdicts and all). `0` disables automatic deletion. |
| `APO_EVIDENCE_RETENTION_DAYS` | `0` | Default days to keep run *evidence* (transcripts, traces, check reports, deliverables, attempt diagnostics). Verdicts stay forever; bookmarked runs keep their evidence. `0` keeps evidence forever. Per-project overrides live in Settings → Retention (`0` there = keep that project's evidence forever despite a shorter default). |
| `APO_INGEST_RETENTION_DAYS` | `7` | Backstop window for OTLP ingest payloads of batches that never projected. A successfully projected batch's payload is blanked the moment projection commits (the canonical span store is the source of truth). `0` keeps unprojected payloads forever. |
| `APO_INGEST_STUCK_BATCH_DAYS` | `30` | Horizon for non-terminal (queued/processing) batches: past it the payload is discarded and the batch marked failed. Guards against a dead worker holding payloads forever. Watch `ingestion_queue` in `GET /v1/admin/retention`. |
| `APO_INGEST_BATCH_ROW_RETENTION_DAYS` | `90` | Days to keep payload-blanked, terminal inbox audit rows before deleting them. |
| `APO_MAINTENANCE_WINDOW_START_HOUR` | `3` | UTC hour the daily maintenance pass's quiet window opens (inclusive). With the end hour it decides when cleanup, VACUUM, and the planner-statistics refresh run; a restart outside the window skips them unless the last pass is over 24 h old. |
| `APO_MAINTENANCE_WINDOW_END_HOUR` | `5` | UTC hour the window closes (exclusive). A start hour above the end hour wraps past midnight (22 to 2 means 22:00-02:00). Start and end may not be equal; an invalid value fails startup. |
| `APO_VACUUM_MIN_FREE_BYTES` | `10485760` | The daily maintenance pass only VACUUMs when at least this many bytes are reclaimable (freelist pages). VACUUM needs up to ~2x the database size of free space on the data volume. |
| `APO_MAX_DB_PAGES` | `0` | SQLite page cap, applied on every connection. `0` disables the cap. |
| `APO_SQLITE_CACHE_KIB` | `65536` | Per-connection SQLite page-cache budget in KiB (64 MiB). Each concurrent session holds its own connection, so the cache multiplies by concurrency: at the default, ~15 parallel heavy queries spend ~960 MiB on cache alone. Scale it down when lowering the container memory limit or up on bigger boxes; an invalid value fails startup. |
| `APO_PROJECTION_WRITE_MODE` | `slim` | How the trace projection stores call I/O. `slim` keeps full I/O only in canonical spans and writes bounded run-level previews for trace lists. Detail views resolve span-backed I/O from that canonical store. `dual` and `fat` remain temporary rollback modes for upgrades that have not completed the preview backfill. Trace lists never read full call I/O in any mode. |
| `PROJECT_INVITATION_TTL_HOURS` | `168` | How long project invitations stay valid (7 days). |
| `APO_READ_RATE_LIMIT_MAX` | `120` | Per-identity cap (per window) on the heavy list endpoints (`GET /v1/runs`, facets, task-run and batch-run lists). Generous by design, dashboard polling stays far below it; a leaking script gets 429s instead of pinning the database. `0` disables. |
| `APO_READ_RATE_LIMIT_WINDOW_SECONDS` | `60` | The window for the read rate limit above. |
| `APO_REQUEST_BUDGET_IDENTITY_PER_MINUTE` | `3600` | Aggregate request budget: sustained requests per minute one authenticated identity (user, API key, service token, attempt) may send across ALL endpoints. The backstop above the per-route limiters; normal clients sit far below it. Applies per identity; anonymous-demo traffic is one shared identity. `0` disables the per-identity dimension. |
| `APO_REQUEST_BUDGET_IDENTITY_BURST` | `600` | Burst capacity for the per-identity request budget above. `0` disables the per-identity dimension. |
| `APO_REQUEST_BUDGET_GLOBAL_PER_MINUTE` | `12000` | Installation-wide aggregate: sustained requests per minute across ALL callers combined, authenticated or not. Bounds a fleet of distinct identities whose combined rate would otherwise saturate the backend. `0` disables the global dimension. |
| `APO_REQUEST_BUDGET_GLOBAL_BURST` | `2000` | Burst capacity for the global request budget above. `0` disables the global dimension. |
| `APO_SLOW_REQUEST_MS` | `1000` | Requests slower than this to start responding are logged as a WARNING naming the method, path (query string never included), status, and duration. Gives "the dashboard was slow" episodes server-side evidence in `docker compose logs backend`. `0` disables. |
| `APO_LOOP_STALL_WARN_MS` | `500` | The backend serves everything on one event loop; when that loop stops turning for at least this long, a watchdog logs the stall duration. A stall line followed by slow-request lines is the signature of a blocking code path. `0` disables the watchdog. |

See [Self-Hosting → Data Growth and Retention](/self-hosting/data-growth/)
for what accumulates, how the tiers work, and recommended settings.

## Task Run Deliverables and Artifacts

Deliverable metadata lives in the database; large JSON bodies and file
Artifacts flow through an `ArtifactStore`. The default `local` backend writes
under the existing persistent `/app/data` volume, no MinIO, Redis, or extra
container required. The optional `s3` backend keeps the same server API.

| Variable | Default | Purpose |
|---|---|---|
| `APO_ARTIFACT_STORE` | `local` | Write backend: `local` or `s3`. |
| `APO_ARTIFACT_DIR` | `<DATA_DIR>/artifacts` | Local object/staging root. |
| `APO_ARTIFACT_MAX_ITEM_BYTES` | `104857600` | 100 MiB per Artifact. |
| `APO_ARTIFACT_MAX_RUN_BYTES` | `524288000` | 500 MiB ready+pending per Task Run. |
| `APO_ARTIFACT_UPLOAD_TTL_SECONDS` | `86400` | Pending-upload expiry (orphan cleanup). |
| `APO_RESULT_EVIDENCE_MAX_ITEM_BYTES` | `104857600` | 100 MiB per staged result-evidence part (logical bytes). |
| `APO_RESULT_EVIDENCE_MAX_TOTAL_BYTES` | `536870912` | 512 MiB combined logical evidence per attempt. |
| `APO_RESULT_EVIDENCE_STALE_TTL_SECONDS` | `86400` | The daily pass reaps result-evidence staging rows (and their objects) older than this — abandoned uploads from attempts that never finalized. |
| `APO_ARTIFACT_ORPHAN_GRACE_HOURS` | `48` | The daily pass reaps artifact-store objects no manifest row references (crash orphans). Objects younger than this grace are left alone; `staging/*.part` files are never touched. |
| `APO_DEFAULT_DAILY_SPAN_QUOTA` | `0` | Default accepted-spans/day quota applied to NEWLY MINTED API keys, including keys minted by `apo login`. `0` = unlimited. Existing keys are untouched; edit per key (Settings → API Keys). Quota is per key (N keys = N × cap) and resets at UTC midnight; over-quota ingest gets 429. |
| `APO_USER_DAILY_SPAN_QUOTA` | `0` | Account-level accepted-spans/day cap summed across every API key the user minted; bounds the whole key fleet of one account. `0` = off (per-key quotas alone multiply by key count). Resets at UTC midnight; over-quota ingest gets 429 with `Retry-After`, same shape as the per-key quota. A per-user `daily_span_quota` value (see below) wins over this default for that one account. |
| `APO_PROJECT_DAILY_STORAGE_QUOTA` | `0` | Project-level bytes/day cap for accepted Deliverable and result-evidence uploads (counted at upload-intent time, summed across every run in the project). `0` = off (item/run/attempt caps never bound the sum across runs). Resets at UTC midnight; over-quota intents get 429 with `Retry-After`. Complements retention, which bounds stored data by age. |
| `APO_USAGE_RETENTION_DAYS` | `400` | Days to keep per-key daily ingest-usage rows. `0` = keep forever. |
| `APO_S3_BUCKET` | - | Required for S3 writes. |
| `APO_S3_REGION` | - | Optional; provider default otherwise. |
| `APO_S3_ENDPOINT_URL` | - | S3-compatible endpoint (R2, MinIO, Backblaze). |
| `APO_S3_PREFIX` | `artifacts/` | Private key prefix. |
| `APO_S3_ACCESS_KEY_ID` | - | Optional; credential chain otherwise. |
| `APO_S3_SECRET_ACCESS_KEY` | - | Paired with the access key. |
| `APO_S3_FORCE_PATH_STYLE` | `false` | MinIO-like path-style compatibility. |

### Per-user quota overrides

An installation admin can cap any single account with
`PATCH /auth/users/{user_id}`, setting `daily_span_quota`, `max_projects`,
and `max_api_keys`. All three are stored per user; unset (NULL) means no
per-user policy.

- `daily_span_quota` resolves per account: `0` = unlimited even when
  `APO_USER_DAILY_SPAN_QUOTA` is set, `N` = cap at N accepted spans/day
  across all of the account's keys (429 shape unchanged), unset = inherit
  `APO_USER_DAILY_SPAN_QUOTA` (itself off at `0`).
- `max_projects` and `max_api_keys` count live rows (projects owned via
  membership; minted API keys): `NULL` = unlimited, `0` = creation frozen,
  `N` = cap. Revoking a key or deleting a project frees its slot; creation
  past a cap gets 403 with the counts in the message.

The span override applies on the next request after the PATCH; the count
caps are checked before anything is written.

User responses from the `/auth/users` endpoints (list, create, PATCH) also
carry `effective_daily_span_quota`: the value ingest enforces for that
account, resolved with the rule above (the per-user override when set, else
`APO_USER_DAILY_SPAN_QUOTA`, `0` = unlimited). Read it instead of
re-deriving the precedence client-side.

Readiness (`/health/ready`) fails when the selected write backend is unusable.
Rows persist `storage_backend` so changing the write backend never reinterprets
existing rows, an installation must retain configuration for every backend
referenced by live rows.

:::warning
A database-only backup is **no longer complete** once object-backed
Deliverables exist. Back up `/app/data/artifacts` (local) or the configured
S3 bucket/prefix alongside the database, as part of the same backup
generation.
:::

## See also

- [Self-Hosting: Configuration](/self-hosting/configuration/): operator guidance: databases, scheduler ownership, email setup, troubleshooting, the readiness probe.
- [CLI overview](/cli/): the `apo` command surface.
