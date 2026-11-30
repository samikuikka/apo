import { parseArgs, getFlagValue } from "../lib/args.ts";
import { resolveConfig } from "../lib/config.ts";
import {
  bold,
  dim,
  formatCost,
  formatJson,
  formatTime,
  formatTrigger,
  type TriggerParts,
  terminalSafeDeep,
  yellow,
} from "../lib/format.ts";
import { apiGet } from "../lib/api.ts";
import type { CheckResult, DeliverableSummary } from "../lib/agent-task-types.ts";
import { formatChecks, formatRunResult, secondJudgeSummary } from "../lib/checks-format.ts";
import { NO_CHECKS_REGISTERED_MESSAGE } from "@apo-ai/sdk/agent-task";
import { conciseChecks, conciseDeliverables } from "../lib/runs-truncate.ts";
import { resolveRunId, resolveLatestRunId } from "../lib/runs-resolve.ts";
import { reportCommandError } from "../lib/command-error.ts";
import { formatNote, notesForRun, scopeLabel, type TaskNote } from "../lib/task-notes.ts";
import { isRunLive, verdictExitCode } from "../lib/run-status.ts";
import type {
  CostCoverage,
  ServingGroup,
  ServingIdentity,
  ServingSummary,
} from "../lib/serving-types.ts";

type RunDetail = {
  id: string;
  task_id: string;
  task_path: string;
  batch_run_id: string;
  adapter_name: string;
  status: string;
  pass_result: boolean | null;
  started_at: string | null;
  completed_at: string | null;
  trace_run_id: string | null;
  error_message: string | null;
  total_cost: number | null;
  unpriced_call_count?: number;
  generation_execution?: GenerationExecution | null;
  generation_usage?: GenerationUsage | null;
  /** (model, provider/route) pairs the trace served through (issue #307). */
  model_providers?: ModelProviderPair[];
  /** Observed serving summary (issue #307): identity groups, rate medians,
   * and cost coverage. Null when the response predates the feature. */
  serving?: ServingSummary | null;
  total_tokens: number | null;
  /** Issue #309: reasoning + per-call timing rollups. Null reasoning = no
   * call reported the reasoning usage dimension (unknown, not zero). */
  total_reasoning_tokens?: number | null;
  max_call_reasoning_tokens?: number | null;
  max_call_reasoning_call_id?: string | null;
  max_call_latency_ms?: number | null;
  max_call_latency_call_id?: string | null;
  total_model_time_ms?: number | null;
  total_checks: number;
  passed_checks: number;
  failed_checks: number;
  errored_checks?: number;
  no_verdict_reason?: "judge" | "generations" | "executor" | null;
  trigger: TriggerParts | null;
  /** The authenticated User who asked for the parent Batch. */
  requested_by_label?: string | null;
  checks_json: CheckResult[] | null;
  deliverables_json: Record<string, unknown> | null;
  transcript_json: Record<string, unknown> | null;
  deliverables?: DeliverableSummary[];
  run_configuration?: { model: string; effort?: string | null } | null;
  task_definition?: { id?: string } | null;
  judgments_count?: number;
  /** Folder, Task and Test Notes that apply to the Run's Task. */
  task_notes?: TaskNote[];
  /** Tests whose effective result differs from the recorded one. */
  corrected_tests?: number;
  /** Issue #176: the attempt's last lease heartbeat (null for terminal-only detail). */
  heartbeat_at?: string | null;
};

type GenerationExecution = {
  total: number;
  errored: number;
  error_finish_reasons: Record<string, number>;
};

type GenerationUsage = {
  generations: number;
  model_time_ms: number | null;
  slowest_call_ms: number | null;
  slowest_call_id: string | null;
  /** Median output tokens per second of the agent's generations, each over
   * its whole duration (issue #307). Null when none had tokens and timing. */
  median_output_tok_s?: number | null;
  output_tok_s_calls?: number;
  reasoning_tokens: number | null;
  reasoning_calls: number;
  max_call_reasoning_tokens: number | null;
  max_reasoning_call_id: string | null;
  /** Prompt-cache read/write totals from non-errored generations; null or absent for older runs. */
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
};

