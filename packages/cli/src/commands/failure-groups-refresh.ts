import { getFlagValue, getFlagValues, parseArgs } from "../lib/args.ts";
import { resolveConfig } from "../lib/config.ts";
import { formatJson } from "../lib/format.ts";
import { apiGet, apiPost } from "../lib/api.ts";
import { reportCommandError } from "../lib/command-error.ts";
import {
  failureGroupingPath,
  parseSinceFlag,
  printGroupingState,
  printPreview,
  validateValueFlags,
  type FailureGroupingPreview,
  type FailureGroupingState,
} from "../lib/failure-groups.ts";

const POLL_INTERVAL_MS = 2000;
const MAX_WAIT_MS = 5 * 60 * 1000;
const VALUE_FLAGS = ["project", "since", "last", "limit", "batch", "runs"] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveInt(raw: string, flagName: string, max: number): number | string {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    return `--${flagName} must be an integer between 1 and ${max}, got: ${raw}`;
  }
  return n;
}

export async function run(
  argv: string[],
  options?: { pollIntervalMs?: number; maxWaitMs?: number },
): Promise<number> {
  const { flags, multiFlags } = parseArgs(argv);
  const flagError = validateValueFlags(flags, VALUE_FLAGS);
  if (flagError) {
    console.error(flagError);
    return 2;
  }

  const config = resolveConfig(flags);
  const projectId = getFlagValue(flags, "project") ?? config.projectId;
  if (!projectId) {
    console.error("--project or a saved project is required");
    return 1;
  }

  const body: Record<string, unknown> = {};

  const sinceRaw = getFlagValue(flags, "since");
  if (sinceRaw !== undefined) {
    const parsed = parseSinceFlag(sinceRaw);
    if (!parsed) {
      console.error(`--since must be a duration (e.g. 7d, 24h) or ISO date, got: ${sinceRaw}`);
      return 2;
    }
    body.since = parsed;
  }

  const lastRaw = getFlagValue(flags, "last");
  if (lastRaw !== undefined) {
    const parsed = parsePositiveInt(lastRaw, "last", 1000);
    if (typeof parsed === "string") {
      console.error(parsed);
      return 2;
    }
    body.last = parsed;
  }

  const limitRaw = getFlagValue(flags, "limit");
  if (limitRaw !== undefined) {
    const parsed = parsePositiveInt(limitRaw, "limit", 1000);
    if (typeof parsed === "string") {
      console.error(parsed);
      return 2;
    }
    body.limit = parsed;
  }

  const batchId = getFlagValue(flags, "batch");
  if (batchId !== undefined) {
    const trimmed = batchId.trim();
    if (!trimmed) {
      console.error("--batch must not be empty");
      return 2;
    }
    body.batch_id = trimmed;
  }

  const rawRuns = getFlagValues(multiFlags, "runs");
  if (rawRuns.length > 0) {
    const runIds = rawRuns
      .flatMap((entry) => entry.split(","))
      .map((id) => id.trim())
      .filter(Boolean);
    if (runIds.length === 0) {
      console.error("--runs requires at least one run ID");
      return 2;
    }
    body.run_ids = runIds;
  }

  const dryRun = flags["dry-run"] === true;
  if (dryRun) {
    let preview: FailureGroupingPreview;
    try {
      preview = await apiPost<FailureGroupingPreview>(
        config.backendUrl,
        failureGroupingPath(projectId, "/preview"),
        body,
        config,
      );
    } catch (error) {
      return reportCommandError(error, config.backendUrl);
    }
    if (config.json) {
      console.log(formatJson(preview));
    } else {
      printPreview(preview);
    }
    return 0;
  }

  const wait = flags.wait === true;
  let state: FailureGroupingState;
  try {
    state = await apiPost<FailureGroupingState>(
      config.backendUrl,
      failureGroupingPath(projectId, "/refresh"),
      body,
      config,
    );
  } catch (error) {
    return reportCommandError(error, config.backendUrl);
  }

  if (wait) {
    const interval = options?.pollIntervalMs ?? POLL_INTERVAL_MS;
    const deadline = Date.now() + (options?.maxWaitMs ?? MAX_WAIT_MS);
    while (state.status === "running" && Date.now() < deadline) {
      await sleep(interval);
      try {
        state = await apiGet<FailureGroupingState>(
          config.backendUrl,
          failureGroupingPath(projectId),
          undefined,
          config,
        );
      } catch (error) {
        return reportCommandError(error, config.backendUrl);
      }
    }
  }

  const timedOut = wait && state.status === "running";
  if (config.json) {
    console.log(formatJson(state));
    return state.status === "error" || timedOut ? 1 : 0;
  }

  if (timedOut) {
    console.error(
      "Timed out waiting for failure grouping refresh. Run 'apo failure-groups show' to check status.",
    );
    return 1;
  }

  if (!wait && state.status === "running") {
    console.log("Refresh started. Run 'apo failure-groups show' to check results.");
    return 0;
  }

  printGroupingState(state);
  return state.status === "error" ? 1 : 0;
}
