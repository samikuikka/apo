/**
 * The assertion surface — `t`. Flat and eve-style: reads the trace (via
 * {@link TraceView}) for behavioural checks and grades explicit values via
 * `t.check`. Everything records (never throws), so a check reports all of its
 * failures, not just the first.
 *
 * Every assertion records structured ``expected`` / ``received`` values so
 * the dashboard can render testing-framework-style failures (Expected /
 * Received) instead of only a prose message.
 */

import {
  TraceView,
  type TokenKind,
  type TraceRetrieval,
  type TraceToolCall,
} from "../trace-projection/view.ts";
import type { TraceProjectionDocument } from "../trace-projection/retrieval.ts";
import type { TraceProjectionCapabilities } from "../trace-projection/types.ts";
import type { AssertionOutcome, SecondJudgeEvidence } from "../run/types.ts";
import type { Recorder } from "./recorder.ts";
import type { Matcher, ValueMatcher } from "./matchers.ts";
import { describeValue, matchValue } from "./matchers.ts";
import {
  callJudge,
  judgeTemperature,
  type JudgeTemperature,
  resolveJudgeWire,
  type JudgeCallContext,
  type JudgePromptBuilder,
} from "./judge.ts";
import {
  cascadeDecides,
  cascadePreflight,
  cascadeVerdict,
  isCascadeActive,
} from "./judge-cascade.ts";
import { createAgentMethod, type AgentEvidence, type AgentJudgeOptions } from "./agent-session.ts";
import { formatAuthorSources, formatTraceSources, GROUNDEDNESS_RUBRIC } from "./grounded.ts";
import type { JudgeToolsConfig } from "./mcp-tools.ts";
import type { EmbeddingTracer, JudgeTracer } from "../tracing.ts";
import { servingHostFromBaseURL } from "../integrations/span-helpers.ts";
import {
  cosineSimilarity,
  createEmbeddingClient,
  embeddingSettingsSignature,
  resolveEmbeddingConfig,
  vectorMagnitude,
  type EmbeddingCallResult,
  type EmbeddingClient,
  type EmbeddingConfig,
  type EmbeddingMetadata,
  type ResolvedEmbeddingProvider,
} from "./embedding.ts";

import { isTraceableSpanId } from "../tracing.ts";

/** A tool/agent name matcher: literal (exact), RegExp, or predicate. */
export type NameMatcher = string | RegExp | ((name: string) => boolean);

/** Options for matching tool calls by count and recorded fields. */
export type ToolCallOptions = {
  count?: number;
  input?: ValueMatcher<unknown>;
  output?: ValueMatcher<unknown>;
  status?: "ok" | "error";
};

/**
 * Options for the per-key tool call bound. `keyLabel` names the grouping in
 * failure messages ("per path", "per order") so a failure reads like the
 * domain rule it encodes, not like an internal key.
 */
export type ToolCallsPerOptions = {
  keyLabel?: string;
};

/**
 * The key a `maxToolCallsPer` bound groups matching calls by. Returning
 * `undefined` means no key could be derived from the call: the assertion
 * fails closed on that instead of skipping the call, because a bound that
 * silently ignores the calls it cannot key is vacuous. Keys are grouped by
 * string form, so a numeric `1` and a `"1"` land in the same group; for an
 * upper bound that is the safe direction, merged groups only inflate counts.
 */
export type ToolCallKey = (call: TraceToolCall) => string | number | undefined;

/** Scope for duration budgets: the whole run, or one Task Turn (1-based). */
export type DurationBudgetOptions = {
  turn?: number;
};

/**
 * Scope for token budgets. Tokens are the agent's: usage inside `task.turn`
 * spans, summed over every turn or only `turn`. `kind` defaults to `"total"`
 * (input + output).
 */
export type TokenBudgetOptions = {
  turn?: number;
  kind?: TokenKind;
};

/**
 * Which retrieved document a retrieval assertion looks for. A string is a
 * document id, matched exactly or as the parent of a chunk id (`"handbook"`
 * matches `"handbook#p3"`). `idPrefix` covers other chunk-id schemes;
 * `contentIncludes` covers retrievers that report no ids.
 */
export type DocumentMatcher =
  | string
  | { id: string }
  | { idPrefix: string }
  | { contentIncludes: string };

export type RetrievedOptions = {
  /** The match must rank within a retrieval's first `topK` documents (retriever order). */
  topK?: number;
  /** Only retrievals whose query contains this text count. */
  query?: string;
};

export type GroundedOptions = {
  /**
   * What the answer must be grounded in. `"trace"` (the default) is every
   * document this run retrieved; an array is author-supplied source texts.
   */
  sources?: "trace" | readonly string[];
  label?: string;
  /** Per-call judge config override, merged like `t.judge`'s. */
  judge?: Partial<JudgeConfig>;
  /** Ground-truth verdict, like `t.judge`'s: `"fail"` asserts the judge catches a known hallucination. */
  expect?: "pass" | "fail";
};

/**
 * LLM judge model config for `t.judge(...)` calls in checks.ts. Threaded
 * through `runTask({ judge })` from the caller — the runner has no opinion
 * about which model grades a deliverable. A task definition may also set a
 * `judge` layer of its own; see {@link resolveJudgeConfig} for precedence.
 */
export type JudgeConfig = {
  /** Model id, e.g. ``"deepseek/deepseek-v4.1-flash"``. */
  model: string;
  /** Override the OpenRouter/OpenAI-compatible base URL. */
  baseURL?: string;
  /** Override the API key (defaults to env). */
  apiKey?: string;
  /**
   * Force the Anthropic Messages wire (`api.anthropic.com/v1/messages`) for a
   * base URL whose hostname does not identify it — an Anthropic-protocol
   * gateway. Unset = auto-detection (Anthropic host, or a bare `claude-*`
   * model id); see `resolveJudgeWire` in judge.ts.
   */
  provider?: "anthropic";
  /**
   * Build a custom judge briefing from the threaded context (#161). The SDK
   * keeps ownership of the JSON response contract — see
   * {@link JudgePromptBuilder}.
   */
  prompt?: JudgePromptBuilder;
  /**
   * `"cascade"`: the second judge (decision model, `APO_SECOND_JUDGE_MODEL`)
   * answers first and a confident verdict (native confidence ≥ 0.95) stands
   * without calling the primary judge — the cost tier. Unset = the default
   * dual behavior (second judge as parallel, evidence-only shadow).
   */
  mode?: "cascade";
  /**
   * Sampling temperature for `t.judge` requests (not `t.agent`, whose session
   * stays at 0). Unset falls back to `APO_JUDGE_TEMPERATURE`, then `0`. Some
   * reasoning models recommend a non-zero value (DeepSeek: 0.6) to avoid
   * repetition at greedy decoding. Recorded on the check's judge metadata.
   * `"off"` sends no temperature at all, on `t.judge` and `t.agent` alike, for
   * models that reject the parameter (Claude 5.5).
   */
  temperature?: JudgeTemperature;
};

/**
 * What a check knows about its scope when it invokes the judge — the
 * task-level frame threaded from the runner plus the deliverables the check
 * has read so far.
 */
export type JudgeScope = {
  taskId: string;
  taskDescription?: string;
  checkName: string;
  /** Deliverable keys read so far, recorded by the check runner. */
  readDeliverableNames?: () => string[];
};

/**
 * Resolves the judge config for a single ``t.judge`` call by merging
 * field-by-field, most specific layer winning:
 *
 * ``run-level (runTask({ judge })) ← task-level (TaskDefinition.judge) ← per-call (t.judge opts)``
 *
 * Returns ``undefined`` when the result has no model — callers should treat
 * that as "no judge configured" and record the env-setup guidance. (The model
 * is the only required field, so it's the one worth gating on.)
 */
export function resolveJudgeConfig(
  judgeConfig: JudgeConfig | undefined,
  override: Partial<JudgeConfig> | undefined,
): JudgeConfig | undefined {
  const model = override?.model ?? judgeConfig?.model;
  if (!model) return undefined;
  return {
    model,
    baseURL: override?.baseURL ?? judgeConfig?.baseURL,
    apiKey: override?.apiKey ?? judgeConfig?.apiKey,
    provider: override?.provider ?? judgeConfig?.provider,
    prompt: override?.prompt ?? judgeConfig?.prompt,
    mode: override?.mode ?? judgeConfig?.mode,
    temperature: override?.temperature ?? judgeConfig?.temperature,
  };
}

/**
 * The embedding plane threaded into check contexts: the layered provider
 * config, a run-scoped client (one shared vector cache, so a reference
 * reused across checks is embedded once), and the tracer slice for the EMBEDDING
 * observation + score record. Built once per run by the check runner.
 */