type ModelProviderPair = {
  model: string;
  provider: string | null;
  route: string | null;
  calls: number;
  total_tokens: number | null;
  cost_micro: number | null;
};

export async function run(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const config = resolveConfig(flags);
  const verbose = flags.verbose === true;
  const exitStatus = flags["exit-status"] === true;
  const taskFilter = getFlagValue(flags, "task");

  const input = positional[0];
  const wantLatest = !input || input === "last";

  let resolvedRunId: string;
  let showedLatest = false;

  if (wantLatest) {
    showedLatest = true;
    try {
      resolvedRunId = await resolveLatestRunId(
        config.backendUrl,
        config,
        taskFilter,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "NO_RUNS") {
        const scope = taskFilter ? ` for task "${taskFilter}"` : "";
        console.error(`No runs found${scope}. Run 'apo task run <task-id>' to create one.`);
        return 2;
      }
      return reportCommandError(error, config.backendUrl);
    }
  } else {
    try {
      resolvedRunId = await resolveRunId(config.backendUrl, input, config);
    } catch (error) {
      return reportCommandError(error, config.backendUrl);
    }
  }

  let runDetail: RunDetail;
  try {
    runDetail = await apiGet<RunDetail>(
      config.backendUrl,
      `/v1/agent-task-runs/${resolvedRunId}${verbose ? "?include=transcript" : ""}`,
      undefined,
      config,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("404")) {
      console.error(`Run not found: ${resolvedRunId}`);
    } else if (message.startsWith("Backend error") || message.includes("timed out") || message.includes("Cannot connect")) {
      console.error(message);
    } else {
      console.error(`Cannot connect to backend at ${config.backendUrl}`);
      console.error(dim(message));
    }
    return 2;
  }

  if (config.json) {
    // Issue #22: project the per-check deliverable bloat (assertion `received`,
    // judge prompt/response, deliverable values) to one-line manifests so
    // `runs show --json` isn't multi-MB. Read full content with
    // `apo runs deliverable <run-id> [name]` — it fetches a deliverable once,
    // not per check.
    const detail = {
      ...runDetail,
      checks_json: conciseChecks(runDetail.checks_json),
      deliverables_json: conciseDeliverables(runDetail.deliverables_json),
    };
    console.log(formatJson(detail));
  } else {
    if (showedLatest) {
      console.log(dim("(latest run)"));
    }
    printRunDetail(terminalSafeDeep(runDetail), verbose);
  }

  if (exitStatus) {
    // 0 pass / 1 fail / 2 no verdict — an `error` run has none, whether the
    // judge gave none (issue #323) or the execution failed; like `task run`.
    return verdictExitCode(
      runDetail.pass_result === true
        ? "passed"
        : runDetail.status === "error"
          ? "error"
          : "failed",
    );
  }
  return 0;
}

