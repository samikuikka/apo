# Architecture

## System Components

The project is a monorepo structured as follows:

```mermaid
graph TD
    UserApp[User Application] --> SDK[TypeScript SDK]
    SDK --> |OTLP Traces| Backend[FastAPI Backend]
    Backend --> DB[(SQLite / SQLModel)]
    Dashboard[Next.js Dashboard] --> |Reads/Writes| Backend
    Executor[Executor / apo task run] --> |Runs Task Locally| SDK
    Executor --> |Results + Traces| Backend
    Backend --> |SSE| Dashboard
    Backend --> |Webhook| Webhooks[Webhook Delivery]
```

### 1. Backend (`/backend`)
- **Language**: Python (FastAPI)
- **Persistence**: SQLite via SQLModel
- **Responsibility**: Central hub for trace ingestion (OTLP), agent-task state, scheduling, execution queue/leases, pricing, and authorization. The Control Plane never executes Task code.
- **Key Modules**:
  - `otlp_traces` / `trace_*`: OTLP-native trace ingestion, projection, and streaming
  - `agent_task_*`: Task Runs, Batch Runs, Schedules, Revisions, Deliverables
  - `executor_*`: Executor Pools, enrollment, claim/lease protocol, Attempt JWTs
  - `pricing`: Model-era/tier/price tables and per-call cost computation

### 2. SDK (`/packages/sdk`)
- **Language**: TypeScript
- **Responsibility**: OpenTelemetry-native tracing (`@apo-ai/sdk/otel`) plus the agent-task authoring and runner API (`@apo-ai/sdk/agent-task`). Instrumentation exports standard OTLP; apo does not require a custom wire format.
- **Integration**: Framework integrations for OpenAI, Anthropic, Vercel AI SDK, and LangChain are registered through standard OTel providers.

### 3. Dashboard (`/apps/dashboard`)
- **Tech Stack**: Next.js, Tailwind CSS
- **Responsibility**: Technical UI for developers to run agent tasks, inspect task/run history, debug traces, manage schedules, and use datasets/evals as supporting quality assets.

### 4. Example Service (`/apps/example-service`)
- **Responsibility**: A playground application used to test the SDK and demonstrate how to use the system in a real-world scenario.

### 5. Example Service, Python mirror (`/apps/example-service-py`)
- **Tech Stack**: FastAPI + uvicorn, OpenTelemetry auto-instrumentation
- **Responsibility**: The same agentic chat endpoint as `example-service`, in Python — proves the OTLP integration story is real without Node. Runs alongside the other services in `pnpm dev`.

### 6. Docs site (`/apps/docs`)
- **Tech Stack**: Astro Starlight
- **Responsibility**: The public documentation (including the generated `llms.txt` for agent readers).

### Comparison evidence reads

A saved Task View comparison is an immutable snapshot of the exact resolved
Task Run IDs on both sides. The dashboard reads that snapshot and all resolved
run evidence through one project-scoped bulk endpoint. It must not fan those
IDs out into one HTTP request per run or refetch the same details when a row is
expanded; comparison size must not determine backend request concurrency.

SQLite deployments use short-lived connections rather than a bounded shared
queue. The backend currently performs synchronous SQLModel access from async
routes, so blocking on a full connection pool can otherwise stop the event
loop before completed requests get a chance to return their connections.

## Authentication Bootstrap

Account creation is exposed through the dashboard's public `/setup` route.

- The first account created through `/auth/setup` becomes an admin.
- Later accounts created through the same flow become standard users.
- The sign-in page should always expose a path to account creation; role assignment happens in the backend based on whether any users already exist.

## Auth Boundaries

The system has three distinct authentication modes. They should not be mixed.

1. **Dashboard user session**
   - created by NextAuth in the dashboard
   - represented by the `authjs.session-token` cookie on the dashboard origin
   - used for page access and normal user-driven dashboard requests

2. **Dashboard-to-backend bridge**
   - browser-side protected requests go through the dashboard's same-origin proxy
   - server-rendered dashboard requests use `BACKEND_URL` directly; they never
     self-fetch the public dashboard origin, which may be unreachable behind a
     reverse proxy or published on a different host port
   - server-side dashboard fetches that target protected backend routes must use
     the same `backendFetch` bridge so the session cookie is forwarded; the
     bridge chooses the internal URL instead of the public proxy path
   - both paths forward the user session to the backend
   - FastAPI re-validates the same session before returning protected data

3. **Executor protocol auth**
   - one-time enrollment tokens exchange for a long-lived Executor credential
   - the long-lived credential may heartbeat and claim authorized Pool work
   - every claimed Task receives a short-lived JWT scoped to its exact
     Attempt, Run, lease generation, and permissions
   - neither credential ever reuses a browser session cookie

4. **Anonymous demo reads** (the one deliberate public-surface exception)
   - a credential-less GET/HEAD is minted a synthetic `anonymous` credential
     by the auth middleware — only when the auth secret is properly
     configured and `APO_DEMO_ENABLED` is not `false` (the kill switch)
   - per-route authorization remains the boundary: anonymous reads resolve
     to a viewer-role membership on the `demo` project only; every other
     project fails closed exactly like any unauthenticated request
   - anonymous traffic is bounded by a per-IP sliding window
     (`DEMO_ANON_RATE_LIMIT_MAX`/`_WINDOW_SECONDS`) and every anonymous
     response carries `no-store`
   - the demo project's data comes from a shipped, gzip fixture reconciled
     at startup (digest-gated full reload); the project is permanently
     read-only

### Admission

Admission to an installation is **not** Project membership. A Hosted Access
Invitation is a single-use bearer capability issued by an Installation
Administrator; accepting it (publicly for a new account, or with a matching
authenticated session for an existing one) creates the invitee's User when
needed, exactly one new Project, one owner membership, and consumes the
invitation, all in one transaction that rolls back completely on any
failure. The issuer gains no membership, and the raw token is stored only as a
SHA-256 hash and shown exactly once (email, or the copy-link fallback when
`EMAIL_TRANSPORT_URL` is unconfigured). `require_installation_admin` accepts
browser-session authority only: Project API keys and executor capability
credentials cannot manage admission even when their creator is an
administrator.

An invitation can also be **self-serve**: with `APO_SIGNUP_MODE=self_serve`
(validated at startup, `invite_only` by default), a visitor requests one
for their own address on `/join`. The accept link reaches that inbox or
nobody: no response, log line, or error path returns it, and a failed
send is recorded on the row (`delivery_method="failed"`) so an
administrator can resend. The public request endpoint is bounded by
per-IP and per-email sliding windows plus an installation-wide cap on
outstanding self-serve invitations, and answers every eligible-looking
address with the same generic 202 so it cannot be used to enumerate
accounts. Acceptance is the same single transaction as an admin
invitation, except the created account carries
`requires_email_verification` and signs in only after the emailed code;
a self-serve request never rotates an admin-issued link. That gate is
shared by every password-based entry point (`/auth/verify-password` and
the two CLI bootstrap endpoints), so the CLI cannot mint a key for an
account that still owes its code. Invitation previews carry the token in
the query string, so the backend redacts `token=` values from uvicorn's
access log; a reverse proxy in front of apo keeps its own log and needs
its own redaction.