export type EmbeddingRuntime = {
  provider?: ResolvedEmbeddingProvider;
  client: EmbeddingClient;
  tracer?: EmbeddingTracer;
};

export interface TestContext {
  // ── trace / "did it run well" ──────────────────────────────────────────
  /** Asserts a matching tool was called. Pass `{ count }` for an exact count. */
  calledTool(name: NameMatcher, opts?: ToolCallOptions): void;
  /** Asserts no tool call matches the supplied name and field constraints. */
  notCalledTool(name: NameMatcher, opts?: Omit<ToolCallOptions, "count">): void;
  /** Asserts the named tools appear, in this order (as a subsequence). */
  toolOrder(names: string[]): void;
  /** Asserts no tool calls happened at all. */
  usedNoTools(): void;
  /** Asserts at most `n` tool calls — anti-flail. */
  maxToolCalls(n: number): void;
  /**
   * Asserts at most `limit` matching tool calls per key (anti-duplication).
   * The key function groups matching calls (e.g. `(call) => call.input.path`),
   * and every group's count must be ≤ limit: one refund per order, one read
   * per file. A total-count bound cannot see one entity being hit repeatedly
   * while the overall count stays plausible. Fails closed when a matching
   * call yields no key (see {@link ToolCallKey}).
   */
  maxToolCallsPer(
    limit: number,
    name: NameMatcher,
    key: ToolCallKey,
    opts?: ToolCallsPerOptions,
  ): void;
  /**
   * Asserts every matching tool call satisfies `predicate`: the right action
   * with the right values, per call. `calledTool`'s `input` option only
   * filters which calls match; this requires each matching call's values to
   * hold. Fails closed on vacuity: zero matching calls is a failure, not a
   * vacuous pass (pair it with `calledTool` when zero calls is acceptable).
   */
  everyToolCall(
    name: NameMatcher,
    predicate: (call: TraceToolCall) => boolean,
    opts?: { label?: string },
  ): void;
  /** Asserts no tool/subagent call reported an error — anti-flail. */
  noFailedActions(): void;
  /**
   * Asserts a retrieval returned a matching document, optionally within its
   * first `topK` and only for retrievals whose query matches. Recall as a
   * test: one committed expectation per assertion, no score.
   */
  retrieved(document: DocumentMatcher, opts?: RetrievedOptions): void;
  /** Asserts at most `n` retrievals ran (anti-flail). */
  maxRetrievals(n: number): void;
  /** Asserts a skill was loaded. */
  loadedSkill(skill: string): void;
  /** Asserts a subagent delegation happened. */
  calledSubagent(agent: string): void;
  /** Asserts the agent's reply contains a substring or RegExp. */
  messageIncludes(token: string | RegExp): void;
  /** Asserts the run took at most `n` turns — anti-flail. */
  maxTurns(n: number): void;
  /**
   * Asserts the run took at most `n` milliseconds — anti-flail. With
   * `{ turn }`, bounds that one Task Turn instead.
   */
  maxDurationMs(n: number, opts?: DurationBudgetOptions): void;
  /** Asserts the agent spent at most `n` tokens (whole run, or `{ turn }`). */
  maxTokens(n: number, opts?: TokenBudgetOptions): void;
  /** Asserts the agent spent at least `n` tokens (whole run, or `{ turn }`). */
  minTokens(n: number, opts?: TokenBudgetOptions): void;
  /** Escape hatch for a named predicate over the complete normalized run. */
  assert(label: string, predicate: (flow: TraceView) => boolean): void;
  /**
   * Negated presence assertions: `t.not.retrieved("acme-payroll")` passes
   * when that document was not retrieved. Missing evidence stays
   * `unsupported`, never a pass. Judged checks are not negatable; they carry
   * their own polarity through `expect: "fail"`.
   */
  readonly not: NotTestContext;

  // ── steering  ────────────────────────────────────────────────
  /**
   * Asserts steer n was delivered AND consumed: at least one generation
   * observation started after the steer's delivery timestamp. Fails closed —
   * a trace with no steering evidence at all is a failure, never a pass.
   */
  steerDelivered(n: number): void;
  /**
   * Scopes trace-based assertions to what the agent did after steer n: the
   * fn receives a TestContext over `view.windowAfterSteer(n)`, and every
   * existing matcher works unchanged inside it. When the steer is missing
   * from the trace, records one failure and skips fn (inner assertions must
   * not run — they would pass vacuously against an empty window).
   */
  afterSteer(n: number, fn: (t: TestContext) => void): void;

  // ── values / deliverables ──────────────────────────────────────────────
  /** Grades any value (a deliverable, parsed JSON, anything) with a matcher. */
  check<T>(value: T, matcher: Matcher<T>, label?: string): void;
  /**
   * LLM-as-judge: asks the configured judge model to grade ``value`` against
   * ``instruction`` (a natural-language rubric). Async — the check function
   * must `await` it. Records a single assertion tagged
   * ``evaluator_type: "llm"`` with judge metadata (model, prompt, response,
   * tokens, latency) attached.
   *
   * ``opts.judge`` overrides the run's judge config **for this call only**,
   * merging field-by-field onto the config threaded in via ``runTask({ judge })``
   * — set ``{ model }`` to escalate a finicky criterion to a stronger model
   * without switching the whole run. Absent fields inherit from the base config.
   *
   * ``opts.secondJudgeValue`` grades a smaller view with the second judge
   * only, when the full value exceeds its context limit: the primary judge
   * still sees all of ``value``, so other criteria that need the complete
   * deliverable are unaffected.
   *
   * ``opts.expect`` pins the ground-truth verdict (``"pass"`` default, or
   * ``"fail"``): the judge still decides independently, but the check passes
   * only when its verdict matches — how a known-bad value yields a passing
   * check exactly when the judge catches it.
   */
  judge(
    values: unknown | unknown[],
    instruction: string,
    opts?: {
      label?: string;
      judge?: Partial<JudgeConfig>;
      /**
       * What the second judge reads instead of ``values`` — e.g. the
       * tracked-changes section of a redline when the whole marked-up
       * document is too large for the second judge's context. Absent,
       * the second judge sees exactly what the primary judge sees.
       */
      secondJudgeValue?: unknown | unknown[];
      /**
       * The ground-truth verdict this check asserts: `"pass"` (default) or
       * `"fail"`. The judge never sees it — the instruction is sent
       * unchanged. The check passes only when the judge's verdict matches
       * the author's ground truth, so a known-bad value becomes a passing
       * check exactly when the judge catches it.
       */
      expect?: "pass" | "fail";
    },
  ): Promise<void>;

  /**
   * Semantic similarity: embeds `value` and `reference` with the configured
   * embedding model (any OpenAI-compatible `/embeddings` endpoint:
   * OpenRouter, OpenAI, local Ollama/vLLM/LM Studio) and records one
   * assertion that passes when their cosine similarity ≥ `threshold`. The
   * call is async, so the check function must `await` it. Deterministic under a pinned config,
   * unlike `t.judge`. A non-string `value` is stringified like `t.check` matchers
   * do; `reference` is the authored text to compare against.
   *
   * The threshold is required and has no default: cosine scales are
   * model-bound (0.3 and 0.79 are both "paraphrase" on different models).
   * Calibrate with a handful of labeled pass/fail pairs before committing to
   * one. Every verdict records the raw score to 4 decimals and a settings
   * signature (`model:1536d:cosine:apo-v1`); similarity numbers from
   * different signatures are not comparable.
   *
   * ``opts.embedding`` overrides the run's embedding config **for this call
   * only**, merging field-by-field like ``t.judge``'s config override.
   */
  semantic(
    value: unknown,
    reference: string,
    opts: {
      /** Pass when cosine(value, reference) ≥ threshold. No default. */
      threshold: number;
      label?: string;
      /** Per-call embedding config override, merged onto the threaded config. */
      embedding?: Partial<EmbeddingConfig>;
    },
  ): Promise<void>;

  /**
   * Agentic judge: a tool-using LLM session that investigates the run's own
   * evidence (deliverables via `read_deliverable`/`search_deliverable`, the
   * trace via `get_trace`) before verdicting with `finish_verdict`. Async —
   * the check function must `await` it. Records a single assertion tagged
   * ``evaluator_type: "agent"`` with the full session transcript attached.
   *
   * Unlike `t.judge`, the author states a rubric and the judge gathers its
   * own evidence; `opts.exhibits` optionally pre-stages values into turn 0.
   * The session is budgeted (defaults: 12 turns / 24 tool calls / 300 s /
   * 2 MiB read) and fail-closed: a session that ends without a verdict is a
   * recorded failure, never a silent pass. Costs more and runs minutes, not
   * seconds — reserve it for rubrics that need investigation.
   *
   * ``opts.expect`` pins the ground-truth verdict (``"pass"`` default, or
   * ``"fail"``): the judge still investigates and decides independently, but
   * the check passes only when its verdict matches.
   */
  agent(instruction: string, opts?: AgentJudgeOptions): Promise<void>;

