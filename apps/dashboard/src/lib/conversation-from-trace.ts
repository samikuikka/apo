/**
 * Derive a flat chat-style conversation from a trace.
 *
 * The task-run page used to render "Conversation History" from `transcript_json`,
 * a coarse SDK-emitted blob that collapsed each agent turn into a single
 * message. That blob is structurally a turn summary, not a conversation, so a
 * multi-step turn rendered as exactly one message.
 *
 * The trace is the real source of truth. Each GENERATION call's `input.messages`
 * is the full prompt the LLM received — for agentic loops that includes every
 * accumulated prior turn (system, user, assistant, tool-call, tool-result). The
 * last such generation therefore saw the most context, so its input plus its own
 * output reply is the complete conversation. No cross-call deduplication of
 * accumulated history is needed.
 *
 * "Last such generation" is load-bearing: the chronologically last generation in
 * a trace is not necessarily the agent's. A task harness traces its own
 * scaffolding into the same trace — an LLM judge, a simulated-user turn, a
 * conversation-finished check — and those spans run AFTER the agent's last
 * turn. The OTel client wraps their non-chat payloads into messages arrays too
 * (a judge's `{model, instruction}` input becomes a fake system message, its
 * verdict a fake assistant message), so "newest generation with messages"
 * selects the judge call and the transcript renders a 2-message exchange
 * instead of the agent's conversation (issue #412). Selection is therefore
 * allowlist-first: generations the SDK names as the agent's own
 * (`agent.generate`, `ai.generateText`, `ai.streamText`) are preferred over
 * everything else, and only traces with no such generation (imports, agents
 * that name their own spans) fall back to the newest-with-messages rule with
 * harness-owned calls (marked `apo.harness`, or named `judge:*` / `t.agent:*`)
 * excluded.
 *
 * Messages are already normalized to OpenAI shape by the backend
 * (`normalize_genai_message` in `otel_normalization/_shared.py`).
 *
 * **Provider-native I/O fallback (issue #47):** traces whose calls carry
 * provider-native content blocks (e.g. Anthropic `[{type:"text", text:…}]`)
 * under `input`/`output`, not OpenAI `messages` arrays — the shape historical
 * Langfuse imports landed and any generic OTLP producer can emit. When the
 * primary path finds no messages, the fallback
 * walks the ordered call sequence and reconstructs the conversation by
 * extracting text from each call's raw I/O.
 */

import type { LoggedCall, TraceDetail } from "@/components/trace-detail/contexts";
import { getSemanticType } from "@/components/trace-detail/trace-utils";

/** A single chat message in OpenAI shape, as normalized by the backend. */
export interface ChatMessage {
  role: string;
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name: string; arguments: string };
  }>;
  name?: string;
  /** The model's reasoning, kept apart from what it said. */
  thinking?: string;
  /** Multimodal content parts (image/audio/file), if present in the source. */
  content_parts?: Array<Record<string, unknown>>;
}

const EMPTY: ConversationView = Object.freeze({ messages: [] });

export interface ConversationView {
  /** Ordered, deduplicated chat messages derived from the trace. */
  messages: ChatMessage[];
}

/**
 * Generation calls in backend call order — metadata-only, so it works on a
 * slim trace fetch where the I/O payloads are deferred.
 */
export function orderedGenerations(trace: TraceDetail): LoggedCall[] {
  return trace.calls.filter(isGeneration).sort(compareCallOrder);
}

/**
 * Span names that mark a generation as the agent's own chat completion.
 *
 * `agent.generate` is what the SDK's tracing paths name agent generations
 * (the OpenAI/Anthropic wrappers, the AI-SDK tracer, the OTel translators);
 * `ai.generateText` / `ai.streamText` are the raw Vercel AI SDK telemetry
 * names that reach the backend untranslated when a task ships them over
 * OTLP directly. Anything else claiming GENERATION is either harness
 * scaffolding (judges, simulated users — see {@link HARNESS_SPAN_PREFIXES})
 * or a foreign emitter, and must not win selection over a real agent turn.
 */
