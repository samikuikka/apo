// Trace & Span parameter types shared by the tracing surface
// (`tracing.ts`, `otel-trace-client.ts`, `projection-tee.ts`).

export interface CreateTraceParams {
  id?: string;
  project: string;
  task_id?: string;
  flow_name?: string;
  version?: string;
  user_id?: string;
  session_id?: string;
  environment?: string;
  external_id?: string;
  tags?: string[];
  run_metadata?: Record<string, unknown>;
}

export interface CreateSpanParams {
  id?: string;
  project: string;
  task_id: string;
  run_id?: string;
  parent_call_id?: string;
  flow_name?: string;
  step_name?: string;
  step_index?: number;
  version?: string;
  model?: string;
  /** Serving provider of the model, emitted as `gen_ai.provider.name` so
   * runs can be labeled and compared by host (issue #307). Only set when
   * actually known (vendor SDK or baseURL) — never guessed from the model
   * id; the backend renders absent as unknown. */
  provider?: string;
  /** The service the harness actually calls (vendor or gateway name
   * resolved from the client's baseURL), emitted as `apo.llm.api_provider`.
   * Distinct from the serving host: traffic through a gateway reports the
   * gateway here and the host only when the response names it. */
  api_provider?: string;
  /** Start-time serving-host evidence (e.g. declared through the AI SDK's
   * telemetry metadata), emitted as `apo.llm.serving_host`. */
  serving_host?: string;
  /** Finer-grained serving route (e.g. a custom gateway host), emitted as
   * `apo.llm.route`. */
  route?: string;
  /** Overrides the default request-accounting marker for GENERATION
   * spans. Default is `request` (one span = one physical provider call);
   * pass `aggregate` when the span wraps several physical requests (an
   * AI SDK `generateText`/`streamText` loop whose `doGenerate` children
   * are the requests), or the rollups count the loop twice. */
  request_kind?: "request" | "aggregate";
  /** Tool name for TOOL observations; emitted as `gen_ai.tool.name`. */
  tool_name?: string;
  input?: Record<string, unknown>;
  messages?: Record<string, unknown>[];
  output?: Record<string, unknown>;
  observation_type?: "GENERATION" | "SPAN" | "TOOL" | "CHAIN" | "RETRIEVER" | "EVALUATOR" | "EMBEDDING" | "GUARDRAIL" | "AGENT" | "SKILL";
  level?: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
  user_id?: string;
  metadata?: Record<string, unknown>;
}

export interface EndSpanParams {
  id: string;
  output?: Record<string, unknown>;
  latency_ms?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Reasoning/thinking tokens, when the provider reports them as a distinct
   * dimension. Omit when unreported — unknown must stay unknown, not zero. */
  reasoning_tokens?: number;
  /** Prompt tokens read from the provider's prompt cache. Setting either cache
   * field declares `prompt_tokens` the whole prompt, cached tokens included
   * (OTel GenAI semconv), whatever the model's own API reports; the span then
   * carries `apo.usage.input_includes_cache` so the backend prices it that way. */
  cache_read_tokens?: number;
  /** Prompt tokens written to the provider's prompt cache; part of
   * `prompt_tokens` like `cache_read_tokens`. */
  cache_creation_tokens?: number;
  /** The model the provider reports as having served the call (the response's
   * `model` field), emitted as `gen_ai.response.model`. A gateway fallback
   * (LiteLLM router, OpenRouter provider fallback) can serve a different
   * model than requested — this is the only field that tells them apart. */
  served_model?: string;
  /** Serving host learned from the response itself (gateway metadata or
   * response headers), emitted as `gen_ai.provider.name`. Set at end time
   * when the gateway reports it — more truthful than any baseURL guess. */
  provider?: string;
  /** The host that executed inference, learned from the response (gateway
   * metadata/headers), emitted as `apo.llm.serving_host`. Never copied
   * from the API provider: gateways make that implication unsafe. */
  serving_host?: string;
  /** The service the harness calls, learned from a child step span's
   * telemetry metadata (the AI SDK puts base telemetry attributes on
   * doGenerate/doStream children, not the parent wrapper), emitted as
   * `apo.llm.api_provider`. */
  api_provider?: string;
  /** Finer-grained serving route learned from the response (e.g. a LiteLLM
   * deployment id), emitted as `apo.llm.route`. */
  route?: string;
  status_message?: string;
  level?: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
  metadata?: Record<string, unknown>;
}

export interface TraceRunRootSpanOptions
  extends Omit<CreateSpanParams, "project" | "run_id" | "parent_call_id"> {}

export interface TraceRunOptions extends Omit<CreateTraceParams, "project"> {
  project?: string;
  rootSpan?: TraceRunRootSpanOptions;
}

export interface TraceStepOptions
  extends Omit<CreateSpanParams, "project" | "task_id" | "run_id" | "output"> {
  task_id?: string;
  summarize?: (result: unknown) => Record<string, unknown> | undefined;
  /**
   * Post-hoc token-usage extractor — the usage sibling of `summarize`, for
   * spans whose token counts are only known after the work (e.g. judge
   * spans, whose usage rides the judged result). Applied when the span ends;
   * the extracted counts become `gen_ai.usage.*` span attributes.
   * `served_model` (the model the provider reports as having served the
   * call) becomes `gen_ai.response.model` — a gateway fallback diverges
   * from the requested model, and this is the only field that tells them
   * apart. `provider`, `api_provider`, `serving_host` and `route` are what
   * a gateway's response reported about who served the call, and replace
   * what the span started with.
   */
  usage?: (
    result: unknown,
  ) => {
    prompt_tokens?: number;
    completion_tokens?: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
    served_model?: string;
    provider?: string;
    api_provider?: string;
    serving_host?: string;
    route?: string;
  } | undefined;
}

export interface TraceEventOptions
  extends Omit<CreateSpanParams, "project" | "task_id" | "run_id"> {
  task_id?: string;
  latency_ms?: number;
}

export interface TraceRunContext {
  runId: string;
  rootSpanId: string;
  step<T>(options: TraceStepOptions, fn: (spanId: string) => Promise<T>): Promise<T>;
  recordEvent(options: TraceEventOptions): string;
  endRoot(params?: Omit<EndSpanParams, "id">): void;
  traceTool<T>(name: string, params: Record<string, unknown>, fn: () => Promise<T>): Promise<T>;
  traceRetriever<T>(query: string, fn: () => Promise<T>): Promise<T>;
  traceChain<T>(name: string, fn: () => Promise<T>): Promise<T>;
  traceAgent<T>(name: string, fn: () => Promise<T>): Promise<T>;
  traceGuardrail<T>(name: string, fn: () => Promise<T>): Promise<T>;
  traceEmbedding<T>(model: string, input: unknown, fn: () => Promise<T>): Promise<T>;
  score(params: CreateScoreParams): Promise<void>;
}

export interface CreateScoreParams {
  name: string;
  value: number | string | boolean;
  dataType?: "NUMERIC" | "CATEGORICAL" | "BOOLEAN";
  source?: "API" | "EVAL";
  configId?: number;
  comment?: string;
  observationId?: string;
}