  /**
   * Groundedness (faithfulness): an LLM judge checks that every factual claim
   * in `value` is supported by the sources, by default the documents this run
   * actually retrieved. A fixed rubric over `t.judge`, so `expect`, judge
   * overrides and the second judge apply. Without retrieval evidence the
   * outcome is `unsupported`, never a verdict on missing sources. Async: the
   * check function must `await` it.
   */
  grounded(value: unknown, opts?: GroundedOptions): Promise<void>;
}

/**
 * The assertions `t.not` negates: presence claims, whose opposite is a clear
 * absence claim. Budgets and the existing negations (`notCalledTool`,
 * `usedNoTools`) already state their opposite directly.
 */
export type NotTestContext = Pick<
  TestContext,
  | "calledTool"
  | "toolOrder"
  | "loadedSkill"
  | "calledSubagent"
  | "messageIncludes"
  | "retrieved"
  | "check"
>;

/**
 * Canonical names of every assertion method on {@link TestContext}.
 *
 * The dashboard keeps its own copy of this list for syntax highlighting,
 * pinned to this array by an equality test, so the two cannot drift apart
 * silently. The literal below is compile-time-checked against
 * ``keyof TestContext``: adding a method to the interface without
 * registering it here is a type error, and vice versa. See
 * ``tests/test-context-methods.test.ts``.
 */
export const TEST_METHOD_NAMES = [
  "calledTool",
  "notCalledTool",
  "toolOrder",
  "usedNoTools",
  "maxToolCalls",
  "maxToolCallsPer",
  "everyToolCall",
  "noFailedActions",
  "retrieved",
  "maxRetrievals",
  "loadedSkill",
  "calledSubagent",
  "messageIncludes",
  "maxTurns",
  "maxDurationMs",
  "maxTokens",
  "minTokens",
  "steerDelivered",
  "afterSteer",
  "assert",
  "not",
  "check",
  "judge",
  "semantic",
  "agent",
  "grounded",
] as const satisfies readonly (keyof TestContext)[];

/**
 * Compile-time exhaustiveness guard: errors if any {@link TestContext} method
 * is missing from {@link TEST_METHOD_NAMES}. A method on the interface with no
 * matching array entry makes the conditional type resolve to the offending
 * key instead of ``never``, which fails to assign to ``TEST_METHOD_NAMES``.
 * Kept out of the public type surface (no export) — it's a build-time check.
 */
type _TestMethodNamesComplete<T = keyof TestContext> =
  Exclude<T, (typeof TEST_METHOD_NAMES)[number]> extends never ? true : never;
const _testMethodNamesComplete: _TestMethodNamesComplete = true;

function describeName(m: NameMatcher): string {
  if (typeof m === "string") return `"${m}"`;
  if (m instanceof RegExp) return m.source;
  return "<predicate>";
}


function matchName(name: string, m: NameMatcher): boolean {
  if (typeof m === "string") return name === m;
  if (m instanceof RegExp) {
    // A /g or /y regex advances lastIndex across the per-call filter,
    // alternately matching, which silently halves counts. Strip the flag so
    // every call is tested from the start.
    if (m.global || m.sticky) {
      return new RegExp(m.source, m.flags.replace(/[gy]/g, "")).test(name);
    }
    return m.test(name);
  }
  return m(name);
}

/**
 * Wrap ``t.judge`` / ``t.agent`` so their promise is registered on the
 * check's recorder. A check that returns without awaiting the call would
 * otherwise end with "no assertions recorded" while its verdict is still in
 * flight — the runner settles tracked promises before collecting results.
 */
function trackPending<T extends (...args: never[]) => Promise<unknown>>(
  rec: Recorder,
  method: T,
): T {
  return ((...args: Parameters<T>) => {
    const promise = method(...args);
    rec.track(promise);
    return promise;
  }) as T;
}

/**
 * The steering assertion pair (`steerDelivered` + `afterSteer`).
 * `makeNested` builds the scoped context for `afterSteer`'s window: the
 * factory passes itself so inner assertions keep its gating behavior.
 */
function createSteerAssertions(
  view: TraceView,
  rec: Recorder,
  makeNested: (window: TraceView) => TestContext,
): Pick<TestContext, "steerDelivered" | "afterSteer"> {
  const findSteer = (n: number, id: string): TraceView["steers"][number] | undefined => {
    const steers = view.steers;
    if (steers.length === 0) {
      rec.record(
        id,
        false,
        "steering evidence unavailable — no task.steer events in this trace",
        { expected: `steer ${n} delivered and consumed`, received: "no steering evidence" },
      );
      return undefined;
    }
    const steer = steers.find((s) => s.number === n);
    if (!steer) {
      rec.record(
        id,
        false,
        `no steer number ${n} in this trace (found: ${steers.map((s) => s.number).join(", ")})`,
        { expected: `steer ${n} exists`, received: steers.map((s) => s.number).join(", ") || "none" },
      );
    }
    return steer;
  };

  return {
    steerDelivered(n) {
      const steer = findSteer(n, `steerDelivered(${n})`);
      if (!steer) return;
      if (steer.status !== "delivered") {
        const why = steer.reason ? ` — ${steer.reason}` : "";
        rec.record(`steerDelivered(${n})`, false, `steer ${n} was ${steer.status}${why}`, {
          expected: "delivered",
          received: steer.status,
        });
        return;
      }
      // "Consumed" = a generation observation ordered after the steer's own
      // observation (startedAt with the tee's span-id tie-break — its ISO
      // timestamps truncate to milliseconds, so the pair can share one).
      const consumed = view.snapshot.observations.some(
        (o) =>
          o.type === "GENERATION" &&
          steer.spanStartedAt != null &&
          o.startedAt != null &&
          (o.startedAt > steer.spanStartedAt ||
            (o.startedAt === steer.spanStartedAt && o.spanId > steer.spanId)),
      );
      rec.record(
        `steerDelivered(${n})`,
        consumed,
        consumed
          ? ""
          : `steer ${n} was delivered but no generation observation started after it — the harness queued the message, no model call demonstrably consumed it`,
        { expected: `≥1 generation after steer ${n}`, received: consumed ? "1+" : "0" },
      );
    },

    afterSteer(n, fn) {
      const steer = findSteer(n, `afterSteer(${n})`);
      if (!steer) return;
      // An undelivered steer yields an empty window: evidence-demanding
      // matchers inside fail, but ceiling-only matchers would pass vacuously
      // — pair afterSteer with t.steerDelivered to close that gap. The fn
      // runs against the windowed view with the SAME recorder, so its
      // assertions land in this check's records.
      fn(makeNested(view.windowAfterSteer(n)));
    },
  };
}

/**
 * The `t.judge` implementation, shared by both test contexts. Records a
 * single LLM assertion (or an explanatory failure when no judge is
 * configured / the provider errors). `judgeScope`, when present, threads
 * the task/check frame into the judge context for prompt builders (#161).
 */
