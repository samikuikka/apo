/**
 * LLM-as-judge call. Used by `t.judge(values, instruction)` to evaluate
 * deliverables against a natural-language rubric. Calls an OpenAI-compatible
 * endpoint (OpenRouter, OpenAI, etc.) via fetch and parses the verdict.
 * Anthropic-direct (`api.anthropic.com` Messages API) speaks its own wire —
 * see {@link resolveJudgeWire}.
 */

import { createHash } from "node:crypto";

import { servingFromResponse } from "../integrations/span-helpers.ts";
import type { JudgeMetadata, SecondJudgeEvidence } from "../run/types.ts";
import { describeTrip, RepetitionGuard, type ReasoningLoopTrip } from "./reasoning-loop.ts";
import { callSecondJudge, resolveSecondJudgeAPIKey, resolveSecondJudgeBaseURL, resolveSecondJudgeModel } from "./second-judge.ts";

export type JudgeCallResult = {
  pass: boolean;
  reasoning: string;
  judge: JudgeMetadata;
  /**
   * Set when no verdict arrived (empty or truncated response). `pass` is then
   * false only because a pass can't be confirmed — the caller records it as
   * `outcome: "error"`, not as the judge's FAIL.
   */
  unavailable?: true;
  /**
   * Who served the call, as the gateway's response reported it (OpenRouter's
   * routing metadata, or LiteLLM's response headers). Absent when the
   * response names nothing.
   */
  serving?: { provider?: string; host?: string; route?: string };
};

/**
 * The judge could not be reached or returned an HTTP error — no verdict
 * exists. Thrown after the one retry is spent; `t.judge` records it as
 * `outcome: "error"`.
 */
export class JudgeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgeUnavailableError";
  }
}

/**
 * The judge's stream fell into a degenerate repetition loop (see
 * reasoning-loop.ts). Raised inside the stream reader to end the attempt;
 * never escapes `callJudge`.
 */
class JudgeReasoningLoopError extends JudgeUnavailableError {
  constructor(trip: ReasoningLoopTrip, channel: "reasoning" | "content") {
    super(`judge reasoning loop: ${channel} ${describeTrip(trip)}`);
    this.name = "JudgeReasoningLoopError";
  }
}

/** Off only via `APO_JUDGE_LOOP_GUARD=0|false|off` — an escape hatch, not a tuning knob. */
function isJudgeLoopGuardEnabled(): boolean {
  const value = process.env.APO_JUDGE_LOOP_GUARD?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

/**
 * What a judge call is grading — everything the SDK knows that a bare
 * (deliverable, instruction) pair withholds (#161). Threaded automatically
 * from the task definition and the check registry; consumed by
 * {@link JudgePromptBuilder}.
 */
export type JudgeContext = {
  /** The task being graded (`TaskDefinition.id`). */
  taskId: string;
  /** `TaskDefinition.description`, when the task sets one. */
  taskDescription?: string;
  /** The name of the check invoking the judge (the `test(...)` id). */
  checkName: string;
  /** The rubric instruction for this call. */
  instruction: string;
  /** Deliverable keys the check read before judging, in read order. */
  deliverableNames?: string[];
};

/**
 * Builds the judge *briefing* — not the whole prompt. The SDK appends its
 * own response contract to whatever `system` comes back and keeps
 * `response_format`, so a builder cannot break verdict parsing. Keep the
 * returned `system` constant per task (vary only `user`) to preserve the
 * cached prompt prefix across a task's criteria.
 */
export type JudgePromptBuilder = (ctx: JudgeContext) => {
  system?: string;
  user?: string;
};

// A raw `"` inside the reasoning ends the JSON string early: the judge quotes the
// output it grades, and an unescaped quote cut a reasoning mid-sentence.
const QUOTE_RULE =
  " Inside the reasoning, quote the output with single quotes, never with unescaped double quotes.";

const VERDICT_FIRST_CONTRACT =
  'Respond with ONLY a JSON object: {"pass": true/false, "reasoning": "your reasoning"}.' +
  QUOTE_RULE;

const REASONING_FIRST_CONTRACT =
  'Respond with ONLY a JSON object: {"reasoning": "your reasoning", "pass": true/false}.' +
  QUOTE_RULE;

/**
 * Whether judge prompts should elicit the legacy verdict-first contract
 * (`{"pass": ..., "reasoning": ...}`). Reasoning-first is the default since
 * the #163 measurement: verdict-first makes the model commit to `pass` and
 * then justify a decision already made — on a degenerate deliverable it
 * false-passed 3/3 with the one-word reasoning "passed", while
 * reasoning-first reasoned to the correct FAIL, and every sound deliverable
 * scored identically in both arms. `APO_JUDGE_VERDICT_FIRST` exists to
 * elicit the legacy arm for A/B measurement — not as a task knob.
 * Process-wide by design: a per-task knob here is a way for a task to be
 * wrong.
 */
export function isJudgeVerdictFirstOverrideEnabled(): boolean {
  const value = process.env.APO_JUDGE_VERDICT_FIRST?.trim().toLowerCase();
  return value === "1" || value === "true";
}

function judgeResponseContract(): string {
  return isJudgeVerdictFirstOverrideEnabled()
    ? VERDICT_FIRST_CONTRACT
    : REASONING_FIRST_CONTRACT;
}

/** Which contract a judgment was elicited with — groups A/B comparisons (#163). */
export type JudgeContract = "verdict-first" | "reasoning-first";

function judgeContractInUse(): JudgeContract {
  return isJudgeVerdictFirstOverrideEnabled() ? "verdict-first" : "reasoning-first";
}

/**
 * The verdict is bound by the decoder, not requested by the prompt. Under
 * `json_object` a provider guarantees well-formed JSON but no keys, and a judge
 * that closed the object after its reasoning returned `{"reasoning": "..."}`
 * with no verdict at all. The schema keeps the contract's key order, so
 * reasoning-first still reasons before it commits.
 */
function judgeResponseFormat(): Record<string, unknown> {
  const properties = isJudgeVerdictFirstOverrideEnabled()
    ? { pass: { type: "boolean" }, reasoning: { type: "string" } }
    : { reasoning: { type: "string" }, pass: { type: "boolean" } };
  return {
    type: "json_schema",
    json_schema: {
      name: "judge_verdict",
      strict: true,
      schema: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

/** For an endpoint that rejects `json_schema`: well-formed JSON, keys unbound. */
const JSON_OBJECT_FORMAT = { type: "json_object" } as const;

function judgeSystemPrompt(): string {
  return (
    "You are an evaluation judge. Evaluate the given value(s) against the " +
    `instruction. ${judgeResponseContract()}`
  );
}

function formatValue(value: unknown, depth = 0): string {
  const indent = "  ".repeat(depth);
  if (value === null || value === undefined) return String(value);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => `${indent}${formatValue(item, depth + 1)}`)
      .join("\n");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, val]) => {
        if (val && typeof val === "object") {
          return `${indent}${key}:\n${formatValue(val, depth + 1)}`;
        }
        return `${indent}${key}: ${formatValue(val, depth + 1)}`;
      })
      .join("\n");
  }
  return String(value);
}

