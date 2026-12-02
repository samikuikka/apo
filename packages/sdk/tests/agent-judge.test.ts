import { afterAll, beforeAll, describe, it, expect, vi, afterEach } from "vitest";
import { defineCheck, resetFlowChecks, runTraceChecks } from "../src/agent-task/checks/flow-runner.ts";
import type { TraceProjectionSnapshot } from "../src/agent-task/trace-projection/types.ts";

/**
 * t.agent — the agentic judge. The engine (AI SDK) is exercised against a
 * scripted OpenAI-compatible endpoint: each fetch returns the next canned
 * tool-call turn, so the tests drive real multi-step sessions (evidence
 * reads → done-tool verdict) through the public check surface
 * (defineCheck + runTraceChecks), exactly the way an eval file reaches it.
 */

const snapshot: TraceProjectionSnapshot = {
  schemaVersion: 1,
  projectionVersion: 1,
  source: "local",
  trace: { traceId: "t", complete: true },
  capabilities: {
    messages: "available",
    tools: "available",
    errors: "available",
    timing: "available",
    skills: "available",
    subagents: "unavailable",
  },
  observations: [
    {
      spanId: "s1", type: "TOOL", name: "read_file", status: "ok",
      startedAt: "2026-01-01T00:00:01.000Z", toolName: "read_file",
      toolParameters: { path: "a.txt" }, output: { lines: 1 },
    },
  ],
};

function toolCallTurn(id: string, name: string, args: unknown) {
  return multiToolCallTurn(id, [[name, args]]);
}