function createJudgeMethod(
  rec: Recorder,
  judgeConfig: JudgeConfig | undefined,
  judgeScope?: JudgeScope,
  judgeTracer?: JudgeTracer,
): TestContext["judge"] {
  return async (values, instruction, opts) => {
    const label = opts?.label ?? "judge";
    // Capture the call site BEFORE any await. After `await callJudge` resumes,
    // V8 reports this caller's frame at an unreliable line (often the
    // statement's closing `});`), which placed the failure marker on the
    // wrong line. Pinning it here lands the marker on `await t.judge(`.
    const location = rec.captureLocation();
    const valueArray = Array.isArray(values) ? values : [values];
    const effective = resolveJudgeConfig(judgeConfig, opts?.judge);
    if (!effective) {
      rec.record(
        label,
        false,
        "No judge model configured. Set one of:\n" +
        "• AGENT_TASK_OPENROUTER_MODEL or OPENROUTER_MODEL + OPENROUTER_API_KEY (OpenRouter, 200+ models, one account)\n" +
        "• OPENAI_MODEL + OPENAI_API_KEY (OpenAI direct)\n" +
        "• ANTHROPIC_MODEL + ANTHROPIC_API_KEY (Anthropic direct, or ANTHROPIC_AUTH_TOKEN for plan credits)\n" +
        "Or pass { judge } to runTask() programmatically.",
        // No judge means no verdict — the same bucket as an unreachable judge.
        { evaluator_type: "llm", location, outcome: "error" },
      );
      return;
    }
    // Before cascade preflight, which can decide a check from the second judge
    // alone: a bad temperature is an error on every check, never a hidden one.
    // The wire sets the accepted range (Anthropic's Messages API caps at 1).
    try {
      judgeTemperature(
        effective.temperature,
        resolveJudgeWire({
          baseURL: effective.baseURL,
          model: effective.model,
          provider: effective.provider,
        }),
      );
    } catch (error) {
      rec.record(label, false, `judge failed: ${error instanceof Error ? error.message : String(error)}`, {
        evaluator_type: "llm",
        expected: instruction,
        received: valueArray.length === 1 ? valueArray[0] : valueArray,
        location,
        outcome: "error",
      });
      return;
    }
    const context = judgeScopeToContext(judgeScope);
    // The judge call's serving host, from the endpoint it actually fetches
    // (issue #307) — OpenRouter and friends are a different host from the
    // model under test and must not blend into it. A gateway that reports
    // who served the call replaces this guess when the span ends.
    const judgeServing = servingHostFromBaseURL(effective.baseURL);

    const secondJudgeValue = opts?.secondJudgeValue;
    // Cascade preflight (opt-in `judge.mode: "cascade"`): the second judge
    // answers first; a confident verdict stands without a primary call and
    // without a judge span — the one decisions call is recorded on the
    // check's judge metadata (model, tokens, cost) rather than projected as
    // a trace generation. Anything else falls through to the primary path
    // carrying the evidence, so cascade mode issues exactly one decisions
    // call per check and can only fail open to the primary judge.
    let prefetchedSecondJudge: SecondJudgeEvidence | undefined;
    if (isCascadeActive(effective)) {
      let preflight: Awaited<ReturnType<typeof cascadePreflight>>;
      try {
        preflight = await cascadePreflight({
          values: valueArray,
          instruction,
          effective,
          ...(context ? { context } : {}),
          ...(secondJudgeValue !== undefined
            ? {
                secondJudgeValue: Array.isArray(secondJudgeValue)
                  ? secondJudgeValue
                  : [secondJudgeValue],
              }
            : {}),
        });
      } catch (error) {
        // Preflight runs the user's prompt builder (fall-through dispatches
        // the primary call), so its failures are judge failures. Recorded
        // with the same shape as the primary path's catch — a check error
        // here would lose the judge-shaped record and the evaluated value.
        rec.record(
          label,
          false,
          `judge failed: ${error instanceof Error ? error.message : String(error)}`,
          {
            evaluator_type: "llm",
            expected: instruction,
            received: valueArray.length === 1 ? valueArray[0] : valueArray,
            location,
            outcome: "error",
          },
        );
        return;
      }
      if (preflight.kind === "ran" && cascadeDecides(preflight.evidence)) {
        const { pass, reasoning, judge } = cascadeVerdict(
          preflight.evidence,
          preflight.parts,
        );
        // Raw verdict + ground-truth polarity, mirroring the dual path
        // below: the recorded pass is agreement under `expect`, not what the
        // deciding judge concluded.
        judge.verdict_pass = pass;
        if (opts?.expect) judge.expected_verdict = opts.expect;
        // Verdict polarity (`expect`) mirrors the primary path: a pinned
        // ground truth scores agreement, not the raw verdict.
        const agreed =
          opts?.expect === undefined ? pass : pass === (opts.expect === "pass");
        const recordedReasoning =
          opts?.expect === undefined || agreed
            ? reasoning
            : `second judge ${pass ? "PASSed" : "FAILed"} where ground truth is ` +
              `${opts.expect.toUpperCase()} — ${reasoning}`;
        rec.record(label, agreed, recordedReasoning, {
          evaluator_type: "llm",
          judge,
          expected: instruction,
          received: valueArray.length === 1 ? valueArray[0] : valueArray,
          location,
        });
        return;
      }
      if (preflight.kind === "ran") prefetchedSecondJudge = preflight.evidence;
    }
    const call = () =>
      callJudge({
        values: valueArray,
        instruction,
        model: effective.model,
        baseURL: effective.baseURL,
        apiKey: effective.apiKey,
        provider: effective.provider,
        prompt: effective.prompt,
        ...(effective.temperature !== undefined ? { temperature: effective.temperature } : {}),
        ...(context ? { context } : {}),
        ...(prefetchedSecondJudge ? { prefetchedSecondJudge } : {}),
        ...(secondJudgeValue !== undefined
          ? {
              secondJudgeValue: Array.isArray(secondJudgeValue)
                ? secondJudgeValue
                : [secondJudgeValue],
            }
          : {}),
      });
    // The span the trace context opens around this call (issue #288) —
    // captured so the recorded judge metadata can deep-link into the
    // judge's span in the trace view. Stays undefined for untraced runs.
    let judgeSpanId: string | undefined;
    const traced: Promise<Awaited<ReturnType<typeof callJudge>>> = judgeTracer
      ? judgeTracer.step(
          {
            step_name: `judge:${judgeScope?.checkName ?? label}`,
            // A single-shot judge call is an LLM generation — project it
            // with the same observation semantics as the main agent's.
            observation_type: "GENERATION",
            // The span carries the model + tokens so the backend prices the
            // judge call and trace rollups count its spend (issue #288).
            model: effective.model,
            ...judgeServing,
            ...(judgeServing.provider ? { api_provider: judgeServing.provider } : {}),
            input: { model: effective.model, instruction },
            summarize: (r: unknown) => {
              const res = r as { pass?: boolean; reasoning?: string; unavailable?: boolean };
              return {
                text: res?.reasoning?.slice(0, 2000) ?? "",
                verdict: {
                  reasoning: res?.reasoning?.slice(0, 2000) ?? null,
                  pass: res?.pass ?? null,
                  // A judge that gave no verdict still reports pass: false;
                  // the outcome tells a trace reader it is not a "no".
                  ...(res?.unavailable ? { outcome: "error" } : {}),
                },
              };
            },
            usage: (r: unknown) => {
              const serving = (
                r as { serving?: { provider?: string; host?: string; route?: string } }
              )?.serving;
              const judgeMeta = (
                r as {
                  judge?: {
                    tokens?: {
                      input?: number;
                      output?: number;
                      cache_read?: number;
                      cache_creation?: number;
                    };
                    served_model?: string;
                  };
                }
              )?.judge;
              const tokens = judgeMeta?.tokens;
              return {
                ...(tokens
                  ? {
                      prompt_tokens: tokens.input,
                      completion_tokens: tokens.output,
                      // Without these the backend prices every cached
                      // prefix read at the full input rate.
                      ...(tokens.cache_read !== undefined
                        ? { cache_read_tokens: tokens.cache_read }
                        : {}),
                      ...(tokens.cache_creation !== undefined
                        ? { cache_creation_tokens: tokens.cache_creation }
                        : {}),
                    }
                  : {}),
                // The model that actually judged — a gateway fallback
                // diverges from the requested judge model.
                ...(judgeMeta?.served_model
                  ? { served_model: judgeMeta.served_model }
                  : {}),
                ...(serving?.provider
                  ? { provider: serving.provider, api_provider: serving.provider }
                  : {}),
                ...(serving?.host ? { serving_host: serving.host } : {}),
                ...(serving?.route ? { route: serving.route } : {}),
              };
            },
          },
          async (spanId: string) => {
            judgeSpanId = spanId;
            return call();
          },
        )
      : call();
    try {
      const { pass, reasoning, judge, unavailable } = await traced;
      if (isTraceableSpanId(judgeSpanId)) judge.span_id = judgeSpanId;
      if (!unavailable) judge.verdict_pass = pass;
      if (opts?.expect) judge.expected_verdict = opts.expect;
      // Verdict polarity (`expect`): only when the author pins a ground
      // truth does the recorded outcome become agreement — otherwise it is
      // the verdict itself. An unreachable judge (unavailable) fails
      // regardless — there is no agreement to score.
      const agreed =
        opts?.expect === undefined
          ? pass
          : unavailable
            ? false
            : pass === (opts.expect === "pass");
      const recordedReasoning =
        opts?.expect === undefined || agreed || unavailable
          ? reasoning
          : `judge ${pass ? "PASSed" : "FAILed"} where ground truth is ` +
            `${opts.expect.toUpperCase()} — judge reasoning: ${reasoning}`;
      rec.record(label, agreed, recordedReasoning, {
        evaluator_type: "llm",
        judge,
        expected: instruction,
        // Store the raw evaluated value (not a truncated string) so the
        // dashboard can render it with the right viewer — Markdown for
        // prose, a JSON tree for structured objects.
        received: valueArray.length === 1 ? valueArray[0] : valueArray,
        location,
        ...(unavailable ? { outcome: "error" as AssertionOutcome } : {}),
      });
    } catch (error) {
      // No verdict exists: the judge was unreachable or errored. Recorded as
      // `outcome: "error"` so it can be told apart from the judge's FAIL.
      rec.record(
        label,
        false,
        `judge failed: ${error instanceof Error ? error.message : String(error)}`,
        {
          evaluator_type: "llm",
          expected: instruction,
          received: valueArray.length === 1 ? valueArray[0] : valueArray,
          location,
          outcome: "error",
        },
      );
    }
  };
}

