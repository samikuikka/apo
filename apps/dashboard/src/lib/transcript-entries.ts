/**
 * Shape a conversation's messages into what a reader follows: who said what,
 * with the machinery (system prompt, injected context, reasoning, tool calls)
 * as separate entries that can be folded out of the way.
 */

import type { ChatMessage } from "./conversation-from-trace";

export type TranscriptEntry =
  | { kind: "message"; role: string; text: string }
  /** `opening`: the prompt the conversation starts from, not a later system message. */
  | { kind: "system"; text: string; opening: boolean }
  | { kind: "context"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; name: string; args: string | null; output: string | null };

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

// An emitter that caps message length can cut the closing tag off, so a block
// also ends where the message does.
const INJECTED_CONTEXT = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/**
 * Split what the person wrote from the `<system-reminder>` blocks an agent
 * runtime wraps around it.
 */
export function splitInjectedContext(content: string): {
  text: string;
  context: string;
} {
  const blocks = content.match(INJECTED_CONTEXT) ?? [];
  return {
    text: content.replace(INJECTED_CONTEXT, "").trim(),
    context: blocks
      .map((block) => block.replace(/<\/?system-reminder>/g, "").trim())
      .filter(Boolean)
      .join("\n\n"),
  };
}

/**
 * Each tool result joins the call it answers, by call id. A result without a
 * usable id joins the oldest unanswered call of the same name; one that
 * matches no call stands alone.
 */
export function toTranscriptEntries(messages: ChatMessage[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const unanswered: Array<{ id: string | undefined; entry: ToolEntry }> = [];

  for (const message of messages) {
    const content = message.content ?? "";

    if (message.role === "tool") {
      let index = message.tool_call_id
        ? unanswered.findIndex(({ id }) => id === message.tool_call_id)
        : -1;
      if (index === -1) {
        index = unanswered.findIndex(
          ({ id, entry }) =>
            (!id || !message.tool_call_id) && entry.name === message.name,
        );
      }
      if (index !== -1) {
        unanswered[index].entry.output = content;
        unanswered.splice(index, 1);
      } else {
        entries.push({
          kind: "tool",
          name: message.name ?? "tool-result",
          args: null,
          output: content,
        });
      }
      continue;
    }

    if (message.role === "system" || message.role === "developer") {
      if (content) {
        entries.push({
          kind: "system",
          text: content,
          opening: entries.every((entry) => entry.kind === "system"),
        });
      }
      continue;
    }

    if (message.thinking) {
      entries.push({ kind: "thinking", text: message.thinking });
    }

    if (message.role === "user") {
      const { text, context } = splitInjectedContext(content);
      if (context) entries.push({ kind: "context", text: context });
      if (text) entries.push({ kind: "message", role: "user", text });
    } else if (content) {
      entries.push({ kind: "message", role: message.role, text: content });
    }

    for (const call of message.tool_calls ?? []) {
      const entry: ToolEntry = {
        kind: "tool",
        name: call.function?.name ?? "unknown",
        args: call.function?.arguments ?? "",
        output: null,
      };
      entries.push(entry);
      unanswered.push({ id: call.id, entry });
    }
  }

  return entries;
}