Every path that admits a person by email (hosted-access invitations,
project invitations, admin user creation) refuses disposable inbox
domains before anything is persisted: the email's domain is matched
exactly or as a dot-suffix against the bundled
`apo/data/disposable-email-domains.json` snapshot (the CC0
`disposable-email-domains` list, regenerated by
`backend/scripts/update_disposable_domains.py`). A built-in allowlist of
major consumer providers is subtracted at load time, and operators can
allow further domains via `APO_DISPOSABLE_DOMAIN_ALLOWLIST`
(comma-separated). The bundled file and the env value are validated at
startup; a malformed one fails the process instead of silently admitting
everything. The first-installation `/auth/setup` bootstrap is exempt.

### User Lifecycle (no admin purge)

Deactivating a User (`DELETE /auth/users/{id}`, or
`PATCH ... {"is_active": false}`) is the complete lock-out: existing session
cookies fail on the next request, login is refused, and every API key the
User created stops authenticating immediately (the middleware re-reads the
creator's `is_active` on each Basic/Bearer authentication, deliberately
outside the API-key cache). User rows are never hard-deleted, and
installation admin status grants no Project authority: `/auth/users` itself
accepts browser-session authority only, and Project deletion stays
owner-only through project membership.

### Agent-Task Trace Auth

Agent-task tracing uses an Attempt-scoped short-lived service token:

- the Control Plane mints a token only after an Executor claims a live lease
- the token is scoped to one Attempt, lease generation, Task Run, and Project
- the Executor passes it into the subprocess as `APO_AUTH_TOKEN`
- the SDK trace client sends it as `Authorization: Bearer <token>`
- every trace, Artifact, heartbeat, and finalization route checks the current
  database lease as well as the JWT

This keeps the auth model clean:

- humans authenticate with sessions
- Executors authenticate with long-lived hashed credentials
- Task children authenticate with expiring Attempt JWTs
- external integrations authenticate with persistent API keys

### OTel-Native Trace Ingestion

### Project Boundary

**Project** is apo's authorization boundary. Every Project-owned read, write,
stream, and deletion goes through one canonical credential-aware policy:

- **`authorize_project_request(request, session, project_id, minimum_role)`**
  — the single entry point. Intersects request Credential Authority with
  current Project membership and role. Returns the membership row or raises
  403/404/401.
- **`readable_project_ids_for_request(request, session)`** — the list-scoping
  companion. Session = all memberships; API key = exactly its bound Project
  (rechecked every request); unauthenticated in dev = `None` (legacy
  all-readable).

Credential kinds:

| Credential | Authority |
|---|---|
| Session (cookie) | All current memberships + roles |
| Project API key | Exact bound Project + creator membership and active-status recheck |
| Attempt/service token | Exact Project + Task Run capability (resource-specific authorizer) |
| Executor credential | Exact Project + Pool + Executor + permitted operation |

Invariants:

1. **Ownership is server-derived.** A body/query `project` narrows lookup but
   never proves authority.
2. **Lists fail closed.** Omitted `project` = readable set (or validation error),
   never every database row.
3. **Opaque IDs are identifiers, not secrets.** Cross-Project resource-ID routes
   return 404.
4. **Streams authorize before subscribing.** No initial data loads before authz.
5. **Release profiles reject synthetic ownership.** Development-only legacy
   fallback for nonexistent Projects; release = 404.
6. **Deletion covers bytes and rows.** Project delete removes all dependent rows
   + stored Task Revision bundles + Deliverable objects.

Route closure status: all registered Project-owned routes now call the canonical
policy or a resource-specific authorizer that calls it. The executor protocol
routes use capability-scoped checks (not human membership).

OpenTelemetry is the integration boundary for agent observability. Provider
instrumentation (OpenAI, Anthropic, Vercel AI SDK, LangChain, or custom spans)
exports standard OTLP; apo does not require provider-specific trace clients or
a custom wire format.

The write path has explicit ownership boundaries:

1. The host application owns instrumentation, context propagation, and its OTel
   `TracerProvider` unless it explicitly asks an apo bootstrap helper to do so.
2. Auth middleware derives the Project from an API key or short-lived service
   token. Telemetry attributes never select a tenant or authorize a Task Run.
3. The OTLP route binds the authenticated producer to one Project. Apo stores
   accepted Trace Content in full; instrumentation decides what is emitted and
   there is no Project-level redaction mode.
4. The receiver validates and persists the decoded OTLP graph once, including
   resource, scope, span, event, and link attributes. Both the durable inbox and
   canonical span store derive from that same full-fidelity graph. The typed
   span columns are the single home of span data — the inbox payload is a
   crash-window buffer that is blanked in the same transaction that marks a
   batch `projected`, and terminal audit rows are reaped on a window.
5. A verified Task Run claim is reserved in the request transaction and only
   its verified ID is retained with the batch. Raw credentials are never queued.