function judgeScopeToContext(scope: JudgeScope | undefined): JudgeCallContext | undefined {
  if (!scope) return undefined;
  const deliverableNames = scope.readDeliverableNames?.();
  return {
    taskId: scope.taskId,
    checkName: scope.checkName,
    ...(scope.taskDescription !== undefined ? { taskDescription: scope.taskDescription } : {}),
    ...(deliverableNames && deliverableNames.length > 0 ? { deliverableNames } : {}),
  };
}

/** What `t.semantic` computes from one embeddings call, pre-recording. */
type SemanticVerdict = {
  similarity: number;
  pass: boolean;
  signature: string;
  dimensions: number;
  servedModel?: string;
  tokens?: { input: number };
  latencyMs?: number;
  zeroMagnitude: boolean;
};

/**
 * The `t.semantic` implementation, shared by both test contexts. Embeds the
 * value and reference under the resolved provider (inside an EMBEDDING
 * observation when traced), compares with cosine, and records one assertion
 * carrying the raw score, the threshold, and the pinned settings signature.
 * Unreachable endpoints and malformed responses record `outcome: "error"`:
 * an unreachable grader is not a FAIL, same contract as `t.judge`.
 */
function createSemanticMethod(
  rec: Recorder,
  embedding?: EmbeddingRuntime,
  judgeScope?: JudgeScope,
): TestContext["semantic"] {
  const client = embedding?.client ?? createEmbeddingClient();
  const previewOf = (text: string): string =>
    text.length > 120 ? `${text.slice(0, 117)}...` : text;

  return async (value, reference, opts) => {
    const label = opts?.label ?? "semantic";
    // Capture the call site BEFORE any await — after resuming, V8 reports
    // the caller's frame at an unreliable line (same pin as `t.judge`).
    const location = rec.captureLocation();
    const threshold = opts.threshold;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      rec.record(
        label,
        false,
        `t.semantic: threshold must be a finite number in [0, 1], got ${threshold}`,
        { evaluator_type: "embedding", location },
      );
      return;
    }
    const resolved = resolveEmbeddingConfig(embedding?.provider, opts.embedding);
    if (!resolved) {
      rec.record(
        label,
        false,
        "No embedding model configured. Set one of:\n" +
          "• APO_EMBEDDING_MODEL + APO_EMBEDDING_API_KEY (+ APO_EMBEDDING_BASE_URL for a local server)\n" +
          "• OPENROUTER_API_KEY (defaults to openai/text-embedding-3-small via OpenRouter)\n" +
          "• OPENAI_API_KEY (defaults to text-embedding-3-small)\n" +
          "Or pass { embedding } to runTask() programmatically.",
        { evaluator_type: "embedding", location, outcome: "error" },
      );
      return;
    }

    const valueText = typeof value === "string" ? value : describeValue(value);
    const modelName = resolved.config?.model ?? "custom";
    const tracer = embedding?.tracer;

    const grade = (result: EmbeddingCallResult): SemanticVerdict => {
      const [valueVector, referenceVector] = result.vectors;
      const similarity = cosineSimilarity(valueVector, referenceVector);
      if (!Number.isFinite(similarity)) {
        // Length mismatch is rejected upstream, so a non-finite cosine means
        // the provider returned non-finite vector components.
        throw new Error("cosine similarity undefined: provider returned non-finite vector components");
      }
      // Compare (and record) the 4-decimal rounding so the displayed number
      // and the verdict can never disagree.
      const rounded = Math.round(similarity * 10000) / 10000;
      return {
        similarity: rounded,
        pass: rounded >= threshold,
        signature: embeddingSettingsSignature(modelName, result.dimensions),
        dimensions: result.dimensions,
        ...(result.servedModel ? { servedModel: result.servedModel } : {}),
        ...(result.tokens ? { tokens: result.tokens } : {}),
        ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
        zeroMagnitude:
          vectorMagnitude(valueVector) === 0 || vectorMagnitude(referenceVector) === 0,
      };
    };

    let spanId: string | undefined;
    const call = () => client.embed([valueText, reference], resolved);
    try {
      const verdict = await (tracer
        ? tracer.step(
            {
              step_name: `embedding:${judgeScope?.checkName ?? label}`,
              observation_type: "EMBEDDING",
              model: modelName,
              ...servingHostFromBaseURL(resolved.config?.baseURL),
              input: { model: modelName, threshold },
              summarize: (r) => {
                const res = r as SemanticVerdict;
                const text =
                  `cosine ${res.similarity} vs threshold ${threshold}` +
                  (res.pass ? ": pass" : ": fail");
                return {
                  text,
                  verdict: {
                    pass: res.pass,
                    similarity: res.similarity,
                    threshold,
                    settings: res.signature,
                  },
                };
              },
              usage: (r) => {
                const tokens = (r as SemanticVerdict).tokens;
                return tokens?.input !== undefined ? { prompt_tokens: tokens.input } : undefined;
              },
            },
            async (id: string) => {
              spanId = id;
              return grade(await call());
            },
          )
        : grade(await call()));

      const delta = verdict.similarity - threshold;
      let reasoning = verdict.pass
        ? `semantic similarity ${verdict.similarity.toFixed(4)} ≥ ${threshold.toFixed(4)} [${verdict.signature}]`
        : `semantic similarity ${verdict.similarity.toFixed(4)} < ${threshold.toFixed(4)} (delta ${delta.toFixed(4)}) [${verdict.signature}]`;
      // Marginal band: within 0.02 of the threshold the verdict is one model
      // drift away from flipping — say so on every such verdict.
      if (Math.abs(delta) < 0.02) {
        reasoning += ". Verdict is marginal: within 0.02 of the threshold, it will flip on model drift";
      }
      if (verdict.zeroMagnitude) {
        reasoning += " (zero-magnitude vector: the provider returned an empty direction)";
      }

      const metadata: EmbeddingMetadata = {
        model: modelName,
        ...(verdict.servedModel ? { served_model: verdict.servedModel } : {}),
        dimensions: verdict.dimensions,
        similarity: verdict.similarity,
        threshold,
        metric: "cosine",
        settings_hash: verdict.signature,
        ...(verdict.tokens ? { tokens: verdict.tokens } : {}),
        ...(verdict.latencyMs !== undefined ? { latency_ms: verdict.latencyMs } : {}),
        ...(isTraceableSpanId(spanId) ? { span_id: spanId } : {}),
        value_preview: previewOf(valueText),
        reference_preview: previewOf(reference),
      };
      rec.record(label, verdict.pass, reasoning, {
        evaluator_type: "embedding",
        expected: `cosine ≥ ${threshold.toFixed(4)} (${modelName}:${verdict.dimensions}d)`,
        received: verdict.similarity,
        location,
        embedding: metadata,
      });

      if (tracer && isTraceableSpanId(spanId)) {
        // The numeric score record makes similarity trends queryable per
        // run. Its store is auxiliary — a score-write failure (rejected OR
        // synchronously thrown by a custom tracer) must never fail the
        // check it scored, which already recorded its verdict above.
        try {
          await tracer
            .score({
              name: "semantic_similarity",
              value: verdict.similarity,
              dataType: "NUMERIC",
              source: "EVAL",
              observationId: spanId,
            })
            .catch(() => undefined);
        } catch {
          // Swallow with the same rationale as the .catch above.
        }
      }
    } catch (error) {
      rec.record(
        label,
        false,
        `embedding check failed: ${error instanceof Error ? error.message : String(error)}`,
        {
          evaluator_type: "embedding",
          expected: `cosine ≥ ${threshold.toFixed(4)}`,
          received: valueText,
          location,
          outcome: "error",
        },
      );
    }
  };
}