const AGENT_GENERATION_NAMES = new Set([
  "agent.generate",
  "ai.generateText",
  "ai.streamText",
]);

/**
 * Span-name prefixes that mark a generation as harness-owned. `judge:` spans
 * are `t.judge` calls (SDK-named); `t.agent:` spans wrap whole agent-session
 * checks. Their wrapped payloads form messages arrays but are not
 * conversation turns. Task-code harness spans (simulated-user turns,
 * finished-checks) have no SDK-given name; their emitter marks them
 * `apo.harness`, which arrives as {@link LoggedCall.harness}.
 */
const HARNESS_SPAN_PREFIXES = ["judge:", "t.agent:"];

function isAgentNamedGeneration(call: LoggedCall): boolean {
  return AGENT_GENERATION_NAMES.has(call.step_name ?? "");
}

function isHarnessOwnedGeneration(call: LoggedCall): boolean {
  if (call.harness) return true;
  const name = call.step_name ?? "";
  return HARNESS_SPAN_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** How many trailing generations to probe for a messages array before
 * falling back to the full-trace derivation. */
const MAX_GENERATION_PROBES = 6;

/**
 * Which generation calls to fetch full payloads for, in probe order, when
 * hunting the conversation on a slim trace — newest first, since the last
 * chat generation saw the whole accumulated conversation.
 *
 * Agent-named generations are probed exclusively when present, so any number
 * of trailing harness generations (judges, sim-users) cannot capture the
 * selection. Traces without an SDK-named agent generation (imports, foreign
 * emitters) fall back to a trailing window with harness-owned calls skipped —
 * the same layering as {@link deriveConversationFromTrace}'s primary path.
 */
export function conversationProbeOrder(generations: LoggedCall[]): LoggedCall[] {
  const agentGenerations = generations.filter(isAgentNamedGeneration);
  if (agentGenerations.length > 0) {
    return agentGenerations.slice(-MAX_GENERATION_PROBES).reverse();
  }
  return generations
    .filter((call) => !isHarnessOwnedGeneration(call))
    .slice(-MAX_GENERATION_PROBES)
    .reverse();
}

/**
 * The conversation carried by ONE generation call (its accumulated input
 * messages plus its own output reply), or `[]` when the call recorded no
 * messages array. Feeding this the last chat generation reproduces the
 * primary path of `deriveConversationFromTrace` without needing every
 * other call's payload.
 */
export function conversationFromGeneration(call: LoggedCall): ChatMessage[] {
  const combined = [...readMessages(call.input), ...readMessages(call.output)];
  return combined.length > 0 ? dedupe(combined) : [];
}

/**
 * Reconstruct the conversation view from a trace's generation calls.
 *
 * Returns `{ messages: [] }` when there is no trace, no generation calls, or
 * the calls carry no extractable content — callers render an empty state.
 */
export function deriveConversationFromTrace(
  trace: TraceDetail | null,
): ConversationView {
  if (!trace || trace.calls.length === 0) return EMPTY;

  const generations = trace.calls
    .filter((call) => isGeneration(call))
    .sort(compareCallOrder);
  if (generations.length === 0) return EMPTY;

  // Primary path: the last AGENT generation's accumulated messages array
  // (SDK-native traces where the backend normalizes gen_ai.*.messages to
  // OpenAI shape). Agent-named generations are preferred over everything
  // else because harness scaffolding traces in as GENERATION spans that run
  // after the agent's last turn and carry wrapped messages arrays of their
  // own (issue #412). Generations that carry no messages array are skipped
  // rather than ending the search — see the module comment.
  const lastWithMessages = (candidates: LoggedCall[]): LoggedCall | undefined => {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const call = candidates[i];
      if (
        readMessages(call.input).length > 0 ||
        readMessages(call.output).length > 0
      ) {
        return call;
      }
    }
    return undefined;
  };

  let last = lastWithMessages(generations.filter(isAgentNamedGeneration));
  if (!last) {
    // Foreign emitters name their generations something else; the newest
    // generation carrying messages still wins there, minus harness-owned
    // spans (a judge call would otherwise shadow the conversation).
    last = lastWithMessages(
      generations.filter((call) => !isHarnessOwnedGeneration(call)),
    );
  }
  if (last) {
    const combined = [...readMessages(last.input), ...readMessages(last.output)];
    if (combined.length > 0) {
      return { messages: dedupe(combined) };
    }
  }

  // Fallback (issue #47): imported traces carry provider-native content blocks,
  // not messages arrays. Walk the ordered call sequence and reconstruct the
  // conversation from raw I/O.
  const reconstructed = reconstructFromRawCalls(
    trace.calls.toSorted(compareCallOrder),
  );
  if (reconstructed.length === 0) return EMPTY;
  return { messages: reconstructed };
}