function formatJudgeValues(values: unknown[]): string {
  if (values.length === 1) return formatValue(values[0]);
  return values
    .map((v, i) => `--- Value ${i + 1} ---\n${formatValue(v)}`)
    .join("\n\n");
}

// Provider token usage for a judge call. Cached-prefix accounting arrives in
// two shapes depending on the route: direct Anthropic exposes
// cache_creation_input_tokens / cache_read_input_tokens, while OpenRouter
// (and OpenAI) normalize them into prompt_tokens_details.cache_write_tokens /
// prompt_tokens_details.cached_tokens. Their presence proves the cached
// deliverable prefix was written once and read on subsequent criteria (#21).
// The two shapes count the prompt differently: Anthropic's input_tokens leaves
// the cached tokens out, OpenAI's prompt_tokens includes them. JudgeTokens.input
// is always the whole prompt, so the cache counts are a part of it.
type JudgeUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
};

type JudgeTokens = {
  input: number;
  output: number;
  cache_creation?: number;
  cache_read?: number;
};

function parseJudgeUsage(usage: JudgeUsage | undefined): JudgeTokens | undefined {
  if (!usage) return undefined;
  const anthropicShape =
    usage.cache_creation_input_tokens !== undefined || usage.cache_read_input_tokens !== undefined;
  const cacheCreation =
    usage.cache_creation_input_tokens ?? usage.prompt_tokens_details?.cache_write_tokens;
  const cacheRead =
    usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens;
  const prompt = usage.prompt_tokens ?? 0;
  const tokens: JudgeTokens = {
    input: anthropicShape ? prompt + (cacheCreation ?? 0) + (cacheRead ?? 0) : prompt,
    output: usage.completion_tokens ?? 0,
  };
  if (typeof cacheCreation === "number") tokens.cache_creation = cacheCreation;
  if (typeof cacheRead === "number") tokens.cache_read = cacheRead;
  return tokens;
}

/**
 * Tolerantly parse the judge model's response into `{pass, reasoning}`.
 *
 * Despite `response_format: json_object`, models sometimes wrap output in
 * markdown code fences (```` ```json … ``` ````) or add surrounding prose.
 * Falling back to a raw `"invalid JSON"` string on the first parse failure
 * buries the verdict and reasoning the user actually needs. Instead: try the
 * raw text, strip fences, then extract the first balanced `{...}` block.
 */
function parseJudgeJson(raw: string): { pass?: unknown; reasoning?: unknown } {
  // 1. Direct parse (the common, well-behaved case).
  try {
    return JSON.parse(raw);
  } catch {
    // fall through to tolerant strategies
  }
  // 2. Strip a single markdown code fence: ```json\n{...}\n``` -> {...}.
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }
  // 3. Pull the first balanced {...} block out of surrounding prose.
  const block = raw.match(/\{[\s\S]*\}/);
  if (block) {
    try {
      return JSON.parse(block[0]);
    } catch {
      // fall through
    }
  }
  // 4. Unparseable: no verdict. The caller retries and then records a judge
  // error; the raw response stays on the judge metadata.
  return {};
}

/** A reply carries a verdict only when `pass` is a boolean. */
function judgeVerdict(raw: string): { pass: boolean; reasoning: string } | undefined {
  const parsed = parseJudgeJson(raw);
  if (typeof parsed.pass !== "boolean") return undefined;
  return {
    pass: parsed.pass,
    reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : "",
  };
}

/**
 * Bounds on one judge call. Same-prefix judge calls are serialized (below),
 * so a stalled call delays every criterion sharing the cached prefix; every
 * bound ends it with an error rather than a silent wait.
 *
 * - First data: no `data:` chunk this long after the attempt starts. Before
 *   the first chunk a model that reasons without streaming its thinking sends
 *   only keepalive comments, and so does a gateway in front of a provider that
 *   died, so this is the one bound that cannot tell a think from a stall.
 *   `APO_JUDGE_TIMEOUT_MS` (default 300 s).
 * - Idle: once data is streaming, no `data:` chunk for this long means the
 *   stream has stalled. A judge that streams its reasoning keeps resetting it,
 *   so a long think is never cut while it is still producing.
 * - Runaway: the whole call, retry included, however much it streams. Only a
 *   reasoning loop reaches it; a judge on a whole-document checklist streamed
 *   past 300 s and was still producing. `APO_JUDGE_MAX_DURATION_MS`
 *   (default 20 min).
 * - Loop: the streamed reasoning or content degenerates into repetition
 *   (reasoning-loop.ts). Ends the attempt as soon as it is seen, long before
 *   the runaway bound, and gets the retry: the loop is a random draw, and a
 *   fresh one of the same prompt usually reasons to a verdict.
 */
const JUDGE_IDLE_TIMEOUT_MS = 90_000;

/**
 * Anthropic requires `max_tokens` on every Messages call. A judge verdict is
 * one short JSON object; the reasoning can run long on a degenerate
 * deliverable, and a truncated reply records a judge error rather than a
 * wrong verdict, so the bound is generous rather than tight.
 */
const ANTHROPIC_JUDGE_MAX_TOKENS = 8192;

function envMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

/** Read per call, so a run can set them after the SDK is imported. */
function judgeFirstDataTimeoutMs(): number {
  return envMs("APO_JUDGE_TIMEOUT_MS", 300_000);
}
function judgeMaxDurationMs(): number {
  return envMs("APO_JUDGE_MAX_DURATION_MS", 1_200_000);
}

