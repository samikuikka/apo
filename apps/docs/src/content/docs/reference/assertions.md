---
title: Assertions API
description: "The t.* assertion methods and matcher helpers, every method, every signature, one quick-reference table."
---

Every test receives `t` (the assertion surface) and `ctx` (with `deliverables`). This page is the complete method reference, every method has its own heading, so jump via the right-side contents. For *how tests work* conceptually, see [Tests](/concepts/tests/).

```typescript title="my-task.eval.ts"
test("my-check", (t, { deliverables }) => {
  t.calledTool("read_file");
  t.check(deliverables.answer, includes("correct"));
});
```

## Trace assertions

These read the run's trace, what the agent *did*. Fast, deterministic, free.

| Method | Asserts |
|---|---|
| [`t.calledTool(name, opts?)`](#tcalledtoolname-opts) | A matching tool was called. `{ count }` for an exact count. |
| [`t.notCalledTool(name, opts?)`](#tnotcalledtoolname-opts) | No tool call matched the name and field constraints. |
| [`t.toolOrder(names)`](#ttoolordernames) | The named tools appear, in this order (subsequence). |
| [`t.usedNoTools()`](#tusednotools) | No tool calls happened at all. |
| [`t.maxToolCalls(n)`](#tmaxtoolcallsn) | At most `n` tool calls, anti-flail. |
| [`t.maxToolCallsPer(limit, name, key, opts?)`](#tmaxtoolcallsperlimit-name-key-opts) | At most `limit` matching tool calls per key, anti-duplication. |
| [`t.everyToolCall(name, predicate, opts?)`](#teverytoolcallname-predicate-opts) | Every matching tool call satisfies the predicate. |
| [`t.noFailedActions()`](#tnofailedactions) | No tool or subagent call reported an error, anti-flail. |
| [`t.loadedSkill(skill)`](#tloadedskillskill) | A skill was loaded. |
| [`t.calledSubagent(agent)`](#tcalledsubagentagent) | A subagent delegation happened. |
| [`t.messageIncludes(token)`](#tmessageincludestoken) | The agent's reply contains a substring or matches the RegExp. |
| [`t.maxTurns(n)`](#tmaxturnsn) | The run took at most `n` turns, anti-flail. |
| [`t.maxDurationMs(n, opts?)`](#tmaxdurationmsn-opts) | The run took at most `n` milliseconds (`{ turn }` scopes one turn), anti-flail. |
| [`t.maxTokens(n, opts?)`](#tmaxtokensn-opts) | At most `n` tokens of the given kind were spent. |
| [`t.minTokens(n, opts?)`](#tmintokensn-opts) | At least `n` tokens were spent — the run did real work. |
| [`t.steerDelivered(n)`](#tsteerdeliveredn) | Steer n was delivered and consumed by a later model call. |
| [`t.afterSteer(n, fn)`](#taftersteern-fn) | Scope assertions to what the agent did after steer n. |
| [`t.assert(label, predicate)`](#tassertlabel-predicate) | Escape hatch: a named predicate over the full normalized run. |

### `t.calledTool(name, opts?)`

- **Signature:** `(name: NameMatcher, opts?: ToolCallOptions) → void`
- **Asserts:** a matching tool was called. Pass `{ count }` for an exact count.

### `t.notCalledTool(name, opts?)`

- **Signature:** `(name: NameMatcher, opts?: Omit<ToolCallOptions, "count">) → void`
- **Asserts:** no tool call matched the name and field constraints. (`count` is not accepted, meaningless for a negative assertion.)

### `t.toolOrder(names)`

- **Signature:** `(names: string[]) → void`
- **Asserts:** the named tools appear, in this order (as a subsequence).

### `t.usedNoTools()`

- **Signature:** `() → void`
- **Asserts:** no tool calls happened at all.

### `t.maxToolCalls(n)`

- **Signature:** `(n: number) → void`
- **Asserts:** at most `n` tool calls, anti-flail.

### `t.maxToolCallsPer(limit, name, key, opts?)`

- **Signature:** `(limit: number, name: NameMatcher, key: (call: TraceToolCall) => string | number | undefined, opts?: { keyLabel?: string }) → void`
- **Asserts:** at most `limit` calls of the matching tool *per key* the `key` function derives from each call, e.g. one `read_file` per file, one refund per order. A total-count bound cannot see one entity being hit repeatedly while the overall count stays plausible.
- **Fails closed** when a matching call yields no key: an unkeyable call records a failure instead of being skipped, because the calls the key function cannot read may be exactly the duplicating ones.
- `{ keyLabel }` names the grouping in failure messages ("per path"), so a failure reads like the domain rule.
- Keys are grouped by string form: a numeric `1` and a `"1"` land in the same group. For an upper bound this is the safe direction, merged groups only inflate counts.

### `t.everyToolCall(name, predicate, opts?)`

- **Signature:** `(name: NameMatcher, predicate: (call: TraceToolCall) => boolean, opts?: { label?: string }) → void`
- **Asserts:** every matching tool call satisfies `predicate`: the right action with the right values, checked per call. `calledTool`'s `{ input }` option only filters which calls match; this requires each matching call's values to hold.
- **Fails closed** on zero matching calls: "every call satisfies P" is vacuously true over no calls, and a verdict built on evidence that does not exist is not a pass. Pair it with `t.calledTool` when zero calls is acceptable.
- The predicate runs once per call, synchronously; a throw surfaces as a check error, never a pass.

### `t.noFailedActions()`

- **Signature:** `() → void`
- **Asserts:** no tool or subagent call reported an error, anti-flail.

### `t.retrieved(document, opts?)`

- **Signature:** `(document: DocumentMatcher, opts?: { topK?: number; query?: string }) → void`
- **Asserts:** a retrieval returned a matching document, optionally within the retrieval's first `topK` results and only for retrievals whose query contains `query`.

Context recall as a test: one committed expectation per assertion, no score and no threshold. A string matcher is a document id, matched exactly or as the parent of a chunk id (`"handbook"` matches `"handbook#p3"`); `{ idPrefix }` and `{ contentIncludes }` cover other chunk-id schemes and retrievers that report no ids. Produces evidence by wrapping your retrieval in `trace.traceRetriever(query, fn)` inside the adapter (see [tracing integrations](/reference/tracing-integrations/)); the fn should return `{ documents: [{ id, score, content }] }` or a bare array.

### `t.maxRetrievals(n)`

- **Signature:** `(n: number) → void`
- **Asserts:** at most `n` retrievals ran, anti-flail. Counts retrievals even when their document lists were unrecognized.

### `t.loadedSkill(skill)`

- **Signature:** `(skill: string) → void`
- **Asserts:** a skill was loaded.

Matches the name of a `SKILL` observation. Produce one by marking the span that reads `<skill>/SKILL.md` with `apo.observation.type: "SKILL"` and `apo.skill.name: "<skill>"` (see [tracing reference](/reference/tracing/#skill-observations)). When the trace carries no `SKILL` observation at all, the verdict is `unsupported`, check the trace's evidence capabilities (`apo traces show <id>` header) to see whether `skills` is available.

### `t.calledSubagent(agent)`

- **Signature:** `(agent: string) → void`
- **Asserts:** a subagent delegation happened.

### `t.messageIncludes(token)`

- **Signature:** `(token: string | RegExp) → void`
- **Asserts:** the agent's reply contains a substring or matches the RegExp.

### `t.maxTurns(n)`

- **Signature:** `(n: number) → void`
- **Asserts:** the run took at most `n` turns, anti-flail.

### `t.maxDurationMs(n, opts?)`

- **Signature:** `(n: number, opts?: { turn?: number }) → void`
- **Asserts:** the run took at most `n` milliseconds, anti-flail. `{ turn }` bounds that one scripted turn instead of the whole run, like `t.maxTokens`.

### `t.maxTokens(n, opts?)`

- **Signature:** `(n: number, opts?: { kind?: "input" | "output" | "total"; turn?: number }) → void`
- **Asserts:** the agent under test spent at most `n` tokens of the given kind (default `total`). `{ turn }` scopes to one scripted turn. Judge and evaluation-phase spend is never counted — only the agent's own calls inside the turn spans.

### `t.minTokens(n, opts?)`

- **Signature:** `(n: number, opts?: { kind?: "input" | "output" | "total"; turn?: number }) → void`
- **Asserts:** at least `n` tokens were spent — the run did real work rather than answering from nothing. The counterpart to `t.maxTokens` for catching runs that skipped the work entirely.

### `t.steerDelivered(n)`

- **Signature:** `(n: number) → void`
- **Asserts:** steer n was delivered **and consumed**: at least one generation observation started after the steer's `task.steer` event. This is the check that catches the silent drop — a harness that accepted the message while no model call ever saw it.

Fails closed on every gap: no steering evidence in the trace at all, no steer with that number, the steer recorded `undelivered` or `error` (with its reason), or no post-steer generation. See [Steer a running agent](/guides/steer-a-running-agent/).

### `t.afterSteer(n, fn)`

- **Signature:** `(n: number, fn: (t: TestContext) => void) → void`
- **Asserts:** nothing by itself — it scopes. `fn` receives a full `t` whose trace view is the **post-steer window**: the first generation that consumed the steer through run end. Every method works unchanged inside; a `t2.calledTool("read_file")` counts only tool calls after the steer landed.

```typescript
test("reacted-to-correction", (t) => {
  t.afterSteer(1, (t2) => {
    t2.messageIncludes(/cancelled/i);   // the reply talks about the correction
    t2.maxToolCalls(12);                // …without thrashing
  });
});
```

An undelivered steer yields an empty window: evidence-demanding assertions inside fail, but ceiling-only assertions would pass vacuously — pair `t.afterSteer` with `t.steerDelivered` in the same task.

### `t.not.<assertion>()`

- **Signature:** `t.not.retrieved(...)`, `t.not.calledTool(...)`, `t.not.toolOrder(...)`, `t.not.loadedSkill(...)`, `t.not.calledSubagent(...)`, `t.not.messageIncludes(...)`, `t.not.check(...)`
- **Asserts:** the negatable assertion does not hold. `t.not.retrieved({ idPrefix: "acme-" })` passes when no other tenant's document was retrieved.

The flip applies to verdicts only. An `unsupported` or `error` outcome stays as it is, so missing evidence can never become a pass by negation: with no retrieval evidence at all, `t.not.retrieved(...)` records `unsupported`, it does not pass. Judged checks (`t.judge`, `t.semantic`, `t.agent`) and budgets are not negatable; judged checks carry their own polarity through `{ expect: "fail" }`.

### `t.assert(label, predicate)`

- **Signature:** `(label: string, predicate: (view: TraceView) => boolean) → void`
- **Asserts:** escape hatch, a named predicate over the run's trace projection view (`TraceView`). This is the same read-model the other `t.*` methods query, built from the run's projection snapshot.

## Name and option types

### `NameMatcher`

A tool or agent name can be matched three ways:

```typescript
type NameMatcher = string | RegExp | ((name: string) => boolean);
```

### `ToolCallOptions`

Constrain a `calledTool` / `notCalledTool` match by recorded fields:

```typescript
type ToolCallOptions = {
  count?: number;                    // exact call count
  input?: ValueMatcher<unknown>;     // match the tool's input
  output?: ValueMatcher<unknown>;    // match the tool's output
  status?: "ok" | "error";          // match the call status
};
```

### `DocumentMatcher`

Which retrieved document a `t.retrieved` assertion looks for:

```typescript
type DocumentMatcher =
  | string                // document id, exact or the parent of a chunk id ("handbook" matches "handbook#p3")
  | { id: string }        // document id, exact only
  | { idPrefix: string }  // document id starts with this (other chunk-id schemes)
  | { contentIncludes: string }; // retrieved text contains this (retrievers without ids)
```

## Value assertions

These read what the agent *produced*.

### `t.check(value, matcher, label?)`

- **Signature:** `(value: unknown, matcher: Matcher, label?: string) → void`
- **Asserts:** `value` passes the [matcher](#matchers).

```typescript
t.check(deliverables.parties, matches(partiesSchema));
t.check(deliverables.answer, includes("acme-corp"), "answer names acme");
```

### `t.judge(value, instruction, opts?)`, async

- **Signature:** `(value: unknown | unknown[], instruction: string, opts?: { label?: string; judge?: Partial<JudgeConfig>; secondJudgeValue?: unknown | unknown[]; expect?: "pass" | "fail" }) → Promise<void>`
- **Asserts:** the configured judge model grades `value` against `instruction` (a natural-language rubric). **Must be awaited**: the check function must be `async`. A single completion with no tools — a rubric that hinges on arithmetic (recomputing percentages, deltas) belongs to [`t.agent`](#t-agentinstruction-opts-async), whose judge can call the `compute` tool for exact values.

```typescript title="my-task.eval.ts"
test("answer-is-correct", async (t, { deliverables }) => {
  await t.judge(
    deliverables.answer,
    "PASS when the answer is accurate, cites the source, and adds nothing false.",
  );
});
```

Records a single assertion tagged `evaluator_type: "llm"` with the judge's model, prompt, response, tokens, and latency attached, inspectable in the breakdown, not an opaque score. `value` accepts a single value or an array (the judge sees all of it). `opts.secondJudgeValue` hands the [second judge](/concepts/tests/#the-second-judge) a smaller view when the full value exceeds its context — the primary judge still sees all of `value`, so other criteria that need the complete deliverable are unaffected.

:::tip[Facts are `t.check`, taste is `t.judge`]
A purely factual criterion ("every `Finland` was replaced by `Sweden`", "the JSON has these keys", "the answer contains `acme-corp`") is cheaper and more reliable as a code matcher (`t.check` with `includes` / `matches` / `equals`). Reserve `t.judge` for taste, scoping, and quality. And when you do judge, pass only what the criterion actually grades, handing the judge both before *and* after text invites before/after confusion.
:::

#### Overriding the judge model per call

apo's only built-in judge fallback is deliberately cheap (`deepseek/deepseek-v4.1-flash` in the packaged task runtime; local runs use the model you configured): stronger models are always opt-in, never a surprise (see [Cost-aware defaults](/self-hosting/configuration/#cost-aware-defaults)). `opts.judge` is the most surgical opt-in: it overrides the run's judge config for **this call only**, merging field-by-field, use it to escalate one finicky criterion without switching the whole run onto an expensive model.

```typescript title="my-task.eval.ts"
test("answer-quality", async (t, { deliverables }) => {
  // Easy criteria stay on the run's cheap default judge.
  await t.judge(deliverables.summary, "PASS when it's a single paragraph.");

  // The subtle one escalates to a stronger model, just for this call.
  await t.judge(
    deliverables.analysis,
    "PASS when the reasoning is sound and no claim is fabricated.",
    { judge: { model: "anthropic/claude-sonnet-4.5" } },
  );
});
```

Absent fields inherit from the run's judge config (`runTask({ judge })`, or a task-level `judge` layer), whose env defaults depend on the runner: `OPENROUTER_MODEL` / `OPENAI_MODEL` / `ANTHROPIC_MODEL` for local runs (`apo task run`, `apo connect`), `AGENT_TASK_JUDGE_MODEL` for backend-spawned runs. So `{ model }` alone is usually enough, `baseURL` and `apiKey` flow through unchanged. The call switches to the Anthropic Messages wire — authenticated with `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` — when the `baseURL` sits on `api.anthropic.com`, or when a bare `claude-*` model id is set with no `baseURL` at all: an explicit `baseURL` wins, so a `claude-*` override on an OpenAI-compatible gateway keeps that gateway's wire instead of sending `/v1/messages` to a host that does not serve it. OpenRouter-qualified ids (`anthropic/claude-…`, like the Sonnet escalation above) never switch — they ride the OpenAI-compatible wire through OpenRouter. `provider: "anthropic"` in the judge config forces the Anthropic wire regardless. The overridden model is stamped on the assertion metadata and shown in the dashboard breakdown.

#### Ground-truth polarity: `{ expect }`

By default a check's outcome *is* the judge's verdict — which makes a case whose correct verdict is FAIL inexpressible: a fabricated figure, a claim the trace contradicts, could only ever look like a failing check, so "the judge got it right" is invisible in the run. `{ expect }` pins the author's ground truth:

```typescript title="my-task.eval.ts"
test("catches-fabricated-figures", async (t) => {
  await t.agent(
    "PASS only if every figure in the report is supported by the work log.",
    { expect: "fail" }, // the deliverable is known-bad: passing means the judge caught it
  );
});
```

```bash title="terminal"
apo task run jq-contradicted-figures

→ PASS jq-contradicted-figures
  Checks:
    PASS figures-supported
```

The judge never sees the expectation — the instruction reaches the session unchanged and it investigates and verdicts independently. What changes is the recorded outcome: the check passes only when the verdict matches the ground truth, and a disagreement records a failure whose reasoning names both sides (`judge PASSed where ground truth is FAIL — judge reasoning: …`). This is how apo tests its own judge: the `judge-quality` battery in the example service runs stub-agent cases with verdicts fixed by construction, and a passing run there means *judge agreed with ground truth*, never that the deliverable was good.

#### Timeouts

The judge call streams, and apo judges liveness by its `data:` chunks — a reasoning model's streamed thinking counts — not by the clock alone:

| Bound | Default | Ends the attempt when |
|---|---|---|
| First data (`APO_JUDGE_TIMEOUT_MS`) | 300 s | no `data:` chunk has arrived yet. Keepalive comments don't count: a gateway sends them in front of a dead provider too. |
| Idle | 90 s | data had been streaming and stopped. |
| Runaway (`APO_JUDGE_MAX_DURATION_MS`) | 20 min | the call, retry included, is still running. |
| Reasoning loop | — | the streamed reasoning (or reply) has degenerated into repetition: one short unit repeated 100+ times over 1,000+ letters (`Hmm. Hmm. Hmm. …`), a reasoning window of 3,000 letters with under 10% distinct 24-grams, or a window of 5,000 letters that is 95%+ a replay of the judge's own earlier reasoning (an indecision cycle: "FAIL. Final. Hmm, but let me reconsider…" over and over). |

A judge that keeps streaming its reasoning is never cut by the first-data bound, however long it thinks. A stalled or never-started attempt is retried once while the runaway budget allows; the runaway bound is not retried. A call that ends on any bound records no verdict, not a FAIL.

The loop bound exists because a reasoning model that cannot decide sometimes argues back and forth and then repeats one word until its output cap — still streaming, so no time bound notices before the runaway bound, and every judge call queued behind it waits. The loop is a random draw, so the cut attempt is retried once with the same prompt; a retry that loops too records a judge error whose reason starts with `Judge reasoning loop`, which `apo runs rejudge` can redo. Judge metadata counts the cut attempts (`reasoning_loops`), including on a call whose retry gave a verdict. The thresholds are deliberately loose: healthy reasoning that says "Hmm" a few dozen times in a row, tables and quoted JSON are not cut. `APO_JUDGE_LOOP_GUARD=0` turns the bound off.

#### Temperature

A `t.judge` request is sent at temperature 0 unless something sets it, most specific first:

| Where | Example |
|---|---|
| Per call | `t.judge(value, instruction, { judge: { temperature: 0.6 } })` |
| Task or run judge config | `task("review", { judge: { temperature: 0.6 }, … })` |
| Environment | `APO_JUDGE_TEMPERATURE=0.6` |

`"off"` in any of the three places (`temperature: "off"`, `APO_JUDGE_TEMPERATURE=off`) sends no `temperature` at all. Use it for a judge model whose API rejects the parameter: Anthropic's Claude 5.5 models answer 400 "`temperature` is deprecated for this model", which otherwise shows as no verdict on every check. With `"off"` the judge metadata records no temperature, and `t.agent` sessions send none either.

A value outside the wire's accepted range records a judge error on the check, before any request is made (the second judge and cascade mode included): 0 to 2 on the OpenAI-compatible wire, 0 to 1 on the Anthropic Messages wire, whose API rejects anything above 1. The temperature used is recorded on each check's judge metadata. It applies to `t.judge` only; `t.agent` sessions stay at 0.

Some reasoning models recommend against greedy decoding: DeepSeek's guidance for its reasoning models is 0.5–0.7 (0.6) to avoid endless repetition. That only takes effect through endpoints that pass `temperature` on to the model (OpenRouter and Fireworks do; DeepSeek's own API ignores it for its reasoner). Verdicts at a non-zero temperature vary more between draws, so compare runs judged at the same setting.

#### Concurrency and the prompt cache

Every `t.judge` call on the same deliverable shares a long prefix (briefing + deliverable), and a provider can serve that prefix from its cache only after one request has written it. So the first call for a prefix runs alone; once it settles, the rest dispatch up to `APO_JUDGE_CONCURRENCY` at a time. Calls on different deliverables never wait on each other.

The default is 1: same-prefix calls run one after another, which gives the best cache hit rate and the longest wall time. Raising it trades some cache hits for speed. How much parallel load one cache key tolerates depends on the provider and your account's rate limits, so concurrency is an operator setting rather than a higher default.

Measured on deepseek-v4.1-flash via Fireworks, with 50 criteria on a ~7k-token deliverable and two runs per setting:

| `APO_JUDGE_CONCURRENCY` | Wall time | Calls that missed the cache |
|---|---:|---:|
| 1 | 212–255 s | 0–1 |
| 2 | ~115 s | 0–1 |
| 4 | 65–80 s | 0 |
| 8 | 53–56 s | 3–5 |

Verdicts matched across settings. Fireworks keeps its cache per replica, and past a few concurrent calls on one cache key some land on a replica without it.

#### Response-contract order: reasoning-first

The judge prompt asks for the reasoning before the verdict (`{"reasoning": ..., "pass": ...}`) so the model argues from the evidence before committing to `pass`. The legacy order (`{"pass": ..., "reasoning": ...}`) had the model commit first and then justify a decision already made: on a degenerate deliverable (an agent that admitted it never read the file it was graded on), the legacy contract passed it 3/3 with the one-word reasoning `"passed"`. Reasoning-first failed it, with the correct reasoning. That measurement (every judged run on a live stack, 14 criteria × 3 samples per arm, zero flips on sound deliverables) is why reasoning-first is the default, not an option (issue #163).

`APO_JUDGE_VERDICT_FIRST=1` (or `true`) elicits the legacy arm for A/B measurement. Process-wide by design, there is deliberately no per-task or per-call knob. Judge metadata records which contract was used (`contract: "verdict-first" | "reasoning-first"`), and the parser accepts either key order regardless, so existing judgments stay readable. To measure on a fixed deliverable set:

```bash
apo runs rejudge <run-id> --samples 3 --label reasoning-first
APO_JUDGE_VERDICT_FIRST=1 apo runs rejudge <run-id> --samples 3 --label verdict-first
apo runs judgments <run-id>   # compare per-criterion flips between the labels
```

:::note[Comparing scores across the flip]
Judgments elicited before the default flip carry `contract: "verdict-first"`. When comparing scores across that boundary, group on `judge.contract`, not on time.
:::

The repo ships a probe task for this (`apps/example-service/e2e/agent-task-demo/tasks/judge-flip-probe`, a stub agent returning one fixed memo, ten calibrated criteria); on `google/gemini-2.5-flash-lite` it measured zero flips across 10 criteria × 3 samples per arm.

### `t.semantic(value, reference, opts)`, async

- **Signature:** `(value: unknown, reference: string, opts: { threshold: number; label?: string; embedding?: Partial<EmbeddingConfig> }) → Promise<void>`
- **Asserts:** the cosine similarity between `value` and `reference`, under the configured embedding model, is ≥ `threshold`. **Must be awaited**: the check function must be `async`. Deterministic under a pinned config and near-free — the middle leg between the matchers and `t.judge`: exact matchers can't tolerate a paraphrase, a judge costs tokens and can flip between runs, embedding similarity is a number that lands the same way every time.

```typescript title="my-task.eval.ts"
test("answer-approximately-right", async (t, { deliverables }) => {
  await t.semantic(
    deliverables.answer,
    "The refund policy allows returns within 30 days of purchase.",
    { threshold: 0.75 },
  );
});
```

Every verdict records the raw score to 4 decimals — on passes too, so drift is visible before it becomes a failure — plus a settings signature like `openai/text-embedding-3-small:1536d:cosine:apo-v1`: everything that can move the number. Similarity numbers from different signatures are not comparable.

**The threshold is required and has no default**, because cosine scales are model-bound: 0.3 is a staff-endorsed paraphrase bar for `text-embedding-3-large` while 0.79 played that role for the older `ada-002`. Calibrate with a handful of labeled pass/fail pairs: embed both sides, sort by score, and pick the separation point. A score within 0.02 of the threshold is flagged `marginal` — one model update away from flipping.

Similarity is not correctness: embedding models can't tell `INV-1042` from `INV-1043`. Field-level facts belong in `t.check` with an exact matcher; semantic similarity grades "did it say approximately the right thing". Config resolution mirrors the judge — `runTask({ embedding })`, a task-level `embedding` layer, `opts.embedding` per call — against any OpenAI-compatible `/embeddings` endpoint (OpenRouter, OpenAI, local Ollama/vLLM/LM Studio via `baseURL`). For embedders that don't speak that wire (Cohere, Voyage), `runTask({ embedding: { embed: async (texts) => … } })` brings any function. Unconfigured, a `t.semantic` call records a setup error with the env guidance, never a vacuous pass.

On traced runs the embeddings call appears as an `EMBEDDING` observation in the trace, and the similarity lands as a numeric `semantic_similarity` score on the run.

### `t.agent(instruction, opts?)`, async

- **Signature:** `(instruction: string, opts?: AgentJudgeOptions) → Promise<void>`
- **Asserts:** an agentic judge — a tool-using LLM session — investigates the run's own evidence with read-only tools, then verdicts via `finish_verdict` (whose reasoning must cite the evidence it relied on). **Must be awaited**: the check function must be `async`. For when to reach for this over `t.judge`, see [Tests → The agentic judge](/concepts/tests/#the-agentic-judge).

```typescript title="my-task.eval.ts"
test("claims-are-grounded", async (t) => {
  await t.agent(
    "PASS when every claim in the memorandum is supported by the source documents. Read the deliverables, search them for the cited figures, and check the trace for what the agent actually read.",
  );
});
```

Records a single assertion tagged `evaluator_type: "agent"` with the session transcript (a content-hashed manifest of what was read, not a copy) attached. Unlike `t.judge`, you state a rubric and the judge gathers its own evidence; `opts.exhibits` optionally pre-stages values into turn 0 the way `t.judge` values are staged.

The session's tool surface:

| Tool | Serves |
|---|---|
| `read_deliverable` | One deliverable by name, paginated (offset/limit, max 12,000 bytes per call) |
| `search_deliverable` | Regex search over one deliverable — up to 8 matches with surrounding context, cheaper than reading end to end |
| `compute` | Exact arithmetic: an expression in (`+ - * / % ^`, parens, `round`, `min`, `ln`, … — no code execution), a value out — for recomputing percentages and deltas so near-miss figures (`+3.5%` stated, `+3.40%` actual) can't slide by in-head math |
| `get_trace` | The run's execution trace (tool calls, turns, final reply); answers `unsupported` honestly when trace evidence is missing |
| `list_runs` / `get_run` | This task's prior runs and their full check reports, human corrections included — frozen once per evaluation; present when the run is recorded against a backend |
| `get_task_definition` | The task's id, description, and deliverable names |
| `finish_verdict` | The only exit besides the budget — ends the session with the verdict |

Options: `opts.budget` overrides each ceiling (defaults: 12 turns, 24 tool calls, 300 s wall clock, 2 MiB total read); `opts.tools: { trace: false }` drops `get_trace` (deliverables are always readable); `opts.judge` overrides the judge model for this call only, merging field-by-field like `t.judge`; `opts.label` names the assertion in the breakdown; `opts.expect` pins the ground-truth verdict — [ground-truth polarity](#ground-truth-polarity-expect) works identically here.

The session is fail-closed: one that ends without a verdict records a **failure** with its explanation — `budget exhausted after N steps; last tool: …` — never a silent pass. Without a judge model configured, the check records a setup failure naming the env vars to set (`OPENROUTER_MODEL` + `OPENROUTER_API_KEY`, `OPENAI_MODEL` + `OPENAI_API_KEY`, or `ANTHROPIC_MODEL` + `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`); the model must be tool-calling capable.

#### MCP evidence tools

The judge's tool surface is not closed. `opts.tools.mcp` attaches your own MCP servers, so a rubric can be verified against your systems, not just the run's artifacts:

```typescript title="my-task.eval.ts"
test("deploy-actually-live", async (t) => {
  await t.agent(
    "PASS when the ops tools confirm the service endpoint returns 200 and the reported version matches the deliverable.",
    {
      tools: {
        mcp: [
          {
            name: "ops",
            transport: { type: "http", url: "https://ops.internal/mcp", headers: { Authorization: "Bearer ${OPS_TOKEN}" } },
            tools: ["check_endpoint", "get_version"],   // allowlist
          },
        ],
      },
    },
  );
});
```

Exposed as `mcp__<server>__<tool>` — stable names your trace assertions can also match. Config layers like the judge model: file/env ← `runTask({ judgeTools })` ← task `judgeTools` ← per-call `tools.mcp`, most specific wins. `APO_JUDGE_MCP=/path/to/mcp.json` points at the industry `.mcp.json` shape (`{"mcpServers": {"<name>": {command, args, env} | {url, headers}}}`), so an existing file works as-is.

| Field | Meaning |
|---|---|
| `name` | Unique; prefixes the tool names. |
| `transport` | `{ type: "stdio", command, args?, env? }` or `{ type: "http", url, headers? }`. |
| `tools` / `excludeTools` | Allowlist then denylist of raw server tool names. |
| `timeoutMs` | Per-tool-call timeout (default 30 s; connect gets its own 10 s budget). |

MCP calls draw down the **same session budget** as `read_deliverable` (tool calls, read bytes — one result serves at most 64 KiB to the model; the manifest fingerprints the full payload), and every result lands in the content-hashed evidence manifest like any other read.

:::caution[Trust and secrets]
A stdio server is a process the eval file told apo to spawn — the same trust as any adapter code. Secret-bearing values (`env`, `headers`) expand `${VAR}` from the environment at connect time; an unset variable is a visible load error, and the values themselves never appear in the recorded session. A configured server that fails to connect fails the check closed, naming the server.
:::

### `t.grounded(value, opts?)`, async

- **Signature:** `(value: unknown, opts?: { sources?: "trace" | readonly string[]; label?: string; judge?: Partial<JudgeConfig>; expect?: "pass" | "fail" }) → Promise<void>`
- **Asserts:** every factual claim in `value` is supported by the sources: the groundedness (faithfulness) check for retrieval-augmented answers. A claim that is true in the real world but not stated by the sources still fails; the judge measures the answer against the sources, not against its own knowledge.

`sources` defaults to `"trace"`: the documents this run actually retrieved, read from the retrieval evidence, so the judge sees what the system fed the model rather than a curated context. An array supplies author-written sources instead, which works without any retrieval evidence. A fixed rubric over `t.judge`, so per-call judge overrides, the second judge, and `{ expect: "fail" }` (the judge must catch a known hallucination) all apply. With no retrieval evidence, or with a retrieval whose document list was unrecognized, the outcome is `unsupported` and the judge is never called.

## Matchers

Imported from `@apo-ai/sdk/agent-task` and passed to `t.check(value, matcher)`:

```typescript title="my-task.eval.ts"
import { includes, equals, matches, satisfies, similarity } from "@apo-ai/sdk/agent-task";
```

| Matcher | Signature | Passes when |
|---|---|---|
| `includes` | `(needle: string \| RegExp)` | The value, coerced to string, contains the substring or matches the RegExp. |
| `equals` | `<T>(expected: T)` | Deep structural equality with `expected`. |
| `matches` | `(schema: { safeParse })` | The schema validates the value. Works with Zod, Valibot, anything exposing `safeParse`. |
| `satisfies` | `<T>(predicate: (value: T) => boolean, label: string)` | The custom predicate returns true. `label` is shown in the breakdown. |
| `similarity` | `(expected: string, threshold = 0.8)` | Normalized Levenshtein similarity ≥ `threshold`. |

:::tip[Chain matchers before a judge call]
Chain a fast matcher (`matches(schema)`) before a slow one (`t.judge`) so a schema failure short-circuits before you spend a model call.
:::

## Evidence availability

Every `t.*` assertion is gated by an **evidence capability**: whether the trace projection can actually answer the question. Each capability is `available`, `partial`, or `unavailable`:

| Capability | `available` | `partial` | `unavailable` |
|---|---|---|---|
| Positive (`calledTool`, `everyToolCall`, `loadedSkill`, `calledSubagent`, `messageIncludes`) | normal evaluation | `unsupported` (inconclusive) | `unsupported` |
| Negative / upper-bound (`notCalledTool`, `usedNoTools`, `maxToolCalls`, `maxToolCallsPer`, `maxTurns`, `maxDurationMs`) | normal evaluation | `unsupported` (absence is inconclusive) | `unsupported` |
| `noFailedActions` | normal evaluation | `unsupported` (inconclusive) | `unsupported` |
| `retrieved` | normal evaluation | `unsupported` when an in-scope retrieval returned an unrecognized shape (the match could be hiding there) | `unsupported` |
| `not.retrieved` | normal evaluation | `unsupported` (absence of evidence is not evidence of absence) | `unsupported` |
| `maxRetrievals`, `t.grounded` with `sources: "trace"` | normal evaluation | `maxRetrievals` counts retrievals normally; `t.grounded` is `unsupported` (the source list would be incomplete) | `unsupported` |

When a capability is `partial` or `unavailable`, the assertion immediately records `unsupported` without scanning for matches, a partial projection cannot prove a positive or a negative.

An `unsupported` outcome records `pass: false`, it is never a silent pass. This is why a complete `apo-agent-task-v1` run with zero tools still has `tools = available`: the projection can *prove* `usedNoTools()`, not just fail to find tools.

:::note[One generation per wrapper]
The Vercel AI SDK emits a wrapper span (`ai.generateText` / `ai.streamText`) plus per-step children (`ai.generateText.doGenerate`). apo's translation keeps the wrapper — it carries the complete picture: the final assembled text and the total usage — as the single GENERATION row, and ignores the per-step children. Assertions never see a duplicated per-step row, and `toolOrder` reads the effective call graph.
:::

## See also

- [Tests](/concepts/tests/): the concept: two kinds of test, one shape; how the verdict is computed.
- [Adapter API](/reference/adapter/): where `deliverables` (the values you check) comes from.
- [Task API](/reference/task/): where `test(...)` sits in the `.eval.ts` file.