// ---------------------------------------------------------------------------
// Fallback: reconstruct from raw provider-native I/O (issue #47)
// ---------------------------------------------------------------------------

/**
 * Walk the ordered call sequence and build chat messages from raw input/output.
 *
 * Each GENERATION contributes an assistant message (from its output) and
 * optionally a user/tool-context message (from its input). Each TOOL call
 * contributes a tool-call + tool-result pair. Provider content blocks like
 * `[{type:"text", text:"…"}]` are flattened to text.
 */
function reconstructFromRawCalls(calls: LoggedCall[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const call of calls) {
    if (isGeneration(call)) {
      const inputText = extractText(call.input);
      if (inputText) {
        messages.push({ role: "user", content: inputText });
      }
      const outputText = extractText(call.output);
      if (outputText) {
        messages.push({ role: "assistant", content: outputText });
      }
    } else if (isToolCall(call)) {
      if (call.tool_name) {
        messages.push({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              type: "function",
              function: {
                name: call.tool_name,
                arguments: toolArguments(call),
              },
            },
          ],
        });
      }
      const resultText = extractText(call.tool_result ?? call.output);
      if (resultText) {
        // Name the result after the tool that produced it — without it the
        // transcript renders an anonymous "tool-result" row that the reader
        // cannot tie back to a call.
        messages.push({
          role: "tool",
          content: resultText,
          ...(call.tool_name ? { name: call.tool_name } : {}),
        });
      }
    }
  }
  return dedupe(messages);
}

/**
 * The arguments a TOOL call was invoked with, as a JSON string.
 *
 * `tool_parameters` is only populated when the emitter set
 * `gen_ai.tool.call.arguments` / `ai.toolCall.args`. Emitters that record the
 * arguments as the span's input instead leave it null, so fall back to `input` —
 * the mirror of how the result side falls back from `tool_result` to `output`.
 * Without the fallback every tool call renders as an empty `{}` box.
 */
function toolArguments(call: LoggedCall): string {
  const explicit = call.tool_parameters;
  const args =
    explicit && Object.keys(explicit).length > 0 ? explicit : call.input;
  if (args == null) return "";
  if (typeof args === "string") return args;
  return JSON.stringify(args);
}

/**
 * Extract a human-readable text string from a raw I/O value.
 *
 * Handles the shapes imported traces carry:
 * - String prompts → returned as-is
 * - Provider content-block arrays `[{type:"text", text:"…"}]` → joined text
 * - Dicts with `tool_results` → each result's `preview`/`text` joined
 * - Already-normalized `{messages: […]}` → skipped (primary path handles these)
 * - Other dicts → compact JSON
 */