/**
 * One retry for a transport failure (network error, 429, 5xx, a stream error,
 * a stalled stream, or a reply with no complete content). These are the
 * provider's or the gateway's, not the judge's: a single cut connection
 * should not become a FAIL verdict. A 429's `Retry-After` is honoured up to
 * the cap.
 */
const JUDGE_RETRY_DELAY_MS = 1_000;
const JUDGE_RETRY_AFTER_CAP_MS = 20_000;
/**
 * Below this much remaining budget a retry is unlikely to finish (a
 * reasoning judge measured 34–100 s end to end), so none is made.
 */
const JUDGE_MIN_RETRY_BUDGET_MS = 60_000;

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function retryDelayMs(retryAfter: string | null): number {
  if (!retryAfter) return JUDGE_RETRY_DELAY_MS;
  const seconds = Number(retryAfter);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(retryAfter) - Date.now();
  if (!Number.isFinite(ms)) return JUDGE_RETRY_DELAY_MS;
  return Math.min(Math.max(ms, JUDGE_RETRY_DELAY_MS), JUDGE_RETRY_AFTER_CAP_MS);
}

type JudgeCompletion = {
  text: string;
  usage: JudgeUsage | undefined;
  finishReason: string | undefined;
  /**
   * The model the provider reports as having served the call (the response's
   * `model` field). Diverges from the requested model when the judge's
   * gateway fell back — recorded so judge spend is attributed to the model
   * that actually judged.
   */
  servedModel: string | undefined;
  /**
   * OpenRouter's routing report, received only because the request asks for
   * it (X-OpenRouter-Metadata). The shape mirrors what servingFromResponse
   * navigates; unknown fields ride along untyped.
   */
  openrouterMetadata?: {
    endpoints?: { available?: Array<{ provider?: unknown; selected?: unknown }> };
  };
  serving?: { provider?: string; host?: string; route?: string };
};

type StreamChunk = {
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** A reasoning model's thinking: DeepSeek / LiteLLM / vLLM name it `reasoning_content`, OpenRouter `reasoning`. */
      reasoning_content?: string | null;
      reasoning?: string | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: JudgeUsage | null;
  model?: string | null;
  /** The routing report arrives on the stream's final data chunk. */
  openrouter_metadata?: JudgeCompletion["openrouterMetadata"];
  error?: { message?: string } | string;
};

/**
 * Read a chat-completion response. The request asks for a stream so a
 * reasoning model's long silence before its first content token carries
 * the gateway's SSE keepalives instead of looking idle (a non-streaming
 * request is a silent connection for the whole think, and an idle-timeout
 * proxy cuts it: a 60 s idle cut returned 504 on judge calls that reason
 * for 60–90 s). Providers that ignore `stream` reply with plain JSON, which
 * is read as before. `onData` fires on every SSE data event. With `guards`,
 * a stream whose reasoning or content falls into a repetition loop throws
 * {@link JudgeReasoningLoopError}.
 */
async function readCompletion(
  response: Response,
  onData: () => void,
  guards?: { reasoning: RepetitionGuard; content: RepetitionGuard },
): Promise<JudgeCompletion> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
      usage?: JudgeUsage;
      model?: string;
      openrouter_metadata?: JudgeCompletion["openrouterMetadata"];
    };
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      usage: data.usage,
      finishReason: data.choices?.[0]?.finish_reason ?? undefined,
      servedModel: typeof data.model === "string" && data.model ? data.model : undefined,
      openrouterMetadata: data.openrouter_metadata,
    };
  }

  let text = "";
  let usage: JudgeUsage | undefined;
  let finishReason: string | undefined;
  let servedModel: string | undefined;
  let openrouterMetadata: JudgeCompletion["openrouterMetadata"];

  // SSE event assembly: `data:` lines accumulate until a blank line
  // dispatches the event; comment lines (": ping", ": OPENROUTER
  // PROCESSING") are keepalives and carry nothing.
  let eventType = "message";
  let dataLines: string[] = [];
  // `[DONE]` ends the completion even if the server keeps the socket open.
  let finished = false;
  const dispatch = (): void => {
    const payload = dataLines.join("\n").trim();
    const type = eventType;
    eventType = "message";
    dataLines = [];
    if (payload === "[DONE]") finished = true;
    if (!payload || finished) return;
    onData();
    let chunk: StreamChunk | undefined;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      chunk = undefined;
    }
    if (type === "error" || chunk?.error) {
      const error = chunk?.error;
      const message =
        typeof error === "string" ? error : (error?.message ?? (chunk ? undefined : payload));
      throw new JudgeUnavailableError(`Judge stream error: ${message ?? "unknown"}`);
    }
    if (!chunk) return;
    const choice = chunk.choices?.[0];
    const content = choice?.delta?.content ?? "";
    text += content;
    if (guards) {
      const thinking = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? "";
      const reasoningTrip = guards.reasoning.push(thinking);
      if (reasoningTrip) throw new JudgeReasoningLoopError(reasoningTrip, "reasoning");
      const contentTrip = guards.content.push(content);
      if (contentTrip) throw new JudgeReasoningLoopError(contentTrip, "content");
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (chunk.usage) usage = chunk.usage;
    // Streamed chunks each repeat the serving model; keep the last one seen.
    if (typeof chunk.model === "string" && chunk.model) servedModel = chunk.model;
    if (chunk.openrouter_metadata) openrouterMetadata = chunk.openrouter_metadata;
  };
  const handleLine = (line: string): void => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "event") eventType = value;
  };

  const reader = response.body?.getReader();
  if (!reader) return { text, usage, finishReason, servedModel, openrouterMetadata };
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Hold a trailing CR: it may be the first half of a CRLF split across reads.
    const lines = buffer.split(/\r\n|\r(?!$)|\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      handleLine(line);
      if (finished) return { text, usage, finishReason, servedModel, openrouterMetadata };
    }
  }
  buffer += decoder.decode();
  for (const line of buffer.split(/\r\n|\r|\n/)) if (line) handleLine(line);
  dispatch();
  return { text, usage, finishReason, servedModel, openrouterMetadata };
}

