import { describe, expect, it } from "vitest";

import type { ChatMessage } from "../conversation-from-trace";
import { splitInjectedContext, toTranscriptEntries } from "../transcript-entries";

const calls = (...items: Array<[id: string | undefined, name: string]>): ChatMessage => ({
  role: "assistant",
  content: "",
  tool_calls: items.map(([id, name]) => ({ id, function: { name, arguments: "{}" } })),
});

describe("splitInjectedContext", () => {
  it("keeps the person's words from between two injected blocks", () => {
    expect(
      splitInjectedContext(
        "<system-reminder>\ndate\n</system-reminder>\n\nMy question\n\n<system-reminder>spaces</system-reminder>",
      ),
    ).toEqual({ text: "My question", context: "date\n\nspaces" });
  });

  it("ends a block whose closing tag was cut off at the end of the message", () => {
    expect(splitInjectedContext("My question\n<system-reminder>All spa…[truncated]")).toEqual({
      text: "My question",
      context: "All spa…[truncated]",
    });
  });
});

describe("toTranscriptEntries", () => {
  it("tells the opening prompt from a system message later in the conversation", () => {
    const entries = toTranscriptEntries([
      { role: "system", content: "You are an agent." },
      { role: "user", content: "Hi" },
      { role: "system", content: "A tool was added." },
    ]);
    expect(entries.map((e) => e.kind === "system" && e.opening)).toEqual([true, false, false]);
  });

  it("joins parallel results to their calls by id, whatever order they arrive in", () => {
    const entries = toTranscriptEntries([
      calls(["a", "bash"], ["b", "bash"]),
      { role: "tool", name: "bash", tool_call_id: "b", content: "second" },
      { role: "tool", name: "bash", tool_call_id: "a", content: "first" },
    ]);
    expect(entries.map((e) => e.kind === "tool" && e.output)).toEqual(["first", "second"]);
  });

  it("joins results without ids to the oldest unanswered call of that name", () => {
    const entries = toTranscriptEntries([
      calls([undefined, "read"], [undefined, "read"]),
      { role: "tool", name: "read", content: "first" },
      { role: "tool", name: "read", content: "second" },
    ]);
    expect(entries.map((e) => e.kind === "tool" && e.output)).toEqual(["first", "second"]);
  });

  it("keeps a result that answers no known call", () => {
    expect(
      toTranscriptEntries([
        calls(["a", "read"]),
        { role: "tool", name: "read", tool_call_id: "other", content: "orphan" },
      ]),
    ).toEqual([
      { kind: "tool", name: "read", args: "{}", output: null },
      { kind: "tool", name: "read", args: null, output: "orphan" },
    ]);
  });
});