function extractText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .flatMap((block) => {
        const text = extractTextFromBlock(block);
        return text ? [text] : [];
      })
      .join("\n")
      .trim();
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // Skip — the primary messages-array path handles this.
    if (Array.isArray(obj.messages)) return "";
    // Langfuse/Anthropic tool_results wrapper.
    if (Array.isArray(obj.tool_results)) {
      return obj.tool_results
        .flatMap((r) => {
          const text = extractTextFromBlock(r);
          return text ? [text] : [];
        })
        .join("\n")
        .trim();
    }
    // MCP tool-result envelope: {content: [{type:"text", text:"…"}], details: {…}}.
    // Serializing the envelope renders the payload as escaped JSON-in-JSON; the
    // blocks carry the readable text.
    if (Array.isArray(obj.content)) {
      const text = extractText(obj.content);
      if (text) return text;
    }
    // A single-field text envelope, e.g. {text: "…"} from a file-read tool.
    if (typeof obj.text === "string" && obj.text.trim()) return obj.text.trim();
    // Generic dict → compact JSON so content is never silently dropped.
    const json = JSON.stringify(value, null, 2);
    return json === "{}" ? "" : json;
  }
  return "";
}

/** Extract text from a single provider content block. */
function extractTextFromBlock(block: unknown): string {
  if (block == null) return "";
  if (typeof block === "string") return block;
  if (typeof block === "number" || typeof block === "boolean") return String(block);
  if (typeof block === "object" && block !== null) {
    const obj = block as Record<string, unknown>;
    // Anthropic / Bedrock: {type:"text"|"reasoning", text:"…"}
    if (typeof obj.text === "string") return obj.text;
    // Generic content field
    if (typeof obj.content === "string") return obj.content;
    // Tool result preview
    if (typeof obj.preview === "string") return obj.preview;
    // Nested input/output dicts
    if (typeof obj.input === "string") return obj.input;
    if (typeof obj.output === "string") return obj.output;
  }
  return "";
}

function isToolCall(call: LoggedCall): boolean {
  if (call.observation_type === "TOOL") return true;
  return getSemanticType(call) === "TOOL";
}

function isGeneration(call: LoggedCall): boolean {
  // Prefer the explicit observation_type, then fall back to the same heuristic
  // the trace viewer uses (model set + no tool name).
  if (call.observation_type === "GENERATION") return true;
  return getSemanticType(call) === "GENERATION";
}

/** Match the backend's call ordering: step_index (nulls last), then created_at. */
function compareCallOrder(a: LoggedCall, b: LoggedCall): number {
  if (a.step_index != null && b.step_index != null) {
    if (a.step_index !== b.step_index) return a.step_index - b.step_index;
  } else if (a.step_index != null) {
    return -1;
  } else if (b.step_index != null) {
    return 1;
  }
  return a.created_at.localeCompare(b.created_at);
}

/** Pull `{role, content, tool_calls}` messages out of a generation's input/output. */
function readMessages(payload: unknown): ChatMessage[] {
  if (!payload || typeof payload !== "object") return [];
  const messages = (payload as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return [];
  return messages.filter(
    (m): m is ChatMessage =>
      typeof m === "object" && m !== null && "role" in m,
  );
}

/** Drop empty messages and collapse adjacent duplicates that share role+content. */
function dedupe(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const msg of messages) {
    if (!isRenderable(msg)) continue;
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.role === msg.role &&
      prev.content === msg.content &&
      prev.thinking === msg.thinking &&
      prev.name === msg.name &&
      prev.tool_call_id === msg.tool_call_id &&
      sameToolCalls(prev.tool_calls, msg.tool_calls)
    ) {
      continue;
    }
    out.push(msg);
  }
  return out;
}

function isRenderable(msg: ChatMessage): boolean {
  if (msg.content && msg.content.length > 0) return true;
  if (msg.thinking) return true;
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
  if (Array.isArray(msg.content_parts) && msg.content_parts.length > 0) return true;
  return false;
}

function sameToolCalls(
  a: ChatMessage["tool_calls"],
  b: ChatMessage["tool_calls"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.length === b.length && a.every(
    (call, i) =>
      call.id === b[i]?.id &&
      call.function?.name === b[i]?.function?.name &&
      call.function?.arguments === b[i]?.function?.arguments,
  );
}