/** A turn fanning out several tool calls at once — one response, N calls. */
function multiToolCallTurn(id: string, calls: Array<[string, unknown]>) {
  return {
    id: `chatcmpl-${id}`,
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: calls.map(([name, args], i) => ({
            id: `call-${id}-${i}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          })),
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 8 },
  };
}

/** Scripts one response per request; extra requests repeat the last script. */
function scriptFetch(responses: unknown[]) {
  let call = 0;
  const fetchMock = vi.fn(async () => {
    const body = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const JUDGE = { model: "test-model", apiKey: "test-key" };

/** Minimal JudgeTracer: hands `spanId` to the wrapped fn, tools pass through. */
function stubTracer(spanId: string) {
  return {
    step: (_options: unknown, fn: (id: string) => Promise<unknown>) =>
      fn(spanId),
    traceTool: (_name: unknown, _params: unknown, fn: () => Promise<unknown>) =>
      fn(),
  };
}

async function runAgentCheck(
  fn: Parameters<typeof defineCheck>[1],
  judgeTracer?: ReturnType<typeof stubTracer>,
) {
  resetFlowChecks();
  defineCheck("agent-under-test", fn);
  const results = await runTraceChecks({
    snapshot,
    deliverables: { answer: "42", log: "step1\nstep2" },
    judgeConfig: JUDGE,
    ...(judgeTracer ? { judgeTracer } : {}),
  });
  return results[0]!;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("t.agent — agentic judge sessions", () => {
  it("records a verdict from a done-tool session with transcript and manifest", async () => {
    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "answer", offset: 0, limit: 6000 }),
      toolCallTurn("2", "finish_verdict", { reasoning: "The answer 42 is directly supported by the log.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("PASS if the answer matches the log.", { label: "agent-check" });
    });

    const assertion = result.assertions[0]!;
    expect(assertion.evaluator_type).toBe("agent");
    expect(assertion.pass).toBe(true);
    expect(assertion.reasoning).toContain("42");
    expect(assertion.expected).toBe("PASS if the answer matches the log.");

    const session = assertion.judge?.session;
    expect(session?.outcome).toBe("verdict");
    expect(session?.steps?.length).toBe(2);
    // The evidence read is fingerprinted: 64-char sha256 + byte size.
    const fingerprint = session?.evidence?.[0];
    expect(fingerprint?.tool).toBe("read_deliverable");
    expect(fingerprint?.result_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint?.result_bytes).toBeGreaterThan(0);
    expect(session?.usage?.input_tokens).toBe(240);
  });

  it("expect:'fail' passes when the judge catches a known-bad deliverable", async () => {
    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "answer", offset: 0, limit: 6000 }),
      toolCallTurn("2", "finish_verdict", { reasoning: "The claimed figure appears nowhere in the log.", pass: false }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("PASS only if the figure is supported.", { label: "catches-fabrication", expect: "fail" });
    });

    // The judge FAILed the deliverable; ground truth is "fail", so the check
    // records agreement as a pass with the judge's own reasoning.
    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(true);
    expect(assertion.reasoning).toContain("nowhere");
    expect(assertion.judge?.session?.outcome).toBe("verdict");
  });

  it("expect:'fail' records a disagreement when the judge passes a known-bad deliverable", async () => {
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "Reads plausibly; nothing contradicts it.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("PASS only if the figure is supported.", { expect: "fail" });
    });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(false);
    expect(assertion.reasoning).toContain("ground truth is FAIL");
    expect(assertion.reasoning).toContain("Reads plausibly");
  });

  it("expect never reaches the session — the instruction is sent unchanged", async () => {
    const fetchMock = scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "unsupported figure", pass: false }),
    ]);

    await runAgentCheck(async (t) => {
      await t.agent("PASS only if the figure is supported.", { expect: "fail" });
    });

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      messages: Array<{ content: unknown }>;
    };
    const prompt = String(body.messages.at(-1)?.content);
    expect(prompt).toContain("PASS only if the figure is supported.");
    expect(prompt).not.toContain("ground truth");
  });

  it("keys every step of a session with one prompt_cache_key, distinct per criterion", async () => {
    const fetchMock = scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "answer", offset: 0, limit: 6000 }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Supported by the log.", pass: true }),
      toolCallTurn("3", "finish_verdict", { reasoning: "Supported by the log.", pass: true }),
    ]);

    await runAgentCheck(async (t) => {
      await t.agent("PASS if the answer matches the log.", { label: "agent-check" });
      await t.agent("PASS if the log has two steps.", { label: "agent-check-2" });
    });

    const keys = fetchMock.mock.calls.map(
      ([, init]) =>
        (JSON.parse((init as RequestInit).body as string) as { prompt_cache_key?: string }).prompt_cache_key,
    );
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^apo-[0-9a-f]{32}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(/^apo-[0-9a-f]{32}$/);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("resends a step without prompt_cache_key when the endpoint rejects the field", async () => {
    const turns = [
      toolCallTurn("1", "finish_verdict", { reasoning: "Supported by the log.", pass: true }),
    ];
    const sent: boolean[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const hasKey = "prompt_cache_key" in JSON.parse(init.body as string);
        sent.push(hasKey);
        if (hasKey) {
          return Response.json({ error: { message: "Unrecognized request argument supplied: prompt_cache_key" } }, { status: 400 });
        }
        return Response.json(turns[0]);
      }),
    );

    resetFlowChecks();
    defineCheck("agent-under-test", async (t) => {
      await t.agent("PASS if the answer matches the log.", { label: "agent-check" });
    });
    const [result] = await runTraceChecks({
      snapshot,
      deliverables: { answer: "42", log: "step1\nstep2" },
      judgeConfig: { ...JUDGE, baseURL: "https://closed-params-agent.example/v1" },
    });

    expect(result!.assertions[0]!.pass).toBe(true);
    expect(sent).toEqual([true, false]);
  });

  it("fail-closes when the model never verdicts (budget exhausted)", async () => {
    scriptFetch([toolCallTurn("loop", "read_deliverable", { name: "log", offset: 0, limit: 100 })]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("never satisfied", { budget: { maxTurns: 3, timeoutMs: 30_000 } });
    });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(false);
    expect(assertion.reasoning).toContain("without a verdict");
    expect(assertion.judge?.session?.outcome).toBe("budget_exhausted");
    expect(assertion.judge?.session?.steps?.length).toBeLessThanOrEqual(3);
  });

  it("fail-closes on malformed verdict args", async () => {
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "hasty", pass: "yes" }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("anything");
    });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(false);
    // Either the engine rejects the malformed call (error) or no valid
    // verdict is extracted (budget) — both must land as recorded failures.
    expect(assertion.pass).toBe(false);
    expect(assertion.judge?.session?.outcome).not.toBe("verdict");
  });

  it("records env guidance without touching the network when no judge is configured", async () => {
    const fetchMock = scriptFetch([toolCallTurn("x", "finish_verdict", { reasoning: "r", pass: true })]);

    resetFlowChecks();
    defineCheck("no-config", async (t) => {
      await t.agent("rubric");
    });
    const results = await runTraceChecks({ snapshot, deliverables: {} });

    const assertion = results[0]!.assertions[0]!;
    expect(assertion.pass).toBe(false);
    expect(assertion.reasoning).toContain("No judge model configured");
    expect(assertion.outcome).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers the trace tool with capability honesty and records exhibits as received", async () => {
    scriptFetch([
      toolCallTurn("1", "get_trace", { query: "" }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Trace shows read_file; exhibit matches.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("consistent?", { exhibits: "42" });
    });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(true);
    expect(assertion.received).toBe("42");
    expect(assertion.judge?.session?.tools).toContain("get_trace");
    expect(assertion.judge?.session?.tools).toContain("finish_verdict");
  });
});

describe("t.agent — budget accounting", () => {
  it("stops accounting tool calls once maxToolCalls trips; verdict still lands", async () => {
    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "log", offset: 0, limit: 100 }),
      toolCallTurn("2", "read_deliverable", { name: "log", offset: 0, limit: 100 }),
      toolCallTurn("3", "read_deliverable", { name: "log", offset: 0, limit: 100 }),
      toolCallTurn("4", "finish_verdict", { reasoning: "Enough evidence.", pass: true }),
    ]);

    const result = await runAgentCheckWithBudget({ maxToolCalls: 2, maxTurns: 6 });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(true);
    // Only the two unguarded reads entered the manifest; the guarded third
    // read returned an error before accounting.
    expect(assertion.judge?.session?.evidence?.length).toBe(2);
  });

  it("accounts read bytes and refuses to serve past maxReadBytes", async () => {
    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "log", offset: 0, limit: 6000 }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Budget hit.", pass: false }),
    ]);

    const result = await runAgentCheckWithBudget({ maxReadBytes: 5, maxTurns: 4 });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(false);
    // The oversized read WAS accounted (manifest carries it) before the
    // overflow error was returned to the model.
    expect(assertion.judge?.session?.evidence?.length).toBe(1);
  });

  it("search_deliverable rejects invalid regex without ending the session", async () => {
    scriptFetch([
      toolCallTurn("1", "search_deliverable", { name: "log", pattern: "([unclosed" }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Search failed; judged on read.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("search rubric");
    });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(true);
    expect(assertion.judge?.session?.evidence?.length).toBe(0);
  });

  it("search_deliverable anchors ^ to line starts and translates PCRE (?i) flags", async () => {
    scriptFetch([
      // "^step2" only matches when the regex compiles multiline — without the
      // m flag it hits the string start only and returns 0 matches.
      toolCallTurn("1", "search_deliverable", { name: "log", pattern: "^step2" }),
      // "(?i)STEP1" is PCRE convention; JS rejects the group unless stripped.
      toolCallTurn("2", "search_deliverable", { name: "log", pattern: "(?i)STEP1" }),
      toolCallTurn("3", "finish_verdict", { reasoning: "Both searches matched.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("search rubric");
    });

    const calls =
      result.assertions[0]!.judge?.session?.steps?.flatMap((s) => s.tool_calls ?? []) ?? [];
    const anchored = calls.find((c) => c.input.includes("^step2"));
    const pcre = calls.find((c) => c.input.includes("(?i)"));
    expect(anchored?.result).toContain('"match_count":1');
    expect(pcre?.result).toContain('"match_count":1');
  });

  it("translates PCRE (?s) to dotall so . crosses newlines", async () => {
    scriptFetch([
      // Under PCRE semantics (?s)step1.+step2 matches across the newline;
      // stripping the flag without adding `s` silently returns 0 matches.
      toolCallTurn("1", "search_deliverable", { name: "log", pattern: "(?s)step1.+step2" }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Dotall matched.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("search rubric");
    });

    const calls =
      result.assertions[0]!.judge?.session?.steps?.flatMap((s) => s.tool_calls ?? []) ?? [];
    const dotall = calls.find((c) => c.input.includes("(?s)"));
    expect(dotall?.result).toContain('"match_count":1');
  });

  it("rejects PCRE constructs JS compiles to a different meaning, with a hint", async () => {
    scriptFetch([
      // \A is a PCRE string-start anchor; in non-unicode JS it compiles as a
      // literal "A" and silently mismatches — an honest error beats a lie.
      toolCallTurn("1", "search_deliverable", { name: "log", pattern: "\\Astep1" }),
      // (?x) extended mode has no JS equivalent at all.
      toolCallTurn("2", "search_deliverable", { name: "log", pattern: "(?x) step1" }),
      toolCallTurn("3", "finish_verdict", { reasoning: "Both rejected honestly.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("search rubric");
    });

    const calls =
      result.assertions[0]!.judge?.session?.steps?.flatMap((s) => s.tool_calls ?? []) ?? [];
    const anchor = calls.find((c) => c.input.includes("\\A"));
    expect(anchor?.result).toContain("unsupported PCRE construct");
    const extended = calls.find((c) => c.input.includes("(?x)"));
    expect(extended?.result).toContain("no equivalent");
    // The unsupported-flag error must not end with the generic "flags are
    // stripped" hint — that contradiction invites a retry of the same pattern.
    expect(extended?.result).not.toContain("stripped automatically");
  });

  it("collapses identical intra-turn tool calls into one execution", async () => {
    // Fan-out of two byte-identical reads in ONE step — the transcript
    // records both calls, but the evidence manifest and read budget must
    // see a single execution.
    scriptFetch([
      multiToolCallTurn("1", [
        ["read_deliverable", { name: "answer", offset: 0, limit: 6000 }],
        ["read_deliverable", { name: "answer", offset: 0, limit: 6000 }],
      ]),
      toolCallTurn("2", "finish_verdict", { reasoning: "Answer verified.", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("dup rubric");
    });

    const session = result.assertions[0]!.judge?.session;
    expect(session?.evidence?.length).toBe(1);
    const reads = (session?.steps ?? [])[0]?.tool_calls ?? [];
    expect(reads.length).toBe(2);
    expect(reads[0]!.result).toBe(reads[1]!.result);
  });

  it("records the raw verdict and ground-truth polarity alongside the agreement outcome", async () => {
    // Correct FAIL on a known-bad deliverable: check passes (agreement),
    // verdict_pass records that the judge FAILED the report.
    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "answer", offset: 0, limit: 6000 }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Figure invented.", pass: false }),
    ]);
    let result = await runAgentCheck(async (t) => {
      await t.agent("PASS only if supported.", { expect: "fail" });
    });
    let judge = result.assertions[0]!.judge!;
    expect(result.assertions[0]!.pass).toBe(true);
    expect(judge.verdict_pass).toBe(false);
    expect(judge.expected_verdict).toBe("fail");

    // No polarity pinned: verdict_pass mirrors the outcome.
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "Supported.", pass: true }),
    ]);
    result = await runAgentCheck(async (t) => {
      await t.agent("PASS if supported.");
    });
    judge = result.assertions[0]!.judge!;
    expect(result.assertions[0]!.pass).toBe(true);
    expect(judge.verdict_pass).toBe(true);
    expect(judge.expected_verdict).toBeUndefined();
  });

  it("accepts a self-corrected verdict: the first finish_verdict is malformed, the second is valid", async () => {
    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "answer", offset: 0, limit: 6000 }),
      // Missing `pass` — the engine keeps the loop open and the model retries.
      toolCallTurn("2", "finish_verdict", { reasoning: "Figures contradict the log." }),
      toolCallTurn("3", "finish_verdict", { reasoning: "Figures contradict the log.", pass: false }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("rubric", { expect: "fail" });
    });

    // The valid second call is the verdict; extraction must not stop at the
    // malformed first one and record a budget_exhausted failure.
    const assertion = result.assertions[0]!;
    expect(assertion.judge?.session?.outcome).toBe("verdict");
    expect(assertion.pass).toBe(true);
    expect(assertion.reasoning).toContain("contradict");
  });

  it("marks a verdict that read no evidence as vacuous, not one that did", async () => {
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "Looks fine to me.", pass: true }),
    ]);
    const vacuous = await runAgentCheck(async (t) => {
      await t.agent("rubric");
    });
    expect(vacuous.assertions[0]!.reasoning).toContain("vacuous verdict");

    scriptFetch([
      toolCallTurn("1", "read_deliverable", { name: "answer", offset: 0, limit: 6000 }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Answer verified.", pass: true }),
    ]);
    const diligent = await runAgentCheck(async (t) => {
      await t.agent("rubric");
    });
    expect(diligent.assertions[0]!.reasoning).not.toContain("vacuous verdict");
  });

  it("does not stamp a vacuous marker on trace-only or exhibits-only verdicts", async () => {
    // get_trace investigates without touching the deliverable manifest —
    // stamping it "read no deliverable evidence" was a false accusation.
    scriptFetch([
      toolCallTurn("1", "get_trace", { query: "" }),
      toolCallTurn("2", "finish_verdict", { reasoning: "Trace shows the tool ran; judged on it.", pass: true }),
    ]);
    const traceOnly = await runAgentCheck(async (t) => {
      await t.agent("rubric");
    });
    expect(traceOnly.assertions[0]!.reasoning).not.toContain("vacuous verdict");

    // Exhibits are evidence the check author chose to show — a judge that
    // verdicts off them consulted evidence, even with deliverables unread.
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "The shown exhibit settles it.", pass: true }),
    ]);
    const exhibitsOnly = await runAgentCheck(async (t) => {
      await t.agent("rubric", { exhibits: [{ total: 42 }] });
    });
    expect(exhibitsOnly.assertions[0]!.reasoning).not.toContain("vacuous verdict");
  });

  async function runAgentCheckWithBudget(budget: { maxTurns?: number; maxToolCalls?: number; maxReadBytes?: number }) {
    resetFlowChecks();
    defineCheck("agent-budget", async (t) => {
      await t.agent("budget rubric", { budget });
    });
    const results = await runTraceChecks({
      snapshot,
      deliverables: { answer: "42", log: "step1\nstep2".repeat(50) },
      judgeConfig: JUDGE,
    });
    return results[0]!;
  }
});

describe("t.agent — module isolation and entry surface", () => {
  it("TEST_METHOD_NAMES registers agent alongside judge", async () => {
    const { TEST_METHOD_NAMES } = await import("../src/agent-task/checks/t.ts");
    expect(TEST_METHOD_NAMES).toContain("agent");
    expect(TEST_METHOD_NAMES).toContain("judge");
  });

  it("public entry re-exports the agent-judge surface", async () => {
    // Type-only import compiles = the surface is exported; the value import
    // proves the module graph loads without the engine.
    const pub = await import("../src/agent-task/public.ts");
    expect(pub.TEST_METHOD_NAMES).toContain("agent");
  });

  it("importing the built entry never loads the ai engine (lazy isolation)", async () => {
    // Spawn a child node with a resolve hook that forbids `ai` and the
    // provider package, then import the BUILT package entry. If anything in
    // the module graph pulled the engine at load time, the child exits 1.
    const { execFileSync } = await import("node:child_process");
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const dir = mkdtempSync(join(tmpdir(), "agent-isolation-"));
    const hook = join(dir, "forbid-ai.mjs");
    writeFileSync(
      hook,
      `import { registerHooks } from "node:module";
       registerHooks({
         resolve(specifier, context, nextResolve) {
           if (specifier === "ai" || specifier === "@ai-sdk/openai-compatible" || specifier === "@ai-sdk/anthropic") {
             throw new Error(\`forbidden engine import: \${specifier}\`);
           }
           return nextResolve(specifier, context);
         },
       });`,
    );
    const entry = join(__dirname, "..", "dist", "agent-task", "public.js");
    const child = join(dir, "import-entry.mjs");
    writeFileSync(child, `import(${JSON.stringify(entry)}).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });`);

    execFileSync(process.execPath, ["--import", hook, child], { stdio: "pipe" });
  }, 30_000);
});

// Issue #288: the session span's id rides the judge metadata so the check
// surface can deep-link into the judge's investigation in the trace view.
describe("t.agent — session span id on judge metadata (issue #288)", () => {
  it("records the tracer's span id", async () => {
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "grounded", pass: true }),
    ]);

    const result = await runAgentCheck(
      async (t) => {
        await t.agent("PASS if grounded.", { label: "agent-check" });
      },
      stubTracer("span-agent-1"),
    );

    expect(result.assertions[0]!.judge?.span_id).toBe("span-agent-1");
  });

  it("records no span id when the tracer is the untraced sentinel", async () => {
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "grounded", pass: true }),
    ]);

    const result = await runAgentCheck(
      async (t) => {
        await t.agent("PASS if grounded.", { label: "agent-check" });
      },
      stubTracer("agent-task-untraced-step"),
    );

    expect(result.assertions[0]!.judge?.span_id).toBeUndefined();
  });
});