function printRunDetail(run: RunDetail, verbose: boolean): void {
  // Absent on backends that predate Task Notes: the Run renders as before.
  const notes = notesForRun(run.task_notes ?? []);
  console.log(bold(`Run: ${run.id}`));
  console.log(`  Task:     ${run.task_id}`);
  console.log(`  Path:     ${run.task_path}`);
  if (run.batch_run_id) {
    console.log(`  Batch:    ${run.batch_run_id} ${dim("(apo batch show " + run.batch_run_id + ")")}`);
  }
  console.log(`  Adapter:  ${run.adapter_name}`);
  // configured model/effort (reported by adapter). The trace's
  // observed model is a separate concern and not shown here.
  if (run.run_configuration) {
    console.log(`  Model:    ${run.run_configuration.model}`);
    console.log(`  Effort:   ${run.run_configuration.effort ?? "-"}`);
  }
  const hosts = formatHosts(run.model_providers);
  if (hosts) {
    console.log(`  Hosts:    ${hosts}`);
  }
  if (run.generation_usage?.median_output_tok_s != null) {
    const calls = run.generation_usage.output_tok_s_calls ?? 0;
    console.log(
      `  Speed:    ${formatTokPerS(run.generation_usage.median_output_tok_s)} median ${dim(`(${calls} measured call${calls === 1 ? "" : "s"})`)}`,
    );
  }
  for (const line of formatServingSection(run.serving)) {
    console.log(line);
  }
  console.log(`  Status:   ${run.status}`);
  const beatLine = formatHeartbeatLine(run);
  if (beatLine) console.log(beatLine);
  console.log(`  Result:   ${formatResult(run)}`);

  if (run.total_checks > 0) {
    const correctedNote =
      run.corrected_tests && run.corrected_tests > 0
        ? yellow(` · ${run.corrected_tests} corrected`)
        : "";
    const erroredNote =
      run.errored_checks && run.errored_checks > 0
        ? yellow(` · ${run.errored_checks} no verdict`)
        : "";
    console.log(
      `  Checks:   ${run.passed_checks}/${run.total_checks} passed (${run.failed_checks} failed)${erroredNote}${correctedNote}`,
    );
  }
  if ((run.judgments_count ?? 0) > 0) {
    console.log(
      yellow(`  Judgments: ${run.judgments_count} re-judged ${run.judgments_count === 1 ? "verdict" : "verdicts"} on record `) +
        dim(`(apo runs judgments ${run.id})`),
    );
  }
  if (run.generation_execution && run.generation_execution.errored > 0) {
    console.log(
      `  Generations: ${run.generation_execution.errored}/${run.generation_execution.total} errored${formatFinishReasons(run.generation_execution)}`,
    );
  }

  console.log(`  Started:  ${run.started_at ? formatTime(run.started_at) : "not started"}`);
  if (run.completed_at) {
    console.log(`  Completed: ${formatTime(run.completed_at)}`);
  }
  console.log(`  Source:   ${run.trigger ? formatTrigger(run.trigger) : "-"}`);
  if (run.requested_by_label) {
    console.log(`  Requested by: ${run.requested_by_label}`);
  }
  console.log(`  Cost:     ${formatCost(run.total_cost)}${formatPartialCostSuffix(run)}`);
  if (run.total_tokens != null && run.total_tokens > 0) {
    console.log(
      `  Tokens:   ${run.total_tokens.toLocaleString()}${formatCachedSuffix(run.total_tokens, run.generation_usage)}${formatErroredGenerationSuffix(run.generation_execution)}`,
    );
  }
  if (run.total_reasoning_tokens != null) {
    const maxPart =
      run.max_call_reasoning_tokens != null
        ? dim(` · max ${run.max_call_reasoning_tokens.toLocaleString()} in one call${callSuffix(run.max_call_reasoning_call_id)}`)
        : "";
    console.log(
      `  Reasoning: ${run.total_reasoning_tokens.toLocaleString()} tok${maxPart}${formatErroredGenerationSuffix(run.generation_execution)}`,
    );
  } else if (run.total_tokens != null && run.total_tokens > 0) {
    // Unknown, not zero: the provider never reported the reasoning
    // dimension, which reads differently from "the model didn't think".
    console.log(dim("  Reasoning: not reported (provider did not send reasoning usage)"));
  }
  if (run.trace_run_id) {
    console.log(`  Trace:    ${run.trace_run_id} ${dim("(apo traces show " + run.trace_run_id + ")")}`);
  }
  if (run.error_message && run.pass_result === true) {
    // A corrected PASS keeps the executor's note; it is not an error.
    console.log(dim(`  Note:     ${run.error_message.slice(0, 500)}`));
  } else if (run.error_message) {
    console.log(`  Error:    ${run.error_message.slice(0, 500)}`);
  }

  if (notes.general.length > 0) {
    console.log(bold("\n  Notes:"));
    for (const note of notes.general) {
      console.log(formatNote(note, { indent: "    ", label: scopeLabel(note) }).join("\n"));
    }
  }

  if (run.checks_json && run.checks_json.length > 0) {
    console.log(bold("\n  Checks:"));
    console.log(formatChecks(run.checks_json, verbose, notes));
    const sjSummary = secondJudgeSummary(run.checks_json);
    if (sjSummary) console.log(dim(`\n  ${sjSummary}`));
  } else if (run.pass_result === false) {
    // Issue #8: a failed run with no checks is a registration bug, not a real
    // failure. The backend also stores this on error_message (see backend
    // finalize_task_run_with_result) — show whichever is available.
    console.log(`\n  ${run.error_message ?? NO_CHECKS_REGISTERED_MESSAGE}`);
  }

  // Deliverables summary — always shown so users discover artifacts exist.
  const manifest = run.deliverables ?? [];
  if (manifest.length > 0) {
    const summary = manifest.map((d) =>
      `${d.name} (${d.kind}${d.size_bytes ? `, ${formatBytes(d.size_bytes)}` : ""})`,
    ).join(", ");
    console.log(`\n  Deliverables: ${summary}`);
    console.log(dim(`    Read one: apo runs deliverable ${run.id} <name>`));
  }

  if (verbose) {
    // Detailed per-item listing.
    if (manifest.length > 0) {
      console.log(bold("\n  Deliverable details:"));
      for (const item of manifest) {
        const filename = item.display_filename ? dim(` (${item.display_filename})`) : "";
        console.log(
          dim(`    ${item.name}: ${item.kind}, ${item.size_bytes} bytes${filename}`),
        );
      }
    } else if (run.deliverables_json) {
      console.log(bold("\n  Deliverables:"));
      const keys = Object.keys(run.deliverables_json);
      for (const key of keys) {
        const val = run.deliverables_json[key];
        const preview = typeof val === "string"
          ? val.slice(0, 200)
          : JSON.stringify(val, null, 0).slice(0, 300);
        console.log(dim(`    ${key}: ${preview}`));
      }
    }
  }

  if (verbose && run.transcript_json) {
    console.log(bold("\n  Transcript:"));
    printTranscript(run.transcript_json);
  }
}