const CAPABILITY_LABELS: Record<keyof TraceProjectionCapabilities, string> = {
  messages: "message",
  tools: "tool",
  errors: "error",
  timing: "timing",
  skills: "skill",
  subagents: "subagent",
  usage: "token usage",
  retrieval: "retrieval",
} as const;

/**
 * Create a projection-first test context from a {@link TraceView}. Gates
 * trace-dependent assertions on capabilities: when the projection declares a
 * capability ``unavailable``, the assertion records ``outcome="unsupported"``
 * (pass=false) instead of vacuously passing against fabricated zero/empty
 * evidence.
 *
 * Value assertions (``t.check``) and LLM assertions (``t.judge``) do not
 * consult capabilities and retain their existing behavior.
 */
export function createTraceTestContext(
  view: TraceView,
  rec: Recorder,
  judgeConfig?: JudgeConfig,
  judgeScope?: JudgeScope,
  agentEvidence?: AgentEvidence,
  judgeTracer?: JudgeTracer,
  judgeTools?: JudgeToolsConfig,
  embedding?: EmbeddingRuntime,
): TestContext {
  const unsupported = (
    id: string,
    capability: keyof TraceProjectionCapabilities,
  ): void => {
    const label = CAPABILITY_LABELS[capability];
    rec.record(id, false, `${label} evidence is unavailable in this trace projection`, {
      outcome: "unsupported" as AssertionOutcome,
      expected: `${label} evidence available`,
      received: view.requireCapability(capability),
    });
  };

  const isAvailable = (c: keyof TraceProjectionCapabilities): boolean =>
    view.requireCapability(c) === "available";

  /** This run's retrieved documents as judge sources, or undefined after recording why they cannot be used. */
  const traceSourcesFor = (label: string): string | undefined => {
    if (!isAvailable("retrieval")) {
      unsupported(label, "retrieval");
      return undefined;
    }
    // Judging against a partial source list would fail claims the missing
    // documents support, or under expect "fail" pass on sources never read.
    const opaque = view.retrievals.filter((r) => r.documents === undefined).length;
    if (opaque > 0) {
      rec.record(label, false, `${opaque} retrieval(s) returned results in an unrecognized shape, so the sources are incomplete`, {
        evaluator_type: "llm",
        outcome: "unsupported",
        expected: "every retrieval's documents known",
        received: `${opaque} unrecognized retrieval result(s)`,
      });
      return undefined;
    }
    return formatTraceSources(view.retrievals);
  };

  const context: TestContext = {
    calledTool(name, opts) {
      if (!isAvailable("tools")) {
        unsupported(`calledTool(${describeName(name)})`, "tools");
        return;
      }
      // Matching by { status } additionally requires errors evidence.
      if (opts?.status !== undefined && !isAvailable("errors")) {
        unsupported(`calledTool(${describeName(name)}, { status })`, "errors");
        return;
      }
      const count = view.toolCalls.filter((call) =>
        matchesTraceToolCall(call, name, opts),
      ).length;
      const want = opts?.count;
      const pass = want === undefined ? count > 0 : count === want;
      rec.record(
        `calledTool(${describeName(name)})`,
        pass,
        pass
          ? ""
          : want === undefined
            ? `expected at least one ${describeName(name)} call, got ${count}`
            : `expected exactly ${want} ${describeName(name)} calls, got ${count}`,
        {
          expected:
            want === undefined
              ? `≥1 ${describeName(name)} call`
              : `exactly ${want} ${describeName(name)} calls`,
          received: `${count}`,
        },
      );
    },

    notCalledTool(name, opts) {
      if (!isAvailable("tools")) {
        unsupported(`notCalledTool(${describeName(name)})`, "tools");
        return;
      }
      const count = view.toolCalls.filter((call) =>
        matchesTraceToolCall(call, name, opts),
      ).length;
      rec.record(
        `notCalledTool(${describeName(name)})`,
        count === 0,
        count === 0 ? "" : `expected no ${describeName(name)} calls, got ${count}`,
        { expected: `0 ${describeName(name)} calls`, received: `${count}` },
      );
    },

    toolOrder(names) {
      if (!isAvailable("tools")) {
        unsupported(`toolOrder(${names.join(" → ")})`, "tools");
        return;
      }
      const order = view.toolNamesInOrder;
      let cursor = 0;
      let missingIdx = -1;
      for (let i = 0; i < names.length; i++) {
        const found = order.indexOf(names[i], cursor);
        if (found === -1) {
          missingIdx = i;
          break;
        }
        cursor = found + 1;
      }
      const ok = missingIdx === -1;
      const expectedStr = names.join(" → ");
      const actualStr = order.length > 0 ? order.join(" → ") : "(no tools)";
      const message = ok
        ? ""
        : missingIdx === 0
          ? `expected "${names[0]}" first; actual order ${actualStr}`
          : `expected "${names[missingIdx]}" after "${names[missingIdx - 1]}"; actual order ${actualStr}`;
      rec.record(`toolOrder(${expectedStr})`, ok, message, {
        expected: expectedStr,
        received: actualStr,
      });
    },

    usedNoTools() {
      if (!isAvailable("tools")) {
        unsupported("usedNoTools", "tools");
        return;
      }
      const count = view.toolCalls.length;
      rec.record("usedNoTools", count === 0, count === 0 ? "" : `expected no tool calls, got ${count}`, {
        expected: "0 tool calls",
        received: `${count}`,
      });
    },

    maxToolCalls(n) {
      if (!isAvailable("tools")) {
        unsupported(`maxToolCalls(${n})`, "tools");
        return;
      }
      const count = view.toolCalls.length;
      rec.record(`maxToolCalls(${n})`, count <= n, count <= n ? "" : `expected ≤ ${n} tool calls, got ${count}`, {
        expected: `≤ ${n} tool calls`,
        received: `${count}`,
      });
    },

    maxToolCallsPer(limit, name, key, opts) {
      const keyLabel = opts?.keyLabel ?? "key";
      const id = `maxToolCallsPer(${limit}, ${describeName(name)}, per ${keyLabel})`;
      if (!isAvailable("tools")) {
        unsupported(id, "tools");
        return;
      }
      requireBudget("maxToolCallsPer", limit);
      const matching = view.toolCalls.filter((call) => matchName(call.name, name));
      const grouped = groupToolCallsByKey(matching, key);
      if (grouped.unkeyed > 0) {
        rec.record(
          id,
          false,
          `${grouped.unkeyed} matching ${describeName(name)} call(s) had no ${keyLabel}; cannot verify the per-${keyLabel} bound`,
          {
            expected: `≤ ${limit} ${describeName(name)} call(s) per ${keyLabel}`,
            received: `no ${keyLabel}: ${describeValue(grouped.firstUnkeyed?.input)}`,
          },
        );
        return;
      }
      const violating = [...grouped.counts].filter(([, count]) => count > limit);
      const pass = violating.length === 0;
      const worst = violating.sort((a, b) => b[1] - a[1])[0];
      const maxPerKey = Math.max(0, ...grouped.counts.values());
      rec.record(
        id,
        pass,
        pass
          ? ""
          : `expected ≤ ${limit} ${describeName(name)} call(s) per ${keyLabel}; ${displayKey(worst[0])} got ${worst[1]}`,
        {
          expected: `≤ ${limit} ${describeName(name)} call(s) per ${keyLabel}`,
          received: pass
            ? `${matching.length} call(s) across ${grouped.counts.size} ${keyLabel}(s), max ${maxPerKey} per ${keyLabel}`
            : violating
                .slice(0, 5)
                .map(([k, count]) => `${displayKey(k)}: ${count}`)
                .join(", ") + (violating.length > 5 ? ", ..." : ""),
        },
      );
    },

    everyToolCall(name, predicate, opts) {
      const label = opts?.label ?? `everyToolCall(${describeName(name)})`;
      if (!isAvailable("tools")) {
        unsupported(label, "tools");
        return;
      }
      const matching = view.toolCalls.filter((call) => matchName(call.name, name));
      if (matching.length === 0) {
        rec.record(label, false, `no ${describeName(name)} calls to check; an every-call predicate is not vacuously true`, {
          expected: `every ${describeName(name)} call satisfies the predicate`,
          received: "0 matching calls",
        });
        return;
      }
      // One pass over the calls: the author's predicate may be expensive, and
      // finding the first offender and counting violations separately would
      // run it twice per call.
      let firstOffender = -1;
      let failed = 0;
      for (let i = 0; i < matching.length; i++) {
        if (!predicate(matching[i]!)) {
          failed += 1;
          if (firstOffender === -1) firstOffender = i;
        }
      }
      const pass = firstOffender === -1;
      rec.record(
        label,
        pass,
        pass
          ? ""
          : `${failed} of ${matching.length} ${describeName(name)} call(s) violated the predicate; first offender: ${describeValue(matching[firstOffender]!.input)}`,
        {
          expected: `every ${describeName(name)} call satisfies the predicate`,
          received: pass
            ? `${matching.length} matching call(s), all satisfied`
            : `call ${firstOffender + 1} of ${matching.length}: ${describeValue(matching[firstOffender]!.input)}`,
        },
      );
    },

    noFailedActions() {
      if (!isAvailable("errors")) {
        unsupported("noFailedActions", "errors");
        return;
      }
      const failed = view.failedActions ?? 0;
      rec.record("noFailedActions", failed === 0, failed === 0 ? "" : `${failed} failed action(s)`, {
        expected: "0 failed actions",
        received: `${failed}`,
      });
    },

    retrieved(document, opts) {
      requireTopK(opts?.topK);
      const id = `retrieved(${describeDocument(document)}${describeRetrievedOptions(opts)})`;
      if (!isAvailable("retrieval")) {
        unsupported(id, "retrieval");
        return;
      }
      const expected = `${describeDocument(document)} retrieved${describeRetrievedOptions(opts)}`;
      const scoped = view.retrievals.filter(
        (r) => opts?.query === undefined || (r.query?.includes(opts.query) ?? false),
      );
      const hit = findRetrievedDocument(scoped, document, opts?.topK);
      if (hit !== undefined) {
        rec.record(id, true, "", { expected, received: hit });
        return;
      }
      // A retrieval whose documents are unknown could hold the match, so
      // absence is not shown: recording a fail here would let t.not pass on
      // evidence nobody saw.
      const opaque = scoped.filter((r) => r.documents === undefined).length;
      if (opaque > 0) {
        rec.record(
          id,
          false,
          `${opaque} retrieval(s) in scope returned results in an unrecognized shape`,
          { outcome: "unsupported", expected, received: `${opaque} unrecognized retrieval result(s)` },
        );
        return;
      }
      rec.record(
        id,
        false,
        scoped.length === 0
          ? `no retrieval ran with a query containing "${opts?.query ?? ""}"`
          : `no retrieval returned ${describeDocument(document)}${describeRetrievedOptions(opts)}`,
        { expected, received: summarizeRetrievals(scoped) },
      );
    },

    maxRetrievals(n) {
      requireBudget("maxRetrievals", n);
      // Partial evidence still counts retrievals; only their documents are unknown.
      if (view.requireCapability("retrieval") === "unavailable") {
        unsupported(`maxRetrievals(${n})`, "retrieval");
        return;
      }
      const count = view.retrievals.length;
      rec.record(`maxRetrievals(${n})`, count <= n, count <= n ? "" : `expected ≤ ${n} retrievals, got ${count}`, {
        expected: `≤ ${n} retrievals`,
        received: `${count}`,
      });
    },

    loadedSkill(skill) {
      if (!isAvailable("skills")) {
        unsupported(`loadedSkill("${skill}")`, "skills");
        return;
      }
      const ok = view.skillLoads.some((s) => s.skill === skill);
      rec.record(`loadedSkill("${skill}")`, ok, ok ? "" : `skill "${skill}" was not loaded`, {
        expected: `skill "${skill}" loaded`,
        received: view.skillLoads.map((s) => s.skill).join(", ") || "none",
      });
    },

    calledSubagent(agent) {
      if (!isAvailable("subagents")) {
        unsupported(`calledSubagent("${agent}")`, "subagents");
        return;
      }
      const ok = view.subagentCalls.some((s) => s.agent === agent);
      rec.record(`calledSubagent("${agent}")`, ok, ok ? "" : `subagent "${agent}" was not called`, {
        expected: `subagent "${agent}" called`,
        received: view.subagentCalls.map((s) => s.agent).join(", ") || "none",
      });
    },

    messageIncludes(token) {
      if (!isAvailable("messages")) {
        unsupported(`messageIncludes(${token instanceof RegExp ? token.source : token})`, "messages");
        return;
      }
      const re = typeof token === "string" ? new RegExp(token) : token;
      const ok = re.test(view.reply);
      rec.record(`messageIncludes(${token instanceof RegExp ? token.source : token})`, ok, ok ? "" : `reply did not include ${token}`, {
        expected: `reply includes ${token instanceof RegExp ? token.source : token}`,
        received: describeValue(view.reply).slice(0, 200),
      });
    },

    maxTurns(n) {
      if (!isAvailable("messages")) {
        unsupported(`maxTurns(${n})`, "messages");
        return;
      }
      const turns = view.turnCount ?? 0;
      rec.record(`maxTurns(${n})`, turns <= n, turns <= n ? "" : `expected ≤ ${n} turns, got ${turns}`, {
        expected: `≤ ${n} turns`,
        received: `${turns}`,
      });
    },

    maxDurationMs(n, opts) {
      if (opts?.turn !== undefined) {
        recordTurnDuration(view, rec, n, opts.turn, unsupported);
        return;
      }
      if (!isAvailable("timing")) {
        unsupported(`maxDurationMs(${n})`, "timing");
        return;
      }
      const ms = view.durationMs;
      if (ms === undefined) {
        unsupported(`maxDurationMs(${n})`, "timing");
        return;
      }
      rec.record(`maxDurationMs(${n})`, ms <= n, ms <= n ? "" : `expected ≤ ${n}ms, took ${ms}ms`, {
        expected: `≤ ${n}ms`,
        received: `${ms}ms`,
      });
    },

    maxTokens(n, opts) {
      recordTokenBudget(view, rec, "max", n, opts, unsupported);
    },

    minTokens(n, opts) {
      recordTokenBudget(view, rec, "min", n, opts, unsupported);
    },

    assert(label, predicate) {
      // The author is responsible for checking capabilities inside the predicate.
      const pass = predicate(view as unknown as TraceView);
      rec.record(label, pass, pass ? "" : `assertion "${label}" failed`, {
        expected: label,
        received: pass ? "true" : "false",
      });
    },

    ...createSteerAssertions(
      view,
      rec,
      (window) =>
        createTraceTestContext(
          window,
          rec,
          judgeConfig,
          judgeScope,
          agentEvidence,
          judgeTracer,
          judgeTools,
          embedding,
        ),
    ),

    check(value, matcher, label) {
      const pass = matcher.test(value);
      rec.record(
        label ?? "check",
        pass,
        pass ? "" : `expected ${label ?? "value"} ${matcher.label}`,
        { expected: matcher.label, received: describeValue(value) },
      );
    },

    // judge does not consult trace capabilities; the scope carries the
    // task/check frame for prompt builders (#161).
    judge: trackPending(rec, createJudgeMethod(rec, judgeConfig, judgeScope, judgeTracer)),
    agent: trackPending(rec, createAgentMethod(rec, judgeConfig, judgeScope, agentEvidence ?? { deliverables: {}, view }, judgeTracer, judgeTools)),
    // Like t.judge: value-plane check, no capability gating — but traced, so
    // the embeddings call shows up as an EMBEDDING observation.
    semantic: trackPending(rec, createSemanticMethod(rec, embedding, judgeScope)),

    async grounded(value, opts) {
      const label = opts?.label ?? "grounded";
      const sources = opts?.sources ?? "trace";
      const sourceList = sources === "trace" ? traceSourcesFor(label) : formatAuthorSources(sources);
      if (sourceList === undefined) return;
      await context.judge([value, sourceList], GROUNDEDNESS_RUBRIC, {
        label,
        judge: opts?.judge,
        expect: opts?.expect,
      });
    },

    get not(): NotTestContext {
      return createNotContext(context, rec);
    },
  };
  return context;
}