/**
 * Read a non-streaming Anthropic Messages response into the shared completion
 * shape. Judge verdicts are one short JSON object, so the streaming dance the
 * OpenAI wire needs (SSE keepalives carrying a reasoning model's long silence
 * past idle proxies) buys nothing here — the shared first-data and runaway
 * bounds still protect the call. Usage and `stop_reason` are normalized into
 * the OpenAI field names `parseJudgeUsage` and the truncation check already
 * read, so cache accounting and truncation detection need no branch.
 */
async function readAnthropicCompletion(response: Response): Promise<JudgeCompletion> {
  const data = (await response.json()) as {
    content?: Array<{ type?: string; text?: string }>;
    stop_reason?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  const text = (data.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  // Map onto the finish reasons the truncation check knows: a `max_tokens`
  // cut is a length-truncated reply, a `refusal` is a filter stop.
  const finishReason =
    data.stop_reason === "max_tokens"
      ? "length"
      : data.stop_reason === "refusal"
        ? "content_filter"
        : data.stop_reason;
  return {
    text,
    finishReason,
    servedModel: typeof data.model === "string" && data.model ? data.model : undefined,
    usage: data.usage
      ? {
          prompt_tokens: data.usage.input_tokens,
          completion_tokens: data.usage.output_tokens,
          ...(data.usage.cache_creation_input_tokens !== undefined
            ? { cache_creation_input_tokens: data.usage.cache_creation_input_tokens }
            : {}),
          ...(data.usage.cache_read_input_tokens !== undefined
            ? { cache_read_input_tokens: data.usage.cache_read_input_tokens }
            : {}),
        }
      : undefined,
  };
}

/**
 * Per-prefix warm gate. Checks run concurrently (flow-runner uses
 * Promise.all), so without coordination N criteria judging the same
 * deliverable would all dispatch against a cold cache and mostly miss: a
 * provider can only serve a cached prefix after one request has written it.
 * The first call for a prefix runs alone and warms the cache; once it settles,
 * the rest dispatch up to `APO_JUDGE_CONCURRENCY` at a time (default 1, one
 * after another). How much parallel load one cache key tolerates is provider-
 * and account-specific, so raising it is the operator's call. Calls with
 * different prefixes are independent and stay concurrent.
 */
interface PrefixLane {
  warmed: Promise<void>;
  active: number;
  waiting: Array<() => void>;
}
const prefixLanes = new Map<string, PrefixLane>();

function judgeConcurrency(): number {
  const raw = process.env.APO_JUDGE_CONCURRENCY?.trim();
  if (!raw) return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/**
 * Sent as `prompt_cache_key` so every call sharing a cached prefix lands where
 * that prefix is cached. Providers that cache per replica (Fireworks) route on
 * it; without it the serialized calls above still scatter across replicas and
 * each re-bills the whole deliverable — measured on deepseek-v4.1-flash through
 * a LiteLLM proxy: 0 cached tokens without the key, 23,158 of 23,293 with it.
 * (`user` routes too, but LiteLLM books every distinct value as an end user.)
 * A hash, so the request never carries the prefix text itself.
 */
export function promptCacheKey(prefix: string): string {
  return `apo-${createHash("sha256").update(prefix).digest("hex").slice(0, 32)}`;
}

/** Endpoint + model pairs whose 400 rejected `prompt_cache_key`; later calls omit it. */
const cacheKeyRejectedBy = new Set<string>();

// Rejection wording next to the field, not the bare name: gateways echo
// request params in unrelated 400 bodies (context length, bad model).
const CACHE_KEY_REJECTED =
  /(unknown|unrecogni[sz]ed|unsupported|unexpected|extra|not permitted|not allowed|cannot find|invalid)[^\n]{0,80}prompt_cache_key|prompt_cache_key[^\n]{0,80}(unknown|unrecogni[sz]ed|unsupported|unexpected|not permitted|not allowed|not supported|extra)/i;

export function rejectsPromptCacheKey(status: number, body: string): boolean {
  return status === 400 && CACHE_KEY_REJECTED.test(body);
}

/**
 * `fetch` for requests carrying `prompt_cache_key`. An endpoint with a closed
 * parameter list (plausibly Gemini's OpenAI compatibility layer) 400s on the
 * field; the request is resent once without it, and once that resend succeeds
 * the endpoint + model skips the field for the rest of the process. Used by
 * t.judge and t.agent alike, outside their own retry logic.
 */
export async function fetchWithPromptCacheKey(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  let body: Record<string, unknown> | undefined;
  try {
    body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  } catch {
    body = undefined;
  }
  if (!body || !("prompt_cache_key" in body)) return fetch(input, init);

  const scope = `${input instanceof Request ? input.url : String(input)}\u0000${String(body.model)}`;
  const { prompt_cache_key: _omitted, ...rest } = body;
  const withoutKey = (): Promise<Response> => fetch(input, { ...init, body: JSON.stringify(rest) });
  if (cacheKeyRejectedBy.has(scope)) return withoutKey();

  const response = await fetch(input, init);
  if (response.status !== 400) return response;
  const text = await response.text();
  if (!rejectsPromptCacheKey(response.status, text)) {
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  const retry = await withoutKey();
  if (retry.ok) cacheKeyRejectedBy.add(scope);
  return retry;
}

function runWithSharedPrefix<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = prefixLanes.get(key);
  if (!existing) {
    const warmer = task();
    // Settled either way: a failed warmer must not block its siblings.
    prefixLanes.set(key, {
      warmed: warmer.then(
        () => undefined,
        () => undefined,
      ),
      active: 0,
      waiting: [],
    });
    return warmer;
  }
  const lane = existing;
  const acquire = (): Promise<void> =>
    new Promise((resolve) => {
      if (lane.active < judgeConcurrency()) {
        lane.active += 1;
        resolve();
      } else {
        lane.waiting.push(() => {
          lane.active += 1;
          resolve();
        });
      }
    });
  const release = (): void => {
    lane.active -= 1;
    lane.waiting.shift()?.();
  };
  return lane.warmed.then(acquire).then(() => task().finally(release));
}

/** A sampling temperature, or `"off"` to send none: some models reject the parameter outright. */
export type JudgeTemperature = number | "off";

/** Whether judge requests carry no `temperature`: `"off"` on the call or task, else on `APO_JUDGE_TEMPERATURE`. */
export function judgeTemperatureOff(configured?: JudgeTemperature): boolean {
  if (configured !== undefined) return configured === "off";
  return process.env.APO_JUDGE_TEMPERATURE?.trim().toLowerCase() === "off";
}

/**
 * The `t.judge` sampling temperature: the call's own (`JudgeConfig.temperature`,
 * task- or call-level), else `APO_JUDGE_TEMPERATURE`, else 0. `"off"` (either
 * source) returns undefined and the request carries no `temperature` at all,
 * for models whose API rejects the parameter (Anthropic's Claude 5.5 answers
 * 400 "`temperature` is deprecated for this model"). A value outside
 * the wire's accepted range is a configuration error, so it throws rather than
 * being sent and rejected by the provider on every check: [0, 2] on the
 * OpenAI-compatible wire, [0, 1] on the Anthropic Messages wire, whose API
 * rejects anything above 1. `t.judge` validates before any request (second
 * judge and cascade included) and records the error on the check.
 */
export function judgeTemperature(
  configured?: JudgeTemperature,
  wire: JudgeWire = "openai-compatible",
): number | undefined {
  if (configured === "off") return undefined;
  const raw = process.env.APO_JUDGE_TEMPERATURE?.trim();
  if (configured === undefined && raw?.toLowerCase() === "off") return undefined;
  const max = wire === "anthropic" ? 1 : 2;
  const fromEnv = raw ? Number(raw) : undefined;
  const value = configured ?? fromEnv ?? 0;
  if (!Number.isFinite(value) || value < 0 || value > max) {
    const source = configured !== undefined ? "judge.temperature" : "APO_JUDGE_TEMPERATURE";
    throw new Error(`${source} must be a number between 0 and ${max}, got ${configured ?? raw}`);
  }
  return value;
}

/**
 * Which wire protocol a judge call speaks. `openai-compatible` (the
 * chat-completions shape OpenRouter and OpenAI direct serve) is the default
 * that shipped first; `anthropic` is the Messages API (`/v1/messages`) direct
 * against `api.anthropic.com` or a gateway speaking its protocol.
 */
export type JudgeWire = "openai-compatible" | "anthropic";

function isAnthropicHost(baseURL: string): boolean {
  try {
    return /(^|\.)api\.anthropic\.com$/.test(new URL(baseURL).hostname);
  } catch {
    return false;
  }
}

/**
 * Pick the wire a judge call speaks. An explicit `provider: "anthropic"` wins
 * (the escape hatch for an Anthropic-protocol gateway behind a non-Anthropic
 * hostname), then the endpoint host, then a bare `claude-*` model id — which
 * covers an explicit model override (`AGENT_TASK_JUDGE_MODEL=claude-…`) with
 * no endpoint configured. OpenRouter-qualified ids (`anthropic/claude-…`)
 * never match: those ride the OpenAI-compatible wire through OpenRouter.
 */
export function resolveJudgeWire(opts: {
  baseURL?: string;
  model: string;
  provider?: "anthropic";
}): JudgeWire {
  if (opts.provider === "anthropic") return "anthropic";
  if (opts.baseURL !== undefined && isAnthropicHost(opts.baseURL)) return "anthropic";
  // Only with no endpoint configured: an explicit baseURL wins, so a bare
  // claude-* override on an OpenAI-compatible gateway keeps that gateway's
  // wire instead of sending /v1/messages to a host that does not serve it.
  if (opts.baseURL === undefined && /^claude-[a-z0-9]/.test(opts.model)) return "anthropic";
  return "openai-compatible";
}

/**
 * The Anthropic credential pair. An explicit config key or `ANTHROPIC_API_KEY`
 * is an API key (`x-api-key` header); `ANTHROPIC_AUTH_TOKEN` is the OAuth-style
 * bearer credential — sent as `Authorization: Bearer`, mirroring how the
 * Claude Agent SDK adapter authenticates, so subscription/plan-credit tokens
 * work for the judge too.
 */
export function anthropicAuth(apiKey?: string): { apiKey: string | undefined; asBearer: boolean } {
  if (apiKey) return { apiKey, asBearer: false };
  if (process.env.ANTHROPIC_API_KEY) return { apiKey: process.env.ANTHROPIC_API_KEY, asBearer: false };
  if (process.env.ANTHROPIC_AUTH_TOKEN) return { apiKey: process.env.ANTHROPIC_AUTH_TOKEN, asBearer: true };
  return { apiKey: undefined, asBearer: false };
}

/**
 * Default judge endpoint resolution, shared by the primary judge call and
 * cascade preflight so both can never disagree: explicit config, then env,
 * then OpenRouter. Extracted because a duplicated default chain drifts —
 * the cascade gate must judge through the same endpoint as the primary it gates.
 * Wire-aware: the Anthropic wire defaults to its own host and env.
 */
export function defaultJudgeBaseURL(baseURL?: string, wire: JudgeWire = "openai-compatible"): string {
  if (wire === "anthropic") {
    return baseURL ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
  }
  return baseURL ?? process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";
}

export function defaultJudgeAPIKey(apiKey?: string, wire: JudgeWire = "openai-compatible"): string | undefined {
  if (wire === "anthropic") {
    return anthropicAuth(apiKey).apiKey;
  }
  return apiKey ?? process.env.OPENROUTER_API_KEY ?? process.env.OPENAI_API_KEY;
}

export async function callJudge(args: {
  values: unknown[];
  instruction: string;
  model: string;
  baseURL?: string;
  apiKey?: string;
  /** Force the Anthropic Messages wire (see {@link resolveJudgeWire}). */
  provider?: "anthropic";
  /** Custom briefing builder; the response contract stays SDK-owned. */
  prompt?: JudgePromptBuilder;
  /** Sampling temperature, or `"off"`; see {@link judgeTemperature} for the fallbacks. */
  temperature?: JudgeTemperature;
  /** What is being graded — threaded to the builder. */
  context?: JudgeCallContext;
  /**
   * A smaller view for the second judge, when the primary value does not
   * fit its context (issue #311): the primary judge still grades `values`
   * in full; the second judge grades this projection instead. Absent, the
   * second judge sees exactly what the primary sees.
   */
  secondJudgeValue?: unknown[];
  /**
   * Evidence from a second-judge call the caller already made (cascade
   * preflight). Attached instead of dispatching another decisions call, so
   * cascade mode issues exactly one second-judge request per check.
   */
  prefetchedSecondJudge?: SecondJudgeEvidence;
}): Promise<JudgeCallResult> {
  const wire = resolveJudgeWire({
    baseURL: args.baseURL,
    model: args.model,
    provider: args.provider,
  });
  const baseURL = defaultJudgeBaseURL(args.baseURL, wire);
  // Computed for both wires so the header construction below can read
  // auth.asBearer without a wire/auth correlation TypeScript cannot prove.
  const auth = wire === "anthropic" ? anthropicAuth(args.apiKey) : { apiKey: undefined, asBearer: false };
  const apiKey = wire === "anthropic" ? auth.apiKey : defaultJudgeAPIKey(args.apiKey);
  // Before the second judge is dispatched: a bad value must cost no request.
  const temperature = judgeTemperature(args.temperature, wire);

  const { briefingText, instructionText, systemPromptText, deliverableText, secondJudgeState, secondJudgeProjected } =
    buildJudgePromptParts({
      values: args.values,
      instruction: args.instruction,
      ...(args.prompt ? { prompt: args.prompt } : {}),
      ...(args.context ? { context: args.context } : {}),
      ...(args.secondJudgeValue !== undefined ? { secondJudgeValue: args.secondJudgeValue } : {}),
    });

  // Second grader (opt-in): dispatch alongside the primary call so its
  // sub-second latency adds nothing to the check. The state is exactly what
  // the primary judge sees — unless the call projected a `secondJudgeValue`
  // because the full value exceeds the second judge's context; then the
  // second judge grades the projection and the evidence says so. It can
  // never change the verdict — the evidence is attached and the check
  // moves on regardless of its outcome.
  const secondJudgeModel = resolveSecondJudgeModel();
  const secondJudgePromise = args.prefetchedSecondJudge
    ? Promise.resolve(args.prefetchedSecondJudge)
    : secondJudgeModel
      ? callSecondJudge({
          state: secondJudgeState,
          model: secondJudgeModel,
          baseURL: resolveSecondJudgeBaseURL(baseURL),
          apiKey: resolveSecondJudgeAPIKey(apiKey),
          ...(secondJudgeProjected ? { projected: true } : {}),
        })
      : undefined;

  // The cached prefix is model + briefing + system blocks; the varying
  // instruction lives in the user message, so it's excluded from the key.
  // The briefing must be part of the key: once prompts vary per task, two
  // different briefings grading one deliverable would otherwise collide (#161).
  const cacheKey = `${args.model}\u0000${briefingText}\u0000${deliverableText}`;
  // Anthropic Messages API: the system prompt is a top-level param (content
  // blocks with cache_control — native prompt caching, not the OpenRouter
  // passthrough the OpenAI-shaped body relies on), `max_tokens` is required,
  // and there is no `response_format` — the tolerant parser reads the JSON
  // verdict out of the text blocks. Non-streaming: the verdict is one short
  // JSON object, so the SSE keepalive dance buys nothing (see
  // readAnthropicCompletion).
  const anthropicRequestBody = (): string =>
    JSON.stringify({
      model: args.model,
      max_tokens: ANTHROPIC_JUDGE_MAX_TOKENS,
      ...(temperature !== undefined ? { temperature } : {}),
      system: [
        { type: "text", text: briefingText },
        { type: "text", text: deliverableText, cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: instructionText }],
    });
  const anthropicHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(apiKey !== undefined
      ? auth.asBearer
        ? { Authorization: `Bearer ${apiKey}` }
        : { "x-api-key": apiKey }
      : {}),
  };
  const requestBody = (stream: boolean, schema: boolean): string =>
    JSON.stringify({
      model: args.model,
      prompt_cache_key: promptCacheKey(cacheKey),
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: briefingText },
            {
              type: "text",
              text: deliverableText,
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        { role: "user", content: instructionText },
      ],
      ...(temperature !== undefined ? { temperature } : {}),
      response_format: schema ? judgeResponseFormat() : JSON_OBJECT_FORMAT,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    });

  type AttemptResult =
    | { kind: "completion"; completion: JudgeCompletion }
    | {
        kind: "unavailable";
        error: JudgeUnavailableError;
        retryable: boolean;
        retryDelayMs?: number;
        /** The endpoint rejected the streaming fields; retry without them. */
        streamRejected?: boolean;
        /** The endpoint rejected `json_schema`; retry with `json_object`. */
        schemaRejected?: boolean;
        /** The stream fell into a repetition loop and was cut. */
        loop?: true;
      };

  // One attempt: bounded by the first-data window until the first `data:`
  // chunk, then by the idle bound, and throughout by the call's runaway
  // deadline.
  const attempt = async (
    stream: boolean,
    schema: boolean,
    maxDeadline: number,
  ): Promise<AttemptResult> => {
    const controller = new AbortController();
    const expire = (reason: string, name: string) => () =>
      controller.abort(new DOMException(reason, name));
    const firstDataMs = judgeFirstDataTimeoutMs();
    const runaway = setTimeout(
      expire(
        `still streaming after ${Math.round(judgeMaxDurationMs() / 1000)}s (APO_JUDGE_MAX_DURATION_MS)`,
        "TimeoutError",
      ),
      Math.max(maxDeadline - Date.now(), 0),
    );
    let waiting: ReturnType<typeof setTimeout> | undefined = setTimeout(
      expire(
        `no data within ${Math.round(firstDataMs / 1000)}s (APO_JUDGE_TIMEOUT_MS)`,
        "FirstDataTimeoutError",
      ),
      firstDataMs,
    );
    const stalled = expire(`no data for ${JUDGE_IDLE_TIMEOUT_MS / 1000}s`, "IdleTimeoutError");
    let idle: ReturnType<typeof setTimeout> | undefined;
    const onData = (): void => {
      clearTimeout(waiting);
      waiting = undefined;
      clearTimeout(idle);
      idle = setTimeout(stalled, JUDGE_IDLE_TIMEOUT_MS);
    };

    try {
      let response: Response;
      try {
        response =
          wire === "anthropic"
            ? // Plain fetch: the Anthropic body never carries prompt_cache_key,
              // so the resend wrapper would be a pass-through.
              await fetch(`${baseURL}/v1/messages`, {
                method: "POST",
                signal: controller.signal,
                headers: anthropicHeaders,
                body: anthropicRequestBody(),
              })
            : await fetchWithPromptCacheKey(`${baseURL}/chat/completions`, {
                method: "POST",
                signal: controller.signal,
                headers: {
                  "Content-Type": "application/json",
                  ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                  // OpenRouter's routing report is opt-in per request, and it
                  // is the only way a judge on it can say who served the call.
                  ...(baseURL.includes("openrouter.ai")
                    ? { "X-OpenRouter-Metadata": "enabled" }
                    : {}),
                },
                body: requestBody(stream, schema),
              });
      } catch (error) {
        return transportFailure("Judge request failed", controller.signal.reason ?? error);
      }

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        return {
          kind: "unavailable",
          error: new JudgeUnavailableError(`Judge API ${response.status}: ${body.slice(0, 200)}`),
          retryable: isRetryableStatus(response.status),
          ...(isRetryableStatus(response.status)
            ? { retryDelayMs: retryDelayMs(response.headers.get("retry-after")) }
            : {}),
          // Name the field, not the word: gateways echo request params in
          // unrelated 400 bodies.
          ...(stream && response.status === 400 && /stream_options|["'`]stream["'`]/.test(body)
            ? { streamRejected: true }
            : {}),
          ...(schema && response.status === 400 && /json_schema|response_format/.test(body)
            ? { schemaRejected: true }
            : {}),
        };
      }

      // Content has no diversity rule: it is the JSON verdict, short and
      // shaped by the schema.
      const guards = isJudgeLoopGuardEnabled()
        ? {
            reasoning: new RepetitionGuard({ diversity: true }),
            content: new RepetitionGuard({ diversity: false }),
          }
        : undefined;
      try {
        const completion =
          wire === "anthropic"
            ? await readAnthropicCompletion(response)
            : await readCompletion(response, onData, guards);
        return {
          kind: "completion",
          completion: {
            ...completion,
            serving: servingFromResponse(
              completion.openrouterMetadata
                ? { openrouter_metadata: completion.openrouterMetadata }
                : {},
              response.headers,
            ),
          },
        };
      } catch (error) {
        if (error instanceof JudgeReasoningLoopError) {
          return { kind: "unavailable", error, retryable: true, loop: true };
        }
        return transportFailure("Judge response failed", controller.signal.reason ?? error);
      }
    } finally {
      clearTimeout(runaway);
      clearTimeout(waiting);
      clearTimeout(idle);
      // Release the connection on every exit, including a thrown error chunk
      // whose stream the server has not closed. A no-op once the body is read.
      controller.abort();
    }
  };

  // No verdict came back: an empty reply, a provider that reports zero output
  // tokens (a stream cut mid-generation can return a stub like "[" with
  // completion_tokens: 0), or a reply stopped early (length, content filter,
  // provider error) whose JSON didn't complete. (Only guard on tokens when
  // the provider actually reported usage; absent usage means "unknown", not
  // "zero".) A stopped-early reply that still parses is a verdict and is kept.
  const isTruncated = ({ text, usage, finishReason }: JudgeCompletion): boolean => {
    if (!text.trim()) return true;
    if (usage !== undefined && usage.completion_tokens === 0) return true;
    if (finishReason !== "length" && finishReason !== "content_filter" && finishReason !== "error") {
      return false;
    }
    try {
      JSON.parse(text);
      return false;
    } catch {
      return true;
    }
  };

  return runWithSharedPrefix(cacheKey, async () => {
    const startedAt = Date.now();
    const deadline = startedAt + judgeMaxDurationMs();

    // An endpoint that rejects the streaming fields or `json_schema` gets the
    // same request without them. Each can be dropped once, and neither spends
    // the retry below.
    let stream = true;
    let schema = true;
    let result = await attempt(stream, schema, deadline);
    while (result.kind === "unavailable" && (result.streamRejected || result.schemaRejected)) {
      if (result.streamRejected) stream = false;
      if (result.schemaRejected) schema = false;
      result = await attempt(stream, schema, deadline);
    }

    // Attempts cut for a repetition loop, surfaced on the judge metadata.
    let loops = result.kind === "unavailable" && result.loop ? 1 : 0;

    // No verdict is never a FAIL: a truncated reply, or one without a boolean
    // `pass` (an endpoint that ignored the schema), gets one more draw.
    const noVerdict = (r: AttemptResult): boolean =>
      r.kind === "completion" &&
      (isTruncated(r.completion) || judgeVerdict(r.completion.text) === undefined);
    const retryable = result.kind === "unavailable" && result.retryable;
    if (noVerdict(result) || retryable) {
      const delay =
        result.kind === "unavailable" && result.retryDelayMs !== undefined
          ? result.retryDelayMs
          : JUDGE_RETRY_DELAY_MS;
      if (deadline - Date.now() - delay >= JUDGE_MIN_RETRY_BUDGET_MS) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        const first = result;
        result = await attempt(stream, schema, deadline);
        if (result.kind === "unavailable" && result.loop) loops++;
        // Keep the original cause visible when the retry fails too.
        if (result.kind === "unavailable" && first.kind === "unavailable") {
          result = {
            ...result,
            error: new JudgeUnavailableError(
              `${first.error.message} (retry: ${result.error.message})`,
            ),
          };
        }
      }
    }
    const judgeMetadata = async (completion?: JudgeCompletion): Promise<JudgeMetadata> => ({
      model: args.model,
      // The model that actually judged, when the gateway fell back to a
      // different one than requested.
      ...(completion?.servedModel && completion.servedModel !== args.model
        ? { served_model: completion.servedModel }
        : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      contract: judgeContractInUse(),
      prompt: { system: systemPromptText, user: instructionText },
      ...(completion
        ? { response: completion.text, tokens: parseJudgeUsage(completion.usage) }
        : {}),
      latency_ms: Date.now() - startedAt,
      secondJudge: await secondJudgePromise,
      ...(loops > 0 ? { reasoning_loops: loops } : {}),
    });

    // The judge looped on its last draw: no verdict, and not the provider's
    // fault either — recorded as a judge error (rejudge redoes it), with the
    // metadata so the run shows the call looped.
    if (result.kind === "unavailable" && result.loop) {
      return {
        pass: false,
        reasoning:
          "Judge reasoning loop — the judge's stream degenerated into repetition " +
          `and was cut${loops > 1 ? ", on the retry too" : ""} (${result.error.message}). ` +
          "The verdict is unknown, so this check is " +
          "recorded as a judge error, not a verdict.",
        judge: await judgeMetadata(),
        unavailable: true,
      };
    }
    if (result.kind === "unavailable") throw result.error;

    const judge = await judgeMetadata(result.completion);
    const { serving } = result.completion;
    const served = serving?.provider ? { serving } : {};

    if (isTruncated(result.completion)) {
      return {
        pass: false,
        reasoning:
          "Judge returned an empty or truncated response — likely a transient " +
          "provider failure. The verdict is unknown, so this check is recorded " +
          "as a judge error, not a verdict.",
        judge,
        ...served,
        unavailable: true,
      };
    }

    // Parsed tolerantly: models wrap JSON in markdown fences or add prose
    // around it, so try the raw text, then strip fences, then the first {...}.
    const verdict = judgeVerdict(result.completion.text);
    if (verdict === undefined) {
      return {
        pass: false,
        reasoning:
          "Judge reply carried no verdict (no boolean `pass`). The verdict is " +
          "unknown, so this check is recorded as a judge error, not a verdict. " +
          "The raw reply is on the judge metadata.",
        judge,
        ...served,
        unavailable: true,
      };
    }
    return { ...verdict, judge, ...served };
  });
}

/**
 * A fetch or body-read failure. Hitting the call's runaway deadline already
 * spent the whole budget, so that alone is not retried. A stalled stream (idle
 * bound) or one that never started (first-data bound) is transient, like a cut
 * connection, and gets the retry while the runaway budget allows.
 */
function transportFailure(
  prefix: string,
  error: unknown,
): { kind: "unavailable"; error: JudgeUnavailableError; retryable: boolean } {
  if (error instanceof JudgeUnavailableError) {
    return { kind: "unavailable", error, retryable: true };
  }
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  return {
    kind: "unavailable",
    error: new JudgeUnavailableError(
      `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
    ),
    retryable: !timedOut,
  };
}

/**
 * The scope parts a caller knows before the instruction — `instruction` is
 * merged in here, so callers never duplicate it.
 */
export type JudgeCallContext = Omit<JudgeContext, "instruction">;

/**
 * Everything both judge paths need from one graded call: the primary's
 * prompt frame, the cached-prefix deliverable text, and the exact state the
 * second judge sees. Shared by `callJudge` (dual mode) and the cascade
 * preflight so the two paths can never drift apart on what the second
 * judge was shown.
 */
export type JudgePromptParts = {
  briefingText: string;
  instructionText: string;
  /** Briefing + full deliverable text — the primary judge's system prompt. */
  systemPromptText: string;
  /** The deliverable block alone (cache-prefix key component). */
  deliverableText: string;
  /** Briefing + second-judge deliverable + instruction — the decision state. */
  secondJudgeState: string;
  /** True when the state grades a `secondJudgeValue` projection. */
  secondJudgeProjected: boolean;
};

/**
 * Build the prompt frame for one judge call. With no builder (or a builder
 * that returns nothing) this is today's prompt byte-for-byte, so no existing
 * score moves until a caller opts in (#161 compatibility).
 */
export function buildJudgePromptParts(args: {
  values: unknown[];
  instruction: string;
  prompt?: JudgePromptBuilder;
  context?: JudgeCallContext;
  secondJudgeValue?: unknown[];
}): JudgePromptParts {
  // Structure the request so the (often huge) deliverable is a cacheable
  // prefix and only the small per-criterion instruction varies. Many criteria
  // judge the same deliverable; without a cache breakpoint the deliverable is
  // re-billed in full on every call. cache_control is an Anthropic/Gemini
  // extension that OpenRouter passes through, and is ignored harmlessly by
  // providers without prompt caching. See issue #21.
  const deliverableText = `Values to evaluate:\n${formatJudgeValues(args.values)}`;
  const { briefingText, instructionText } = assembleBriefing(args);
  const secondJudgeProjected = args.secondJudgeValue !== undefined;
  const secondJudgeValues = args.secondJudgeValue ?? args.values;
  const secondJudgeDeliverableText = `Values to evaluate:\n${formatJudgeValues(secondJudgeValues)}`;
  return {
    briefingText,
    instructionText,
    systemPromptText: `${briefingText}\n\n${deliverableText}`,
    deliverableText,
    secondJudgeState: `${briefingText}\n\n${secondJudgeDeliverableText}\n\n${instructionText}`,
    secondJudgeProjected,
  };
}

/**
 * Resolve the briefing + user text for one judge call. With no builder (or a
 * builder that returns nothing) this is today's prompt byte-for-byte, so no
 * existing score moves until a caller opts in (#161 compatibility).
 */
function assembleBriefing(args: {
  instruction: string;
  prompt?: JudgePromptBuilder;
  context?: JudgeCallContext;
}): { briefingText: string; instructionText: string } {
  if (!args.prompt) {
    return {
      briefingText: judgeSystemPrompt(),
      instructionText: `Instruction:\n${args.instruction}`,
    };
  }

  const ctx: JudgeContext = {
    taskId: args.context?.taskId ?? "",
    checkName: args.context?.checkName ?? "",
    ...(args.context?.taskDescription !== undefined
      ? { taskDescription: args.context.taskDescription }
      : {}),
    ...(args.context?.deliverableNames !== undefined &&
      args.context.deliverableNames.length > 0
      ? { deliverableNames: args.context.deliverableNames }
      : {}),
    instruction: args.instruction,
  };
  const built = args.prompt(ctx);

  const system = built.system?.trim();
  const user = built.user?.trim();
  return {
    // The SDK appends its own response contract to any custom briefing.
    briefingText: system
      ? `${system}\n\n${judgeResponseContract()}`
      : judgeSystemPrompt(),
    instructionText: user ?? `Instruction:\n${args.instruction}`,
  };
}