// Same guard as t.judge: an un-awaited t.agent call must not let the check
// vacuously pass while the judge session is still running — the runner
// settles the tracked promise and the verdict lands.
describe("t.agent — un-awaited calls still count", () => {
  it("settles a dropped t.agent promise instead of vacuously passing", async () => {
    scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "not grounded", pass: false }),
    ]);

    const result = await runAgentCheck((t) => {
      // No await — the promise is dropped on purpose.
      void t.agent("PASS if grounded.");
    });

    expect(result.pass).toBe(false);
    expect(result.reasoning).toContain("not grounded");
  });
});

// ── Anthropic-direct wire ──────────────────────────────────────────────────

/** A non-streaming Anthropic Messages response. */
function anthropicTurn(content: unknown[], stop_reason = "tool_use", usage = { input_tokens: 12, output_tokens: 6 }) {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 8)}`,
    type: "message",
    role: "assistant",
    model: "claude-test-1",
    content,
    stop_reason,
    stop_sequence: null,
    usage,
  };
}

/** One tool_use block — Anthropic's shape for a tool call. */
function toolUse(id: string, name: string, input: unknown) {
  return { type: "tool_use", id: `toolu_${id}`, name, input };
}

describe("t.agent — anthropic wire", () => {
  const ANTHROPIC_JUDGE = { model: "claude-test-1", apiKey: "test-key" };

  // The dev environment loads a real .env into the vitest process; these
  // tests assert auth resolution, so they run against scrubbed Anthropic vars.
  const scrubbed: Array<[string, string | undefined]> = [];
  beforeAll(() => {
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
      scrubbed.push([name, process.env[name]]);
      delete process.env[name];
    }
  });
  afterAll(() => {
    for (const [name, value] of scrubbed) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function runAnthropicCheck(fn: Parameters<typeof defineCheck>[1]) {
    resetFlowChecks();
    defineCheck("agent-under-test", fn);
    const results = await runTraceChecks({
      snapshot,
      deliverables: { answer: "42" },
      judgeConfig: ANTHROPIC_JUDGE,
    });
    return results[0]!;
  }

  it("runs the tool loop on /v1/messages and records the verdict", async () => {
    scriptFetch([
      anthropicTurn([toolUse("1", "read_deliverable", { name: "answer" })]),
      anthropicTurn([toolUse("2", "finish_verdict", { reasoning: "grounded in the deliverable", pass: true })]),
    ]);

    const result = await runAnthropicCheck((t) => t.agent("PASS if the answer is 42."));

    expect(result.pass).toBe(true);
    expect(result.reasoning).toContain("grounded");
    // The session transcript records the investigation for the audit view.
    const session = (result as unknown as { judge?: { session?: { steps?: unknown[] } } }).judge?.session;
    expect(Array.isArray(session?.steps)).toBe(true);
  });

  it("authenticates with x-api-key and sends max_tokens + a cached system block", async () => {
    const fetchMock = scriptFetch([
      anthropicTurn([toolUse("1", "finish_verdict", { reasoning: "ok", pass: true })]),
    ]);

    await runAnthropicCheck((t) => t.agent("PASS always."));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("test-key");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(init.body as string) as Record<string, any>;
    expect(body.model).toBe("claude-test-1");
    expect(typeof body.max_tokens).toBe("number");
    // The briefing's cache breakpoint is Anthropic-native on the system blocks.
    expect(Array.isArray(body.system)).toBe(true);
    const lastBlock = (body.system as Array<Record<string, any>>).slice(-1)[0];
    expect(lastBlock.cache_control).toEqual({ type: "ephemeral" });
  });

  it("ANTHROPIC_AUTH_TOKEN authenticates as a bearer", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "plan-credit-token");
    const fetchMock = scriptFetch([
      anthropicTurn([toolUse("1", "finish_verdict", { reasoning: "ok", pass: true })]),
    ]);

    try {
      await runTraceChecks({
        snapshot,
        deliverables: { answer: "42" },
        judgeConfig: { model: "claude-test-1" }, // no apiKey: env resolves the token
      }).then((results) => expect(results[0]?.pass).toBe(true));

      const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
      // The engine's header record is lowercase-keyed (HTTP headers are
      // case-insensitive); read it the same way.
      expect(headers.authorization).toBe("Bearer plan-credit-token");
      expect(headers["x-api-key"]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ── Compute tool ───────────────────────────────────────────────────────────

describe("t.agent — compute tool", () => {
  const NEAR_MISS = "((1520-1470)/1470)*100";

  it("ships in every session's toolset and the briefing points at it", async () => {
    const fetchMock = scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "done", pass: true }),
    ]);

    await runAgentCheck(async (t) => {
      await t.agent("PASS if the answer matches the log.");
    });

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      tools?: Array<{ function?: { name?: string } }>;
      messages: Array<{ role: string; content: unknown }>;
    };
    const names = (body.tools ?? []).map((t) => t.function?.name);
    expect(names).toContain("compute");
    // The provider transform wraps the system string in cache-breakpoint
    // content parts — flatten them before asserting on the briefing text.
    const systemContent = body.messages.find((m) => m.role === "system")?.content;
    const system = Array.isArray(systemContent)
      ? systemContent.map((p) => (p as { text?: string }).text ?? "").join("")
      : String(systemContent ?? "");
    expect(system).toContain("compute tool");
  });

  it("serves an exact value mid-session and records the call in the transcript", async () => {
    scriptFetch([
      toolCallTurn("1", "compute", { expression: NEAR_MISS }),
      toolCallTurn("2", "finish_verdict", {
        reasoning: "The stated +3.5% disagrees with the computed +3.40%.",
        pass: false,
      }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("PASS only if +3.5% growth is supported.", { expect: "fail" });
    });

    const assertion = result.assertions[0]!;
    expect(assertion.pass).toBe(true); // judge caught the near-miss; ground truth agrees

    const call = assertion.judge?.session?.steps?.[0]?.tool_calls?.[0];
    expect(call?.name).toBe("compute");
    expect(call?.input).toContain("1520");
    // The recorded result carries both the raw double and the display form.
    expect(call?.result).toContain("3.4013605442176873");
    expect(call?.result).toContain("3.40136054422");

    // Charged and fingerprinted like every other tool result served to the model.
    const fingerprint = assertion.judge?.session?.evidence?.find((f) => f.tool === "compute");
    expect(fingerprint?.result_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint?.result_bytes).toBeGreaterThan(0);
  });

  it("charges compute results against the read budget", async () => {
    scriptFetch([
      toolCallTurn("1", "compute", { expression: "1+1" }),
      toolCallTurn("2", "finish_verdict", { reasoning: "done", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("PASS if the answer matches the log.", {
        budget: { maxReadBytes: 1 }, // any served byte overflows
      });
    });

    const call = result.assertions[0]?.judge?.session?.steps?.[0]?.tool_calls?.[0];
    expect(call?.name).toBe("compute");
    expect(call?.result).toContain("read budget exhausted");
  });

  it("draws from the shared tool-call budget", async () => {
    const fetchMock = scriptFetch([
      toolCallTurn("1", "compute", { expression: "1+1" }),
      toolCallTurn("2", "compute", { expression: "2+2" }),
      toolCallTurn("3", "finish_verdict", { reasoning: "done", pass: true }),
    ]);

    await runAgentCheck(async (t) => {
      await t.agent("PASS if the answer matches the log.", {
        budget: { maxToolCalls: 1 },
      });
    });

    // The second compute call — over the ceiling — got the guard's error as
    // its tool result, exactly like every other budgeted tool.
    const third = JSON.parse((fetchMock.mock.calls[2]![1] as RequestInit).body as string) as {
      messages: Array<{ content?: unknown }>;
    };
    const served = JSON.stringify(third.messages);
    expect(served).toContain("tool-call budget exhausted");
  });

  it("executes identical intra-step compute calls once", async () => {
    scriptFetch([
      multiToolCallTurn("1", [["compute", { expression: NEAR_MISS }], ["compute", { expression: NEAR_MISS }]]),
      toolCallTurn("2", "finish_verdict", { reasoning: "done", pass: true }),
    ]);

    const result = await runAgentCheck(async (t) => {
      await t.agent("PASS only if +3.5% growth is supported.");
    });

    const fingerprints = result.assertions[0]?.judge?.session?.evidence?.filter((f) => f.tool === "compute");
    expect(fingerprints).toHaveLength(1); // deduped: one execution, one charge
  });

  it("reaches the package entry alongside the session", async () => {
    const pub = await import("../src/agent-task/public.ts");
    expect(typeof pub.evaluateComputeExpression).toBe("function");
    expect(pub.evaluateComputeExpression("0.1+0.2").text ?? "").toBe("0.3");
  });
});

describe("t.agent temperature", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function runWithJudge(judgeConfig: { model: string; apiKey: string; temperature?: number | "off" }) {
    const fetchMock = scriptFetch([
      toolCallTurn("1", "finish_verdict", { reasoning: "ok", pass: true }),
    ]);
    resetFlowChecks();
    defineCheck("agent-temp", async (t) => {
      await t.agent("PASS always.");
    });
    const [result] = await runTraceChecks({
      snapshot,
      deliverables: { answer: "42" },
      judgeConfig,
    });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>;
    return { body, judge: result?.assertions[0]?.judge };
  }

  it("sends and records temperature 0 by default", async () => {
    const { body, judge } = await runWithJudge(JUDGE);
    expect(body.temperature).toBe(0);
    expect(judge?.temperature).toBe(0);
  });

  it('omits temperature from request and metadata when judge.temperature is "off"', async () => {
    const { body, judge } = await runWithJudge({ ...JUDGE, temperature: "off" });
    expect(body).not.toHaveProperty("temperature");
    expect(judge).not.toHaveProperty("temperature");
  });

  it("omits temperature when APO_JUDGE_TEMPERATURE=off", async () => {
    vi.stubEnv("APO_JUDGE_TEMPERATURE", "off");
    const { body, judge } = await runWithJudge(JUDGE);
    expect(body).not.toHaveProperty("temperature");
    expect(judge).not.toHaveProperty("temperature");
  });

  it("keeps temperature 0 when a numeric config overrides APO_JUDGE_TEMPERATURE=off", async () => {
    vi.stubEnv("APO_JUDGE_TEMPERATURE", "off");
    const { body, judge } = await runWithJudge({ ...JUDGE, temperature: 0.6 });
    expect(body.temperature).toBe(0);
    expect(judge?.temperature).toBe(0);
  });
});