function createNotContext(t: TestContext, rec: Recorder): NotTestContext {
  return {
    calledTool: (name, opts) => rec.negated(() => t.calledTool(name, opts)),
    toolOrder: (names) => rec.negated(() => t.toolOrder(names)),
    loadedSkill: (skill) => rec.negated(() => t.loadedSkill(skill)),
    calledSubagent: (agent) => rec.negated(() => t.calledSubagent(agent)),
    messageIncludes: (token) => rec.negated(() => t.messageIncludes(token)),
    retrieved: (document, opts) => rec.negated(() => t.retrieved(document, opts)),
    check(value, matcher, label) {
      rec.negated(() => t.check(value, matcher, label));
    },
  };
}

type RecordUnsupported = (
  id: string,
  capability: keyof TraceProjectionCapabilities,
) => void;

function requireBudget(method: string, n: number): void {
  if (!Number.isFinite(n) || n < 0) {
    throw new TypeError(`${method}: the budget must be a finite, non-negative number, got ${n}`);
  }
}

const TOKEN_KINDS: readonly TokenKind[] = ["input", "output", "total"];

function requireTurnNumber(method: string, turn: number): void {
  if (!Number.isInteger(turn) || turn < 1) {
    throw new TypeError(`${method}: turn must be a positive integer (1-based), got ${turn}`);
  }
}

