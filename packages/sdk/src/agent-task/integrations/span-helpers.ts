/**
 * Shared span-emission helpers for the tracing integrations.
 *
 * The OpenAI and Anthropic wrappers both need to:
 * 1. Create a GENERATION span before the LLM call
 * 2. End it with text/tokens/latency after the response
 * 3. Emit a TOOL span for each tool call in the response
 *
 * These helpers keep that logic in one place so the wrappers stay thin.
 *
 * @internal
 */

import type { AgentTaskTraceContext } from "../tracing.ts";

function monotonicNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function safeParse(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Emit a GENERATION span + TOOL spans for a completed LLM call.
 *
 * Both wrappers call this after the SDK returns the response. It:
 * 1. Ends the GENERATION span (created by {@link startGeneration}) with
 *    text, token counts, and latency.
 * 2. Emits a TOOL span per tool call, so `t.calledTool(name)` works.
 */
export function emitGenerationAndTools(
  trace: AgentTaskTraceContext,
  genSpanId: string,
  genStartedAt: number,
  opts: {
    text?: string;
    promptTokens?: number;
    completionTokens?: number;
    /** Reasoning tokens, when the provider reports the dimension. */
    reasoningTokens?: number;
    /** The model that actually served the call (response `model` field). */
    servedModel?: string;
    /** The gateway the harness called (response metadata/headers): the
     * instrumentation's provider flavor, distinct from the host below. */
    servedProvider?: string;
    /** The upstream that executed the call, when the gateway names it
     * (OpenRouter's selected endpoint, LiteLLM's api-base host). This is
     * the only source of serving_host: the gateway name above is an API
     * provider, and copying it there would break host filters. */
    servedHost?: string;
    servedRoute?: string;
    toolCalls?: Array<{ name: string; input?: unknown }>;
    taskId?: string;
    turnNumber?: number;
    error?: { message: string };
  },
): void {
  const latency = round3(monotonicNowMs() - genStartedAt);
  const isError = !!opts.error;

  // End the GENERATION span
  trace.endSpan(genSpanId, {
    latency_ms: latency,
    prompt_tokens: opts.promptTokens,
    completion_tokens: opts.completionTokens,
    reasoning_tokens: opts.reasoningTokens,
    served_model: opts.servedModel,
    // A gateway that names itself is the service the harness called, which
    // a baseURL on the operator's own domain could not say.
    ...(opts.servedProvider
      ? { provider: opts.servedProvider, api_provider: opts.servedProvider }
      : {}),
    // serving_host is only the upstream the gateway names; the gateway
    // itself is the API provider and must never land here.
    ...(opts.servedHost ? { serving_host: opts.servedHost } : {}),
    ...(opts.servedRoute ? { route: opts.servedRoute } : {}),
    output: {
      ...(opts.text !== undefined ? { text: opts.text } : {}),
      ...(opts.error ? { error: opts.error.message } : {}),
    },
    ...(isError
      ? { level: "ERROR" as const, status_message: opts.error!.message }
      : {}),
  });

  // Emit TOOL spans (only on success — errors are captured on the GENERATION span)
  if (!isError && opts.toolCalls) {
    for (const tc of opts.toolCalls) {
      const toolSpanId = trace.createSpan({
        task_id: opts.taskId ?? "trace",
        parent_call_id: genSpanId,
        step_name: tc.name,
        observation_type: "TOOL",
        ...(tc.input !== undefined
          ? {
              input:
                tc.input && typeof tc.input === "object"
                  ? (tc.input as Record<string, unknown>)
                  : { value: tc.input },
            }
          : {}),
        metadata: { toolName: tc.name },
      });
      trace.endSpan(toolSpanId, {});
    }
  }
}

/**
 * Resolve the serving host a client actually talks to, from its baseURL.
 *
 * The vendor default (no baseURL) means the SDK's own endpoint. A custom
 * baseURL is the serving host itself — for a known gateway the provider is
 * its name; for anything else the registered domain is the provider and the
 * full host the route, which is exactly the split the backend stores
 * (`gen_ai.provider.name` / `apo.llm.route`, issue #307). Local/private
 * hosts are proxies in front of an unknown backend — report nothing rather
 * than a wrong host.
 */
export function servingHostFromBaseURL(
  baseURL: unknown,
  defaultVendor?: string,
): { provider?: string; route?: string } {
  if (typeof baseURL !== "string" || baseURL.trim() === "") {
    return defaultVendor ? { provider: defaultVendor } : {};
  }
  let host: string;
  try {
    host = new URL(baseURL).hostname;
  } catch {
    return defaultVendor ? { provider: defaultVendor } : {};
  }
  if (
    host === "localhost" ||
    /^(127\.|0\.0.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  ) {
    // A private host is a gateway in front of an unknown backend. An
    // operator can name it once via APO_SERVING_GATEWAY (e.g. "litellm")
    // instead of every run reporting "unknown".
    const named = process.env.APO_SERVING_GATEWAY?.trim();
    return named ? { provider: named } : {};
  }
  const known: Record<string, string> = {
    "api.openai.com": "openai",
    "api.anthropic.com": "anthropic",
    "openrouter.ai": "openrouter",
    "api.fireworks.ai": "fireworks",
    "api.groq.com": "groq",
    "api.cerebras.ai": "cerebras",
    "api.deepseek.com": "deepseek",
    "api.mistral.ai": "mistral",
    "api.x.ai": "xai",
    "api.together.xyz": "together",
    "generativelanguage.googleapis.com": "google",
  };
  const provider = known[host];
  if (provider) return { provider };
  const labels = host.split(".");
  if (labels.length < 2) return {};
  return { provider: labels.slice(-2).join("."), route: host };
}

/**
 * Derive the serving host a gateway reports about itself, from the response.
 *
 * Gateways in front of many backends know exactly which one served a call;
 * the baseURL only ever names the gateway. Priority:
 *   1. OpenRouter's opt-in `openrouter_metadata.endpoints.available[selected]`
 *      (send `X-OpenRouter-Metadata: enabled` to receive it).
 *   2. LiteLLM's response headers. The route is `x-litellm-model-group`,
 *      the name the proxy's config gives the deployment group, and without
 *      it `x-litellm-model-id` (the deployment). The host is
 *      `x-litellm-model-api-base` (the upstream actually called); a route
 *      that sends none is recognised by the upstream's own response headers,
 *      which LiteLLM passes on under an `llm_provider-` prefix.
 * Returns {} when the gateway reports nothing — unknown stays unknown.
 */
export function servingFromResponse(
  response: {
    openrouter_metadata?: {
      endpoints?: {
        available?: Array<{ provider?: unknown; selected?: unknown }>;
      };
    };
  },
  headers?: { get(name: string): string | null } | null,
): { provider?: string; host?: string; route?: string } {
  const endpoints = response?.openrouter_metadata?.endpoints?.available;
  if (Array.isArray(endpoints)) {
    const selected = endpoints.find(
      (e) => e && typeof e === "object" && e.selected === true,
    );
    const upstream =
      selected && typeof (selected as { provider?: unknown }).provider === "string"
        ? (selected as { provider: string }).provider
        : undefined;
    if (upstream) {
      return {
        provider: "openrouter",
        host: upstream,
        route: `openrouter:${upstream}`,
      };
    }
  }
  const litellmId = headers?.get?.("x-litellm-model-id");
  if (typeof litellmId === "string" && litellmId) {
    const upstream = headers?.get?.("x-litellm-model-api-base");
    const host =
      (typeof upstream === "string" && upstream ? safeUrlHost(upstream) : undefined) ??
      LITELLM_UPSTREAM_HEADERS.find(({ header }) => headers?.get?.(header))?.host;
    const group = headers?.get?.("x-litellm-model-group");
    const deployment = host ? `litellm:${litellmId}@${host}` : `litellm:${litellmId}`;
    return {
      provider: "litellm",
      ...(host ? { host } : {}),
      route: typeof group === "string" && group ? group : deployment,
    };
  }
  return {};
}

/** Bedrock's request id carries no region, so its host is a label. */
const LITELLM_UPSTREAM_HEADERS: ReadonlyArray<{ header: string; host: string }> = [
  { header: "llm_provider-anthropic-organization-id", host: "api.anthropic.com" },
  { header: "llm_provider-x-amzn-requestid", host: "bedrock" },
];

function safeUrlHost(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Create a GENERATION span before the LLM call.
 * Returns `{ spanId, startedAt }` to pass to {@link emitGenerationAndTools}.
 */
export function startGeneration(
  trace: AgentTaskTraceContext,
  opts: {
    model: string;
    system?: string;
    messages?: unknown;
    parentSpanId?: string;
    taskId?: string;
    turnNumber?: number;
    /** Serving host attributes for this generation (issue #307). */
    provider?: string;
    /** Service the harness calls (vendor or gateway name), emitted as
     * `apo.llm.api_provider`. */
    apiProvider?: string;
    route?: string;
  },
): { spanId: string; startedAt: number } {
  const spanId = trace.createSpan({
    task_id: opts.taskId ?? "trace",
    parent_call_id: opts.parentSpanId ?? trace.rootSpanId,
    step_name: "agent.generate",
    model: opts.model,
    provider: opts.provider,
    api_provider: opts.apiProvider,
    route: opts.route,
    observation_type: "GENERATION",
    input: {
      ...(opts.system !== undefined ? { system: opts.system } : {}),
      ...(opts.messages !== undefined ? { messages: opts.messages } : {}),
    },
    metadata: {
      ...(opts.turnNumber !== undefined ? { turnNumber: opts.turnNumber } : {}),
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
    },
  });
  return { spanId, startedAt: monotonicNowMs() };
}

// Re-export safeParse for the wrappers (OpenAI arguments is a JSON string)
export { safeParse };