/** PASS / FAIL, NO VERDICT for a run the judge gave no verdict on (issue
 * #323); `-` otherwise — live runs and execution errors, whose Error line
 * says why. */
function formatResult(run: RunDetail): string {
  return formatRunResult(run);
}

/**
 * Issue #176: the backend's default attempt lease (APO_ATTEMPT_LEASE_SECONDS).
 * A live run whose beat stream has been silent this long is at risk of being
 * reaped `lost` — say so instead of leaving `batch show --json` as the only
 * window into the heartbeat.
 */
const HEARTBEAT_AT_RISK_MS = 90_000;

function formatHeartbeatLine(run: RunDetail): string | null {
  if (!run.heartbeat_at || !isRunLive(run.status)) return null;
  const ageMs = Date.now() - Date.parse(run.heartbeat_at);
  if (!Number.isFinite(ageMs)) return null;
  const line = `  Last beat: ${formatTime(run.heartbeat_at)} (${formatAge(ageMs)} ago)`;
  return ageMs > HEARTBEAT_AT_RISK_MS ? yellow(`${line} — lease at risk`) : line;
}

function formatAge(ms: number): string {
  return formatMs(Math.max(0, ms));
}

/** Milliseconds as a compact duration — `45s`, `4m 12s`, `1h 03m`. */
function formatMs(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Dimmed pointer to the observation behind a max metric, so the winning
 * call can be found in the trace without a dashboard. */
function callSuffix(callId: string | null | undefined): string {
  if (!callId) return "";
  return dim(` (observation ${callId})`);
}

/** One line of (model, provider/route) pair labels with call counts — the
 * serving-host dimension "was this run slow because of the model or the
 * host?" needs (issue #307). Empty when no pair reported a host. */
function formatHosts(pairs: ModelProviderPair[] | undefined): string {
  if (!pairs || pairs.length === 0) return "";
  const labeled = pairs.filter((p) => p.route || p.provider);
  if (labeled.length === 0) return "";
  const models = new Set(labeled.map((p) => p.model));
  const showModel = models.size > 1;
  return labeled
    .map((p) => {
      const host = p.route || p.provider || "unknown";
      return showModel ? `${p.model} @ ${host} ×${p.calls}` : `${host} ×${p.calls}`;
    })
    .join(dim(" · "));
}

function formatTokPerS(value: number): string {
  return `${value < 100 ? value.toFixed(1) : Math.round(value)} tok/s`;
}

/** The observed-serving block (issue #307): state with call/error/unknown
 * coverage, one indented line per identity group with its rate medians,
 * and the cost-coverage classification. Empty when the backend attached
 * no serving summary, so older payloads render as before. */
function formatServingSection(serving: ServingSummary | null | undefined): string[] {
  if (!serving) return [];
  const notes: string[] = [];
  if (serving.errored_calls > 0) notes.push(`${serving.errored_calls} errored`);
  if (serving.unknown_provider_calls > 0) {
    notes.push(`${serving.unknown_provider_calls} unknown provider`);
  }
  if (serving.unknown_host_calls > 0) {
    notes.push(`${serving.unknown_host_calls} unknown host`);
  }
  const notePart = notes.length > 0 ? ` (${notes.join(", ")})` : "";
  const truncatedPart = serving.groups_truncated
    ? dim(` · ${serving.total_groups} setups, showing first ${serving.groups.length}`)
    : "";
  const lines = [
    `  Serving:  ${serving.state} · ${serving.calls} call${serving.calls === 1 ? "" : "s"}${notePart}${truncatedPart}`,
  ];
  for (const group of serving.groups) {
    const erroredPart =
      group.errored_calls > 0 ? ` (${group.errored_calls} errored)` : "";
    lines.push(`    ${groupIdentityLine(group.identity)} ×${group.calls}${erroredPart}`);
    const rates = formatGroupRates(group);
    if (rates) lines.push(`      ${rates}`);
  }
  const coverage = formatCostCoverage(serving.cost_coverage);
  if (coverage) lines.push(`    Coverage: ${coverage}`);
  return lines;
}

/** "model · provider · host · route · tier" with null parts skipped;
 * "unknown" when the group carries no identity at all. */
function groupIdentityLine(identity: ServingIdentity): string {
  const parts = [
    identity.model,
    identity.api_provider,
    identity.serving_host,
    identity.route,
    identity.service_tier,
  ].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(" · ") : "unknown";
}

/** Whole-call and streaming medians with their sample counts; a median is
 * only shown when the backend computed one (failures and partial streams
 * never enter it). */
function formatGroupRates(group: ServingGroup): string | null {
  const parts: string[] = [];
  const whole = group.whole_call_rate;
  if (whole.median != null) {
    parts.push(`whole-call ${formatTokPerS(whole.median)} median of ${whole.samples}`);
  }
  const streaming = group.streaming_rate;
  if (streaming.median != null) {
    parts.push(
      `streaming ${formatTokPerS(streaming.median)} median of ${streaming.samples}`,
    );
  }
  return parts.length > 0 ? parts.join(dim(" · ")) : null;
}

/** Cost totals classified by estimate quality (issue #307): reported sums
 * first, then estimates, then unpriced/ambiguous counts; the partial flag
 * marks totals that cannot reconcile with the run's effective cost. Null
 * when there is nothing priced, unpriced, or ambiguous to say. */
function formatCostCoverage(coverage: CostCoverage): string | null {
  const parts: string[] = [];
  if (coverage.reported != null) parts.push(`${formatCost(coverage.reported)} reported`);
  if (coverage.qualified_estimate != null) {
    parts.push(`${formatCost(coverage.qualified_estimate)} qualified estimate`);
  }
  if (coverage.model_only_estimate != null) {
    parts.push(`${formatCost(coverage.model_only_estimate)} model-only estimate`);
  }
  if (coverage.unpriced_calls > 0) parts.push(`${coverage.unpriced_calls} unpriced`);
  if (coverage.ambiguous_calls > 0) parts.push(`${coverage.ambiguous_calls} ambiguous`);
  if (parts.length === 0) return coverage.partial ? dim("partial") : null;
  return parts.join(" · ") + (coverage.partial ? ` ${dim("partial")}` : "");
}

function printTranscript(transcript: Record<string, unknown>): void {  const turns = transcript.turns ?? transcript.messages ?? transcript;
  if (Array.isArray(turns)) {
    for (const turn of turns) {
      if (typeof turn !== "object" || turn === null) continue;
      const t = turn as Record<string, unknown>;
      // SDK TaskTranscriptTurn: { turnNumber, userAction, agentResponse }.
      if ("userAction" in t || "agentResponse" in t) {
        const n = typeof t.turnNumber === "number" ? t.turnNumber : "?";
        console.log(dim(`    --- Turn ${n} ---`));
        const ua = previewTranscriptValue(t.userAction);
        const ar = previewTranscriptValue(t.agentResponse);
        if (ua) console.log(dim(`    [user] ${ua}`));
        if (ar) console.log(dim(`    [agent] ${ar}`));
        continue;
      }
      // Legacy chat-style turns: { role, content }.
      const role = t.role ?? t.actor ?? t.type ?? "?";
      const preview = previewTranscriptValue(t.content ?? t.message ?? t.text);
      console.log(dim(`    [${role}] ${preview}`));
    }
  } else {
    const preview = JSON.stringify(transcript, null, 0).slice(0, 500);
    console.log(dim(`    ${preview}`));
  }
}

function previewTranscriptValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value.slice(0, 200);
  return JSON.stringify(value, null, 0).slice(0, 200);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatPartialCostSuffix(run: RunDetail): string {
  const reasons: string[] = [];
  if (run.generation_execution && run.generation_execution.errored > 0) {
    const count = run.generation_execution.errored;
    reasons.push(`${count} errored generation${count === 1 ? "" : "s"}`);
  }
  if (run.unpriced_call_count && run.unpriced_call_count > 0) {
    const count = run.unpriced_call_count;
    reasons.push(`${count} unpriced call${count === 1 ? "" : "s"}`);
  }
  return reasons.length > 0 ? dim(` (partial — ${reasons.join(", ")})`) : "";
}

/** ` (N read from cache, M written to cache)` for cache parts that sit
 * inside the total the suffix annotates. The guard catches the clear
 * contradiction (parts exceeding the total, which runs aggregated before
 * the columns went gross, issue #131, can produce); a net total that
 * happens to exceed the parts still slips through, since the CLI cannot
 * tell pre- and post-#131 rows apart. */
function formatCachedSuffix(total: number | null | undefined, usage?: GenerationUsage | null): string {
  const read = usage?.cache_read_tokens ?? 0;
  const write = usage?.cache_write_tokens ?? 0;
  if (read <= 0 && write <= 0) return "";
  if (total == null || read + write > total) return "";
  return dim(` (${read.toLocaleString()} read from cache, ${write.toLocaleString()} written to cache)`);
}

function formatErroredGenerationSuffix(execution?: GenerationExecution | null): string {
  if (!execution || execution.errored <= 0) return "";
  return dim(
    ` (partial — ${execution.errored} errored generation${execution.errored === 1 ? "" : "s"})`,
  );
}

function formatFinishReasons(execution: GenerationExecution): string {
  const reasons = Object.entries(execution.error_finish_reasons)
    .map(([reason, count]) => `${reason} ×${count}`);
  return reasons.length > 0 ? dim(` (${reasons.join(", ")})`) : "";
}