function recordTurnDuration(
  view: TraceView,
  rec: Recorder,
  n: number,
  turn: number,
  unsupported: RecordUnsupported,
): void {
  requireBudget("maxDurationMs", n);
  requireTurnNumber("maxDurationMs", turn);
  const id = `maxDurationMs(${n}, turn ${turn})`;
  const turns = view.turns;
  if (turns === undefined) {
    unsupported(id, "timing");
    return;
  }
  const record = turns[turn - 1];
  if (!record) {
    rec.record(id, false, `turn ${turn} did not run (the run had ${turns.length} turn(s))`, {
      expected: `turn ${turn} ≤ ${n}ms`,
      received: `${turns.length} turn(s)`,
    });
    return;
  }
  const ms = record.durationMs;
  if (ms === undefined) {
    unsupported(id, "timing");
    return;
  }
  rec.record(id, ms <= n, ms <= n ? "" : `expected turn ${turn} ≤ ${n}ms, took ${ms}ms`, {
    expected: `turn ${turn} ≤ ${n}ms`,
    received: `${ms}ms`,
  });
}

/**
 * Token budgets fail closed on incomplete evidence: an LLM call in scope with
 * unknown or errored usage (not covered by a complete count on the call
 * above it) makes the sum a lower bound, which cannot prove a maximum — and
 * proves a minimum only once the known part already reaches it.
 */
function recordTokenBudget(
  view: TraceView,
  rec: Recorder,
  bound: "max" | "min",
  n: number,
  opts: TokenBudgetOptions | undefined,
  unsupported: RecordUnsupported,
): void {
  const method = bound === "max" ? "maxTokens" : "minTokens";
  const kind = opts?.kind ?? "total";
  const turn = opts?.turn;
  requireBudget(method, n);
  if (!TOKEN_KINDS.includes(kind)) {
    throw new TypeError(`${method}: kind must be one of ${TOKEN_KINDS.join(", ")}, got ${String(kind)}`);
  }
  if (turn !== undefined) requireTurnNumber(method, turn);
  const scope = turn === undefined ? "" : `, turn ${turn}`;
  const id = `${method}(${n}${kind === "total" ? "" : `, ${kind}`}${scope})`;
  const op = bound === "max" ? "≤" : "≥";
  const expected = `${op} ${n} ${kind} tokens${turn === undefined ? "" : ` in turn ${turn}`}`;

  if (view.requireCapability("usage") !== "available") {
    unsupported(id, "usage");
    return;
  }
  if (turn !== undefined) {
    const turnCount = view.turnCountFromSpans;
    if (turn > turnCount) {
      rec.record(id, false, `turn ${turn} did not run (the run had ${turnCount} turn(s))`, {
        expected,
        received: `${turnCount} turn(s)`,
      });
      return;
    }
  }
  const tally = view.tokens(kind, turn === undefined ? undefined : { turn });
  if (tally === undefined || (tally.reported === 0 && tally.unreported === 0)) {
    rec.record(id, false, `no LLM call${turn === undefined ? " inside a turn" : ` in turn ${turn}`} reported ${kind} token usage`, {
      outcome: "unsupported" as AssertionOutcome,
      expected,
      received: "no usage-bearing LLM calls in scope",
    });
    return;
  }
  const received =
    tally.unreported > 0
      ? `≥ ${tally.tokens} tokens (${tally.unreported} LLM call(s) with unknown or errored usage)`
      : `${tally.tokens} tokens`;
  const within = bound === "max" ? tally.tokens <= n : tally.tokens >= n;
  if (tally.unreported > 0 && !(bound === "min" && within)) {
    rec.record(id, false, `usage is incomplete: ${tally.unreported} LLM call(s) in scope have unknown or errored ${kind} usage`, {
      outcome: "unsupported" as AssertionOutcome,
      expected,
      received,
    });
    return;
  }
  rec.record(id, within, within ? "" : `expected ${expected}, got ${tally.tokens}`, {
    expected,
    received,
  });
}

/** An empty-string key renders invisibly in failure lines; name it instead. */
function displayKey(k: string): string {
  return k === "" ? "(empty)" : k;
}

/**
 * Group matching calls by their key for `maxToolCallsPer`. Keys are grouped
 * by string form (a numeric 1 and a "1" land in the same group). Calls the
 * key function cannot key are counted separately, with the first one kept
 * as failure evidence, so the caller can fail closed instead of silently
 * excluding them. The key function runs exactly once per call.
 */
function groupToolCallsByKey(
  matching: readonly TraceToolCall[],
  key: ToolCallKey,
): { counts: Map<string, number>; unkeyed: number; firstUnkeyed?: TraceToolCall } {
  const counts = new Map<string, number>();
  let unkeyed = 0;
  let firstUnkeyed: TraceToolCall | undefined;
  for (const call of matching) {
    const k = key(call);
    if (k === undefined) {
      unkeyed += 1;
      firstUnkeyed ??= call;
      continue;
    }
    const group = String(k);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return { counts, unkeyed, firstUnkeyed };
}

function matchesTraceToolCall(
  call: { name: string; input?: unknown; output?: unknown; status?: string },
  name: NameMatcher,
  opts?: Omit<ToolCallOptions, "count">,
): boolean {
  if (!matchName(call.name, name)) return false;
  if (opts?.input !== undefined && !matchValue(call.input, opts.input)) {
    return false;
  }
  if (opts?.output !== undefined && !matchValue(call.output, opts.output)) {
    return false;
  }
  if (opts?.status !== undefined && call.status !== opts.status) {
    return false;
  }
  return true;
}

/** The first in-scope document match, described for the assertion's `received`. */
function findRetrievedDocument(
  retrievals: readonly TraceRetrieval[],
  document: DocumentMatcher,
  topK: number | undefined,
): string | undefined {
  for (const retrieval of retrievals) {
    const documents = retrieval.documents ?? [];
    const limit = topK === undefined ? documents.length : Math.min(topK, documents.length);
    for (let i = 0; i < limit; i++) {
      if (matchesDocument(documents[i]!, document)) {
        return `rank ${i + 1} for query "${retrieval.query ?? "(none recorded)"}"`;
      }
    }
  }
  return undefined;
}

function matchesDocument(doc: TraceProjectionDocument, matcher: DocumentMatcher): boolean {
  if (typeof matcher === "string") {
    return doc.id === matcher || (doc.id?.startsWith(`${matcher}#`) ?? false);
  }
  if ("id" in matcher) return doc.id === matcher.id;
  if ("idPrefix" in matcher) return doc.id?.startsWith(matcher.idPrefix) ?? false;
  return doc.content.includes(matcher.contentIncludes);
}

function describeDocument(matcher: DocumentMatcher): string {
  if (typeof matcher === "string") return `"${matcher}"`;
  if ("id" in matcher) return `{ id: "${matcher.id}" }`;
  if ("idPrefix" in matcher) return `{ idPrefix: "${matcher.idPrefix}" }`;
  return `{ contentIncludes: "${matcher.contentIncludes}" }`;
}

function describeRetrievedOptions(opts: RetrievedOptions | undefined): string {
  const parts: string[] = [];
  if (opts?.topK !== undefined) parts.push(`in top ${opts.topK}`);
  if (opts?.query !== undefined) parts.push(`for query containing "${opts.query}"`);
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

/** What each in-scope retrieval returned, so a failure shows the documents that came back instead. */
function summarizeRetrievals(retrievals: readonly TraceRetrieval[]): string {
  if (retrievals.length === 0) return "(no retrievals)";
  return retrievals
    .map((r) => {
      const documents = (r.documents ?? []).map((d) => d.id ?? `"${d.content.slice(0, 40)}"`);
      const shown = documents.slice(0, 10).join(", ") + (documents.length > 10 ? ", ..." : "");
      return `"${r.query ?? "(none recorded)"}": [${shown}]`;
    })
    .join("; ");
}

function requireTopK(topK: number | undefined): void {
  if (topK !== undefined && (!Number.isInteger(topK) || topK < 1)) {
    throw new TypeError(`retrieved: topK must be a positive integer, got ${topK}`);
  }
}