6. The durable worker claims the exact batch, uses an expiring processing lease,
   and records `projected`, `partial`, or `failed` truthfully. On SQLite both
   ingestion write transactions (accept and projection) open with
   `BEGIN IMMEDIATE` (`apo.db.begin_immediate`): the per-span savepoints read
   run/call state before writing, and a DEFERRED transaction that tries that
   WAL snapshot upgrade under a concurrent writer fails instantly with
   `SQLITE_BUSY_SNAPSHOT`, bypassing `busy_timeout` — the load-test proven way
   accepted spans used to vanish into unprojected `partial` batches. The
   projection transaction commits every 32 spans so one large batch cannot
   monopolize the single write lock and starve concurrent accepts; a crash
   between chunks simply rides the lease and reprojects idempotently. Write-lock
   exhaustion after the full timeout requeues the batch instead of terminating
   it (`scripts/loadtest/otlp_projection_loss.py` is the acceptance harness:
   zero projection loss at 5 and 20 concurrent, 256-span requests). Whole-run
   rollups (aggregate metrics, the linked Task Run's cost/token totals) are
   recomputed once per run per projection pass
   (`trace_projector.deferred_run_aggregates`), not after every span: a batch
   of spans landing on a completed run used to pay one whole-run
   recomputation per span inside the write lock, quadratic in trace size.
   Reprojection (`services/reproject.py`) follows the same chunk commits and
   additionally pauses between chunks with the lock released, so a client
   looping the reproject endpoint cannot hold the single write lock
   indefinitely.
7. Projection materializes `RunDB` and `LoggedCallDB` for current product APIs.
   Public OTel IDs are preserved, while storage identity and every lookup are
   Project-scoped. Canonical OTel spans remain the replayable source of truth
   when conventions or projection schemas change. Stage 2 single-homing makes
   that literal: `APO_PROJECTION_WRITE_MODE=slim` stops copying call I/O into
   `logged_calls` entirely — the projector writes through the same resolver
   (`projection_io.resolve_call_io`) the read paths hydrate from, so stored
   and resolved values cannot drift. Run-level list previews
   (`runs.input_preview/output_preview`) are the only trace-list I/O source;
   missing previews stay empty until the admin backfill repairs them. Detail
   views still serve stored columns for span-less historical rows. A successful projection
   stamps the canonical span with the normalizer version in the same database
   transaction as its derived writes. Failed projections therefore remain
   visibly stale, while replay advances the stamp only after the replacement
   projection succeeds. Once a run is complete, every later span projection
   refreshes its stored aggregate metrics; this covers both children that
   arrive after the root and replay into an already-complete run.
   Duplicate span exports are resolved information-safely: a re-export that
   adds nothing never overwrites stored data (OTLP delivery is at-least-once).

This separation is the intended extension point: add framework convention
normalizers over canonical spans, not provider-specific ingestion endpoints.
Trace search rides the same store: `GET /v1/runs` accepts
service/operation/`span_text`/`span_filter` predicates compiled into
correlated `EXISTS` subqueries over `otlp_spans` — text ops in the text
domain, ordering ops in REAL — with `service_name` materialized at ingest
for the hottest filter. The list executes that (potentially heavy) filtered
statement once: `total_count` rides the page query as `COUNT(*) OVER()`
rather than a second full execution. Facets scan the same store through
covering indexes (`project_id, service_name, trace_id` and
`project_id, span_name, trace_id`) so per-trace distinct counts stay
index-only, with `(project_id, start_time)` letting the default 7-day
window prune.

The Traces page loads span service and operation facets only when the user
opens Span Search. The trace list can render while those potentially costly
aggregations run, and the controls retain their results across section toggles.

Trace *detail* reads keep agentic payloads bounded: every GENERATION call's
`input` carries the whole accumulated conversation, so the full detail of a
long trace grows quadratically (a 281-call trace is ~18 MB). `GET
/v1/runs/{id}` is slim by default — call metadata with deferred
input/output/messages/tool payloads, `metadata` reduced to its `eventType`
key (plus bounded first/last previews for the trace Preview tab, marked by
`slim_calls: true`) — and loads one call's full payload on demand from
`GET /v1/runs/{id}/calls/{id}`. Fat payloads are opt-in: `?slim=false`
ships full call I/O for API consumers that need it. The dashboard sends
the flag explicitly in both directions, and the CLI's default
`apo traces show` view pins `slim=false` so its output stays
byte-identical across backend versions; its verbose views force fat
through `?include=messages`.

### Cost System

Cost is data, not code. apo prices calls against a normalized
`(model, tier, usage_key) → price` table and computes the per-dimension
breakdown once at ingestion, freezing it on the call. The dashboard and CLI
read stored breakdowns; there is no client-side pricing fetch or recompute.

**Three tables** (`backend/apo/models/pricing.py`):
- `models` — one row per (model era, project). Same `match_pattern` across
  eras; `[start_date, end_date)` selects the era (time-windowed pricing).
  An optional `provider_pattern` restricts an era to calls whose observed
  serving provider matches, so the same model on two hosts can bill at each
  host's rate; a matching qualified era shadows the provider-agnostic one
  (issue #307).
- `pricing_tiers` — a tier within a model. Exactly one default tier;
  non-default tiers match on usage-only threshold conditions
  (`{keys, operator, threshold}`, summing canonical keys).
- `prices` — micro-USD per 1M tokens (INTEGER) for one `(model, tier, usage_key)`.

**Six canonical usage keys** (`models/usage_keys.py`): `input`,
`cache_read`, `cache_write_5m`, `cache_write_1h`, `output`, `reasoning`.
Provider SDK aliases are mapped onto these by the normalizer.

**Single normalizer** (`services/usage_normalization/`): maps each provider's
raw usage attributes onto the canonical keys at ingestion, enforcing the OTel
GenAI non-overlap invariant (cache/reasoning subtracted from input/output so
families don't double-count). Per-provider resolvers: OpenAI, Anthropic,
Bedrock, Gemini, plus a generic fallback. Provider detection is a multi-signal
hierarchy (`providerMetadata` key-membership → `gen_ai.system` → model-name
prefix → generic). Detection only picks the token-split heuristic — the
*serving host* a run displays comes from the span attributes themselves
(`gen_ai.provider.name`, falling back to `gen_ai.system`, plus the finer
`apo.llm.route`), stored verbatim on `logged_calls.provider`/`.route` and
rolled up per run as (model, provider/route) pairs. Spans without the
attributes show no host, never a guessed one (issue #307).

### Serving Identity (issue #307)

Beyond the usage decoder, every generation carries an **observed serving
identity**: the API provider the harness called (`apo.llm.api_provider`), the
host that actually executed inference (`apo.llm.serving_host`, also via
OpenInference `llm.provider` with convention provenance), the route
(`apo.llm.route`, opaque), and the requested/served tiers. Extraction
(`otel_normalization/_serving.py`) never guesses from model names, never
copies the API provider into the host, and turns malformed telemetry into
null plus a diagnostic rather than a failed ingestion. The instrumentation
provider (`gen_ai.provider.name`) stays evidence about the trace convention,
not proof of the serving host.

**Gateway reports**: a client's baseURL names only the address it calls, so
the SDK takes the identity from the response when a gateway names itself
(`servingFromResponse`): OpenRouter's routing metadata, or LiteLLM's response
headers (the model group as the route, the upstream's api-base or its
passed-on provider headers as the host). The client integrations and
`t.judge` both record it when the span ends, so a judge call through a
gateway groups with the run's other calls on the same route.

**Request accounting**: one physical provider request is `request`
(`apo.llm.request_kind`), a multi-request Vercel wrapper is `aggregate`, and
unknown wrapper-only evidence is never counted as several calls. Usage and
cost rollups keep their existing accounting level (the wrapper's totals stay
aggregate charges); serving summaries select request evidence, including
errors, once per call.

**Replay vs repricing**: reprojection recomputes identity from the current
canonical span and may clear stale values, but `cost_mode="preserve"`
(`reproject` / `python -m apo.services.serving_backfill`) snapshots every
price/cost field unchanged. Historical charges change only through explicit
repricing, which resolves with the observed serving identity.

**Price precedence**: price rows carry serving selectors
(`serving_match`: api provider, host, route, tier; null = wildcard). Era
identity is `(project, match_pattern, selector tuple, start_date)`. A
concrete selector never matches an unknown observation; among matching rows
the strict-superset-most selector wins; two incomparable maximal selectors
are **ambiguous** (null cost, deterministic candidates) rather than broken by
row order; a wildcard rate remains a labeled `model_only` estimate; provided
cost is always `reported`. Project rows shadow globals per selector slot,
scoped before era filtering so an override's date gap never silently falls
back to a global rate.

**Single compute function** (`services/pricing/compute.py:compute_cost`): used
by ingestion, re-pricing, and the match endpoint. Resolves era → tier → prices,
then `breakdown[k] = round(price × tokens / 1e6)` per dimension (micro-USD int);
`total = sum(breakdown)`. Provided SDK cost wins verbatim (provenance
`provided`); otherwise computed (provenance `computed`).

**Per-call storage**: `LoggedCallDB` carries the frozen `cost` (micro-USD int),
`cost_breakdown` (JSON), `raw_usage` (JSON, the normalized map kept for
re-pricing), the matched `model_id`/`tier_id`/`tier_name`, and `cost_provenance`.

**Defaults ship as JSON** (`data/default-model-prices.json`): the sole source
of truth for `__global__` pricing, re-applied idempotently on every startup
(per-model `updated_at` exact-equality). Per-project overrides come via the API,
which rejects `__global__` writes (409).

**Re-pricing** (`services/reprice.py` + `apo reprice` CLI): an operator-only
history rewrite that recomputes `computed`-provenance calls against current
tiers from their stored `raw_usage`. Provided-cost and pre-migration calls are
skipped and reported. Triggered via an admin endpoint using a kick-off + poll
pattern (dodging the CLI's 15s HTTP timeout).

### Generation Errors and Verdict Validity

Canonical OTLP span status and finish-reason attributes are execution evidence,
not ordinary check failures. At Task Run finalization, the trace backend joins
normalized `GENERATION` calls to their canonical spans and records a bounded
Generation Execution Summary (`total`, `errored`, and error finish-reason
counts) on the Task Run.

- OTel `ERROR` status or an error finish reason marks a Generation Observation
  errored.
- Errored Generation Observations do not contribute cost or tokens. Those
  totals are presented as partial, never as complete zero-valued measurements.
- If errored generations are a strict majority, execution—not expected
  behavior—dominated the result. The Task Run becomes `status: error` with
  `pass_result: null`; its Check Report remains available as diagnostic
  evidence but is not a PASS/FAIL score.
- A minority of generation errors represents a recovered execution. The
  ordinary verdict remains valid, while usage totals still disclose that they
  are partial.
- Legacy traces with no canonical Generation Observations keep the summary
  null. APO does not rewrite unknown historical evidence as zero errors.

### Task Run Deliverables and Artifacts

Deliverable **identity and metadata** are relational; large bodies live
outside the wide `agent_task_runs` row. The boundary exists because a
multi-megabyte `deliverables_json` column once OOM-killed the backend from a
task-list query, and `confirm_and_link` duplicated the full body into
`RunDB.output`.

- **`agent_task_deliverables` table**: one row per named Deliverable,
  Project-scoped, with a metadata-only manifest projection. Small JSON
  (≤64 KiB) is wrapped inline as `{"value": ...}`; large JSON is
  gzip-compressed once and written through an `ArtifactStore`; file bytes are
  immutable Artifacts with server-generated opaque storage keys, SHA-256, and
  declared media type. The single rule: **no list/detail/compare query loads a
  body unless the caller explicitly asks for one** — enforced by the
  metadata-only SQL projection.
- **`ArtifactStore`** (`services/artifact_stores/`): a `Protocol` with a
  zero-configuration `LocalArtifactStore` (atomic staged writes under the
  existing `/app/data` volume) and an optional `S3ArtifactStore` (R2 / MinIO /
  Backblaze via the AWS credential chain). The database owns identity and
  authorization; the store never becomes a listing source. Rows persist
  `storage_backend` so changing the write backend never reinterprets existing
  rows.
- **Two-phase uploads**: executors create an idempotent intent, then PUT raw
  bytes through authenticated Apo endpoints (no browser/executor receives
  bucket credentials). The backend independently counts and hashes; size or
  digest mismatch never becomes ready.
- **Canonical conversation is the Trace**: new recorders leave
  `transcript_json` null (the OTel Trace is the source of truth); legacy rows
  stay readable during the compat window via synthesized manifests.
- **Retention** removes external objects *before* database rows and fails
  closed on store errors so objects are never orphaned; expired pending
  uploads are failed and their staging bytes cleaned.

### Project Invitations

Project admins and owners invite teammates by email without requiring the
invitee to already have an account. The flow is fully project-scoped and
never consults `UserDB.is_admin`.

- **Pending invitation row** (`ProjectInvitationDB`) stores only a
  SHA-256 hash of the raw acceptance token. The raw token is returned
  exactly once to the inviter (for copy-link) or sent by email.
- **Email delivery is best-effort.** When SMTP is not configured (the
  default in self-hosted alpha), invitation creation still succeeds and
  the response carries a copyable `invite_url` with
  `delivery_status="link_only"`.
- **Acceptance has two paths:**
  - `POST /auth/invitations/accept/create-account` (public) creates the
    user + project membership in one step.
  - `POST /auth/invitations/accept/existing-account` (authenticated)
    attaches the invitation to the signed-in user, requiring an exact
    email match after normalization.
- **Public preview endpoint** (`GET /auth/invitations/preview`) reveals
  project/email/role metadata only for valid tokens; invalid, expired,
  revoked, and already-accepted tokens all return a generic reason.
- **Idempotency:** re-inviting the same email on the same project
  refreshes the existing active row in place (rotates token, extends
  expiry, updates role) instead of creating a duplicate. Revocation is
  a soft delete and is itself idempotent.
- **Demo workspace** rejects every invitation operation with `403`. Its data
  ships as a fixture (`apo/data/demo-workspace-v1.json.gz`) reconciled to the
  database at startup; it is world-readable at the viewer role — including
  anonymously — and `APO_DEMO_ENABLED=false` removes it from an install
  entirely.

## Product Architecture: Agent Testing First

The product direction is now **agent testing and observability first**, not prompt optimization first.

That changes how the dashboard should be understood:

- **Primary surfaces**
  - `Tasks`
  - `Task Runs`
  - `Batch Runs`
  - `Schedules`
  - `Traces` (`/traces`) / canonical trace inspection
- **Supporting surfaces**
  - `Sessions`
  - `Settings` / user and system administration
- **Legacy surfaces**
  - `Optimization`
  - `Settings` while it remains only a legacy callback-support page

Current repo reality:

- `Sessions` exists as a real supporting route
- administration currently lives under `Settings`
- old dataset/evaluation affordances still exist as trace-level supporting actions, but not as first-class top-level dashboard routes
- IA and navigation work should follow the current route reality instead of preserving optimizer-era placeholders

### Core Mental Model

The main workflow is:

1. Define or discover an agent task
2. Run one task or many tasks
3. Inspect the resulting task runs
4. Drill into the shared trace view for debugging
5. Schedule future execution when the task should be re-validated automatically

Each task is one `*.eval.ts` module (e.g. `code-review.eval.ts`) that registers
its definition, optional `turn(...)` behavior, and all pass/fail checks. Code
assertions (`t.calledTool`, `t.check`, and related helpers) and LLM-backed
assertions (`t.judge`) share the same recorder, result shape, trace linkage,
and dashboard presentation. There is no separate criteria or checks module.

The dashboard presents every registered `test(...)` as a code check and shows
its block from the `.eval.ts` file. An LLM call is assertion-level implementation
detail: its model/prompt/response remain inspectable inside the assertion, but
it does not create a separate “LLM judge” result type or UI path.

This means the dashboard should optimize for:

- starting runs
- understanding failures
- inspecting traces
- reviewing history and freshness
- operating scheduled validation

It should **not** optimize its top-level information architecture around prompt-optimization workflows anymore.

### Task Notes

What a project learns while debugging a task (a criterion audited and found
sound, a judge that misreads one kind of answer, a model's normal score range)
is kept as **Task Notes**: short, dated, attributed text in
`agent_task_notes`, attached to a folder (a task-id path prefix, matched on
whole segments), a task, or one test of a task. Notes are Control Plane data,
not task source: the `*.eval.ts` says what a test is, notes say what running it
taught the project. They never change a verdict; corrections do that.

Task and test notes record the task's Task Definition Revision when written
(the more recently used of the catalog's pinned revision and the latest run's
pinned one — a note written mid-iteration is about the source that run
executed). The run detail
(`GET /v1/agent-task-runs/{id}`) embeds the notes that apply to the run's task
as `task_notes`, each with `task_definition_revision_matches_run` computed
against the run's pinned revision, so `apo runs show`, the dashboard run page
and agents reading `--json` get them without another request. Writes go through
`/v1/projects/{project}/task-notes` and `/v1/task-notes/{id}` and need a
human-accountable credential (`services/human_actor.py`, shared with
corrections).

### Execution Model

The agent-testing product uses a layered execution model:

- **Task**
  - one reusable validation scenario
- **Task Run**
  - one execution of one task
- **Batch Run**
  - one batch execution that triggered one or more task runs
- **Trace Run**
  - the shared observability layer used to inspect runtime behavior in detail
- **Schedule**
  - a recurring trigger that creates normal batch runs with `trigger.source = "schedule"`
- **Task Revision**
  - immutable source identity; pooled Runs reference a bounded deterministic Bundle
- **Execution Attempt**
  - operational queue/lease state for one Task Run
- **Executor Pool**
  - an exact placement target owned by one Project
- **Judgment**
  - one recorded evaluation of a completed Task Run's tests; the run's own
    verdict is the synthesized `original` judgment, `apo runs rejudge`
    records `rejudge` judgments replayed against the run's stored
    Deliverables under a caller-chosen judge config

Rules:

- `Task Run` is the primary object users inspect
- `Batch Run` provides execution context across related task runs
- dashboard Batches and schedules always resolve one exact Pool before
  materializing a Revision and queued Attempts
- Pool placement never changes after creation; offline work waits until its TTL
- the Control Plane owns durable state and never executes customer Task code
- re-judging (issue #159) respects that boundary: the backend serves the
  pinned definition revision + Deliverables and stores judgments, but the
  replay executes in the CLI, where task code already executes
- judgments are append-only records beside a run: the run's original verdict
  columns and check report are never rewritten, and a judgment always
  replays the full test set (no per-test re-judging — that would ratchet an
  unstable verdict toward PASS)
- persistent Executors pull outbound and run one Batch sequentially while
  different Batches may use available capacity
- each `Task Run` owns at most one `Trace Run`; all calls, tool activity, and
  checks from that execution belong inside that trace
- trace ingestion atomically claims the task run's trace ID and rejects a
  different second ID; retries using the claimed ID are idempotent
- the project traces page is the canonical trace inspection surface
- other product surfaces should reuse the shared trace components from the traces page, not invent parallel trace UIs
- legacy optimization should not remain in the main shell navigation; keep it as a direct-route compatibility surface only until deletion is safe

### Attempt Lifecycle

Execution Attempt status is an explicit state machine.
`ATTEMPT_STATUS_TRANSITIONS` in `backend/apo/services/execution_leases.py`
is the single table of legal moves, and every in-process writer goes through
`transition_attempt()`, which rejects an illegal move with
`LeaseError("state_mismatch")` at the write site instead of corrupting state:

- `queued -> leased` happens only through the atomic claim (a conditional
  UPDATE that re-checks the status under the executor row lock), never
  through the ORM
- `leased -> running` on `/start`; `running -> succeeded | failed | cancelled`
  on `/result` and `/failure`, idempotent by completion id
- the reaper moves expired rows: `leased -> queued` before start,
  `running -> lost` after start (never auto-retried), and queue-TTL expiry
  `queued -> failed(executor_unavailable)`
- cancellation, executor revocation, and bundled-execution retirement end
  non-terminal attempts; revoking a started attempt also finalizes its Task
  Run, so no run is left `running` with nothing left to recover it
- `phase` is executor-reported progress, validated against the
  `ExecutionPhase` literal at both executor-protocol boundaries

Task Run (`pending -> running -> passed | failed | error`) and Batch Run
(`queued -> running -> completed | error`) statuses are derived layers: runs
end through the shared finalizers, and a batch rolls up from its runs. A
cancelled run ends `error` with a `no_verdict_reason`; a fully cancelled
batch ends `completed` (see `backend/apo/services/lifecycle.py` for why the
terminal sets still tolerate a `cancelled` value). The CLI keeps the same
vocabulary typed in `packages/cli/src/lib/run-status.ts`, and the dashboard's
live/terminal sets live in `apps/dashboard/src/lib/run-liveness.ts`.

### Canonical Trace Shell

The dashboard should have one canonical trace shell and multiple entry points into it.

- the project traces page owns the shared trace shell
- `TracesPageClient` provides the page frame and selection state
- `TracePanel` owns the right-side drawer behavior for inline trace inspection from the traces table
- `TraceWorkspace` owns the actual trace inspection UI: tree, timeline, graph, and detail pane
- the standalone trace route renders `TraceWorkspacePage`, not a fork of the trace UI
- task-run, session, and future agent-centric pages should link into or embed this same trace shell instead of shipping page-specific trace viewers

Current canonical render paths:

1. `/project/[projectId]/traces`
   - `apps/dashboard/src/app/project/[projectId]/traces/traces-page-client.tsx`
   - `apps/dashboard/src/components/trace-detail/TracePanel.tsx`
   - `apps/dashboard/src/components/trace-detail/TraceWorkspace.tsx`
2. `/project/[projectId]/traces/[runId]`
   - `apps/dashboard/src/app/project/[projectId]/traces/[runId]/page.tsx`
   - `apps/dashboard/src/components/trace-detail/TraceWorkspace.tsx`

Implications for future cleanup:

- the public `@/components/trace-detail` module should expose trace-first names only
- old `Run*` aliases may remain internally while migration is in progress, but new page code should not adopt them
- direct imports should prefer trace-first files such as `TraceDataContext`, `TraceDetailTabs`, `AddTraceToDatasetDialog`, and `TracesPageLayout`
- trace layout bugs should be fixed in the shared shell components first, because fixes there improve every trace entry point at once

### Shared Trace Entry Conventions

Every dashboard surface that links users into trace inspection should reuse the
same trace-entry primitives instead of inventing local buttons and labels.

- use shared trace entry components from `@/components/trace-detail`
- prefer `TraceHomeLink` for links from task runs, sessions, and future agent views
- keep the user-facing label anchored on **Trace home** when linking into the
  canonical `/traces` surface
- if a page needs inline trace rendering, embed the shared `TraceWorkspace`
  stack instead of building a page-specific trace detail viewer

### Vocabulary Rules

The backend and older APIs still use some optimizer-era field names such as `flow_name`.

User-facing dashboard language should follow these rules:

- prefer **Scope** when referring to `flow_name` in filters, table columns, and forms
- prefer **Task**, **Run**, **Trace**, and **Batch Run** over older flow-first wording
- mark optimization-specific routes and pages as **Legacy**

This allows the product surface to move to the new model without requiring an immediate deep backend rename.

### Legacy Archive And Removal

The recommended cleanup strategy is:

1. create a git archive checkpoint for the old product direction,
2. hide legacy prompt-optimization surfaces from primary navigation,
3. delete obsolete product-facing legacy code in stages,
4. remove backend/domain compatibility only after active UI migration is complete.

The optimizer-era code has already been removed from source; the historical cleanup intent is documented above.

## Data Flow

### Tracing (OTLP)
1. User App is instrumented with OpenTelemetry (OpenAI, Anthropic, Vercel AI SDK, LangChain, or custom spans)
2. SDK's OTel exporter sends OTLP to the backend's public route `/api/public/otel/v1/traces`
3. Auth middleware derives the Project from the API key or short-lived service token
4. The receiver validates and persists the decoded OTLP graph once (resource, scope, span, event, link attributes)
5. Projection materializes `RunDB` and `LoggedCallDB` rows for current product APIs, stamping the canonical span with the normalizer version
6. Cost is computed once at ingestion against the pricing tables and frozen on the call

Canonical OTLP spans remain the replayable source of truth when conventions or projection schemas change.

### Result Recording Size Contract

Task result bodies are a negotiated contract between server and recording clients (issue #249):

1. The server's request-size middleware enforces a per-route byte cap on Attempt `/result` bodies, configured via `APO_RESULT_MAX_BODY_BYTES` (default 10,485,760 = 10 MiB; see `backend/apo/services/request_body_limits.py`). Over-cap bodies are rejected with HTTP 413 before buffering.
2. The cap is **advertised where the client gets its lease**: `result_max_bytes` in the caller create response (`POST /v1/agent-task-batch-runs/caller`) and in the source-owned assignment (`/v1/executor-protocol/v2/claims`). Both populate it from the same `load_request_body_limits()` configuration the middleware loads, so advertised == enforced.
3. Clients (`apo task run` and `apo connect`) compact checks (marker-compatible with backend normalization), then serialize the final result once and measure its exact UTF-8 bytes. A body over the advertised limit is **never sent**: the Attempt is finalized through the small `/failure` endpoint with `failure_kind: "result_invalid"` and a bounded `result_too_large:` diagnostic (total bytes, limit, largest top-level field sizes), and the CLI prints the Run id (`apo runs show <run-id>`) on stderr.
4. Two failure modes stay distinct:
   - **Definite rejection** — an explicit HTTP 413 from the result request (a intermediary may enforce a smaller cap than advertised). The client finalizes the existing Attempt as an execution error while the lease is live; no "outcome unknown".
   - **Ambiguous commit** — transport timeout, dropped response, or 5xx may follow a committed result. The client polls the run's authoritative state and never sends a contradictory failure.
5. A size-rejected run renders as an execution error in its Batch (run `status: "error"`, no pass/fail verdict) — never a failed capability test or a missing comparison member. No new run-state enum exists; `result_too_large:` is an error reason.

Legitimate large evidence (unique long reasoning, full transcripts, large JSON deliverables) that survives compaction can still exceed the cap. When the server advertises result-evidence support, such a run records through the out-of-band path below instead of dying as the execution error above; against a server without the advertisement, the bounded rejection remains the outcome — never silent truncation.

### Out-of-Band Result Evidence

Document-heavy runs upload their oversized result fields as attempt-scoped staging parts and finalize by reference (issue #251):

1. **Advertisement** — the same lease responses that carry `result_max_bytes` also carry `result_evidence_supported`, `result_evidence_max_item_bytes`, and `result_evidence_max_total_bytes` (from `APO_RESULT_EVIDENCE_MAX_ITEM_BYTES` / `APO_RESULT_EVIDENCE_MAX_TOTAL_BYTES`). Absent fields mean an older server: the client keeps the inline-only contract.
2. **Staging uploads** — `POST /v1/executor-protocol/{v1,v2}/attempts/{id}/result-evidence` opens an intent for a slot (`transcript`, `checks`, or `deliverable` + name) with the exact `size_bytes` and `sha256` of the identity-encoded JSON bytes; `PUT /v1/executor-protocol/result-evidence/{evidence_id}` streams those bytes through the configured `ArtifactStore`, which verifies size and digest before the row becomes `ready`. The PUT path is version-neutral (opaque id addressing) and authenticated by the same Attempt JWT, matched against the part's own attempt — a foreign attempt gets an opaque 404.
3. **Finalization by reference** — `/result` may carry `evidence_refs` instead of the corresponding inline fields. Finalization resolves each ref against the same attempt, re-verifies the logical digest of the bytes it reads, parses the JSON, and lands it in the same permanent store an inline result uses: the transcript into `transcript_json`, deliverables through `persist_json_deliverable` (inline ≤64 KiB, gzip+object beyond), checks through `persist_check_report`. Every existing reader — run detail, export, comparison, deliverable download — works unchanged.
4. **Idempotency** — the stored completion digest hashes the *wire* body (refs, not resolved contents), so a replay after staging cleanup matches. The completion precheck runs before refs are resolved, so an idempotent replay never needs the (now deleted) parts. Interrupted PUTs are retry-safe: identical intent metadata returns the same id, and a re-PUT of a ready part is a no-op success.
5. **Staging is transient** — successful finalization, failure finalization, run deletion, and a daily TTL (`APO_RESULT_EVIDENCE_STALE_TTL_SECONDS`) all remove staging rows and objects; the orphan-object reaper counts live evidence keys as referenced. No second permanent store exists, so retention/backup cover nothing new.
6. **Client policy** — `apo task run` and `apo connect` upload parts only when the measured body is over the advertised cap, transcript first, then deliverables largest-first, then checks, stopping as soon as the body fits; uploads run inside the heartbeat window that already spans artifact uploads and the terminal POST (issue #176). A part larger than the per-item cap, or a body still over the limit after externalization, falls back to the bounded `result_too_large:` rejection.

## Real-Time Updates with Server-Sent Events (SSE)

The backend pushes real-time updates to the dashboard over Server-Sent Events, eliminating polling. There are two live event streams, both built on the same generic in-memory broadcaster.

Both are also bounded the same way, in `services/sse.py::sse_streaming_response` (the single construction point for every stream). Each stream takes one slot from its caller's admission identity, the same identity every rate limiter uses (`user:{id}`, `api-key:{id}`, or the shared `open-dev` bucket that all anonymous demo traffic counts as): at most `APO_MAX_STREAMS_PER_IDENTITY` (default 10) concurrent streams per caller across both endpoints. An over-cap open gets a `429` whose `Retry-After` is the keepalive interval (25 s): a slot held by a connection that already dropped is reclaimed within one keepalive poll, so a retry after that finds a free slot.

### Architecture Overview

```mermaid
graph LR
    Dashboard[Dashboard Browser] -->|SSE Connection| SSE[SSE Endpoint]
    SSE -->|Subscribe| Broadcaster[Broadcaster K]
    Runner[Agent Task Runner] -->|Publish Events| Broadcaster
    Broadcaster -->|Webhook| Webhooks[Webhook Delivery]
    Broadcaster -->|Broadcast| Dashboard
```

### Components

#### Backend

1. **Generic core** (`services/broadcaster.py`)
   - `Broadcaster[K]`: in-memory pub/sub using `asyncio.Queue`
   - Manages multiple concurrent subscribers per key
   - Thread-safe via `asyncio.Lock`; publish never blocks: each subscriber queue is bounded by event count (`APO_SSE_QUEUE_MAX_EVENTS`) and buffered bytes (`APO_SSE_QUEUE_MAX_BYTES`), and a subscriber that falls behind loses its oldest queued events, so it always holds the newest ones
   - Single-instance only (see Future Enhancements)

2. **Run events** (`services/run_events.py`, `routes/run_events.py`)
   - `RunEventBroadcaster` wraps `Broadcaster[str]`, keyed by project
   - Events: `task_run.started`, `task_run.completed`, `task_run.error`, `batch_run.completed`, `batch_run.failed`
   - `emit_task_run_event` / `emit_batch_run_event` publish from the daemon threads that execute runs (via `run_coroutine_threadsafe` on the captured event loop)
   - Also fans out to webhooks (`webhook_delivery.fire_webhooks_for_event`)

3. **Trace streaming** (`services/trace_broadcaster.py`, `routes/trace_stream.py`)
   - `TraceBroadcaster` wraps the same generic core, keyed by project
   - `TraceEvent.to_sse_format()` produces the SSE envelope; the route also builds an initial-events envelope inline

#### Frontend (`/apps/dashboard`)

- `hooks/use-run-events.ts` — `EventSource` lifecycle + reconnect + typed listeners for run lifecycle events
- `hooks/use-trace-stream.ts` — same pattern for live trace updates

### Data Flow

1. Browser opens an `EventSource` to the run-events or trace-stream endpoint
2. A run completes (or a trace event fires); the runner emits an event from its thread
3. The event is published to the singleton broadcaster for that project
4. The broadcaster pushes the formatted SSE message to every connected subscriber
5. The dashboard hook receives the event and updates UI state without a refresh

### Performance Characteristics

- **Latency**: sub-100ms from backend event to frontend update
- **Server Load**: one persistent connection vs. polling
- **Scalability**: in-memory broadcaster supports single-instance deployments (see Self-Hosted Alpha Topology)
- **Memory**: bounded per subscriber (queued events capped by count and by bytes, oldest dropped first), plus automatic cleanup of disconnected listeners

### Future Enhancements

For multi-instance deployments, replace the in-memory broadcaster with Redis pub/sub for cross-instance event distribution while keeping the same SSE frontend interface.

## Automations

Automations are project-scoped rules that watch the same run events webhooks
see, match them against declarative conditions, and deliver a typed action.
They are the policy layer above webhooks: filtering, formatting, and
accountability move into the product, and the verdict is bridged to where
repair happens (a GitHub issue next to the harness code) without moving
execution or repair into apo.

- **Trigger surface**: the six run event types (`services/run_event_types.py`).
  Batch events additionally expose `run_metadata`-derived conditions
  (`trigger.source`, `schedule.name`) so scheduled runs can be routed
  separately from manual ones.
- **Conditions**: AND-combined `{field, operator, value}` rows validated
  against a per-event-type allowlist at create/update time and re-validated
  fail-closed at evaluation time (unknown field, operator, or type mismatch
  never matches).
- **Actions**: `webhook` (HMAC-signed POST with the same signing scheme and
  SSRF guards as webhooks, `X-Automation-*` headers) and `github_issue`
  (fixed `api.github.com` host, single-pass `{{placeholder}}` templates,
  PAT Fernet-encrypted at rest with `AUTOMATION_TOKEN_ENCRYPTION_KEY`).
- **Execution log**: one row per firing (`automation_executions`) with the
  matching input, the action output, and errors; pruned to the newest 100
  per automation at insert time.
- **Delivery semantics**: dispatch is `asyncio.create_task` behind a
  semaphore (8 concurrent) in the `_publish_event` fan-out, before the
  inline webhook fan-out, so slow webhook endpoints cannot starve
  automations. Emission is at-least-once in degenerate recovery races (same
  as webhooks); delivery is at-most-once across restarts — startup marks
  orphaned pending executions error and never retries (a duplicate GitHub
  issue is worse than a missed notification).
- **Auto-disable**: ten consecutive delivery failures disable the
  automation; re-enabling (a deliberate human action) resets the counter.
- **Auth**: viewer-readable list/detail/executions; admin + full-scope API
  key for mutations, rotate, and test (an ingest-scoped key must never mint
  rules that stream run data off-site).

Routes live in `backend/apo/routes/automations.py`; the engine, actions,
recovery, and pruning in `backend/apo/services/automations.py`.

## Failure Grouping

Failure grouping clusters a project's failed task runs into a small set of
named failure modes, so a red suite can be read as a few problems instead of
many runs. Groups are advisory derived data and never change a verdict.

- **Pipeline** (`services/failure_grouping/`): each failed or errored run is
  reduced to one 30-word behavior summary (one chat call, with instance
  details stripped so duplicates of one mistake converge), embedded (one
  embedding call), clustered by cosine similarity at a fixed threshold (greedy
  single-linkage, minimum size 2), and each cluster is named with one chat
  call that also sees contrast summaries. With no embedding model (a
  chat-only provider such as Anthropic), the summary model clusters and names
  in one call, and matches each new run to a group by name in one call.
  Evidence per run: failed check items (name and reasoning), the tool call
  sequence and last reply from the run's OTLP spans, and the run error.
- **Spend contract**: nothing calls a model while the per-project settings are
  disabled or keyless. `failure_grouping_settings` (schema v74) holds the
  enabled flag, `enabled_at`, an OpenAI-compatible base URL, a write-only API
  key, the summary and embedding models (the embedding model may be empty),
  and `window_days`; every call bills to that key.
- **Automatic path**: `emit_task_run_event` schedules an ingest whenever a
  task run ends `failed` or `error`. `ingest_failed_run` skips runs that
  finished before `enabled_at` or outside the run window; otherwise it summarizes and embeds that one
  run and matches it against group centroids. A match joins the group with no
  naming call. A miss appends to the outliers, and five new unmatched runs
  since the last re-cluster trigger a re-cluster of the runs since `enabled_at`.
- **Explicit path**: a refresh takes an optional scope (`since`, `last`,
  `batch_id`, `run_ids`), always bounded by `limit` (default 200, max 1000).
  Without a scope it covers only runs since `enabled_at`, so history is never
  processed by accident. The run window bounds every scope, backfills included. `POST .../failure-grouping/preview` reports the
  matched, cached, and uncached counts for a scope with zero model calls.
- **Cache**: `failure_grouping_state.summaries_json` maps a hash of the run's
  evidence to its model-tagged summary and embedding, so unchanged runs on the
  same models are never billed twice; only the naming calls repeat on a full
  refresh. `groups_json` holds the latest result: named groups with member run
  payloads, plus outlier run ids and `outlier_runs` payloads. A per-project
  `threading.Lock` serializes the background ingest against a manual refresh,
  and an atomic slot claim prevents concurrent refreshes.
- **Visibility** (`services/failure_grouping/visibility.py`): a run leaves
  what the map shows when it is older than `window_days` (default 30, counted
  back from now, so the window slides on its own; `0` keeps every run) or
  belongs to a stored resolution. `failure_grouping_state.resolutions_json`
  lists resolutions with their run ids, so they outlive refreshes and
  renames; a group holding a run newer than a resolution of its other runs is
  shown as failed again. `POST .../failure-grouping/resolutions` takes a
  group name, run ids, or both (members only) and costs no model call;
  `DELETE .../resolutions/{id}` reopens one.
- **Auth**: viewers read settings (key redacted to `has_key`), state, and
  previews; members configure settings, start refreshes, and resolve or
  reopen groups.

Routes live in `backend/apo/routes/failure_grouping.py`, the dashboard page is
`/project/{id}/failure-groups`, and the CLI surface is `apo failure-groups
config`, `refresh`, and `show`.

## Self-Hosted Alpha Topology

The supported self-hosted shape for internal alpha is **single-node**: one host
runs a frontend and one backend Control Plane, backed by a database. Task
execution is Source-Owned: Tasks run on the user's machine via `apo task run`
or `apo connect`, so the server never executes Task code. The backend owns API
+ scheduler + durable execution state. Multi-replica backends remain
unsupported. See [`docs/self-hosted-alpha.md`](self-hosted-alpha.md) for the
operator guide.

Operator-visible runtime state is exposed via:

- `GET /health/ready` — Control Plane readiness (database, ArtifactStore, auth
  secret). Task execution is Source-Owned and happens on the user's machine,
  so it is not part of server-side readiness.
- `GET /v1/system/runtime-config` — admin-only descriptor of the running topology (backend URL, frontend URL, database URL, scheduler state, supported topology).

Both are surfaced in the dashboard under **Settings → System → Deployment Topology**. The Compose healthchecks use `/health/ready` instead of the basic liveness probe so a deployed backend is only marked healthy when it can actually serve.

The public Server Profile adds Caddy as the only internet-facing service. Caddy
terminates HTTPS and forwards every request to the frontend; browser API calls
use the same-origin `/backend-proxy/*` bridge, the canonical public OTLP route
`/api/public/otel/v1/traces` and the CLI's `/v1/*` + `/auth/*` routes are
rewritten by Next.js to the backend. The ingress owns transport, not identity
: admission shells render Apo's own login/join UI, and every
protected route is guarded by Apo's session/API-key authentication and Project
authorization — there is no installation-wide ingress password.
Frontend and backend diagnostic ports bind to `127.0.0.1`, and the database is
never published publicly. Caddy is a replaceable reference ingress: an existing
TLS proxy may forward the same public origin to the frontend without changing
the application contract. Because direct-VPS and tunnel modes share one
Caddyfile, both profiles supply a reserved `.invalid` docs hostname when the
optional public-docs overlay is absent; an empty hostname would make Caddy
interpret the docs block as a second global-options block and fail startup.

### Public Documentation Boundary

The project's public documentation (`docs.test-apo.online`) is served from the
same VPS as the application, but as a **separate, static, secret-free service** —
not an application feature and not part of every self-host installation. It is
an optional overlay (`docker-compose.public-docs.yml`) selected only by the
project operator's tunnel deployment.

- **Physical co-location, logical separation**: the docs container shares the
  host and the Cloudflare Tunnel, but has no repository mount, no `.env`, no
  Apo credential, no database access, no host port, and a read-only filesystem
  with all capabilities dropped. It contains only the built Astro output.
- **Host-terminal routing**: Caddy routes every request whose `Host` is the docs
  hostname to the docs container and stops. Docs-host requests can never reach
  the backend, OTLP, or readiness paths. The application hostname delegates
  identity entirely to Apo's application authentication — the
  ingress carries no Basic Auth gate of its own.
- **Agent-readable first-class**: `/start.md` and every `*.md` route are
  published and tested, not incidental Astro output. The landing-page Copy
  Prompt always names the canonical live origin.
- **Publication gate**: the docs build fails CI on drift — a stale `apo.dev`
  reference, a broken same-origin link, a missing schema artifact, or a
  Copy Prompt/origin disagreement.
