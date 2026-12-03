import { getFlagValue, getFlagValues, parseArgs } from "../lib/args.ts";
import { resolveConfig } from "../lib/config.ts";
import { formatJson } from "../lib/format.ts";
import { apiPost } from "../lib/api.ts";
import { reportCommandError } from "../lib/command-error.ts";
import {
  failureGroupingPath,
  printGroupingState,
  validateValueFlags,
  type FailureGroupingState,
} from "../lib/failure-groups.ts";

const VALUE_FLAGS = ["project", "runs"] as const;

export async function run(argv: string[]): Promise<number> {
  const { flags, positional, multiFlags } = parseArgs(argv);
  const flagError = validateValueFlags(flags, VALUE_FLAGS);
  if (flagError) {
    console.error(flagError);
    return 2;
  }
  const groupName = positional.join(" ").trim();
  const runIds = parseRunIds(getFlagValues(multiFlags, "runs"));
  if (!groupName && runIds.length === 0) {
    console.error('Usage: apo failure-groups resolve "<group name>" [--runs <id,...>]');
    console.error("       apo failure-groups resolve --runs <run-id>[,<run-id>...]");
    return 2;
  }

  const config = resolveConfig(flags);
  const projectId = getFlagValue(flags, "project") ?? config.projectId;
  if (!projectId) {
    console.error("--project or a saved project is required");
    return 1;
  }

  let state: FailureGroupingState;
  try {
    state = await apiPost<FailureGroupingState>(
      config.backendUrl,
      failureGroupingPath(projectId, "/resolutions"),
      {
        // With a name, only these runs of that group; alone, any run, unmatched ones too.
        ...(groupName ? { group_name: groupName } : {}),
        ...(runIds.length > 0 ? { run_ids: runIds } : {}),
      },
      config,
    );
  } catch (error) {
    return reportCommandError(error, config.backendUrl);
  }

  if (config.json) {
    console.log(formatJson(state));
    return 0;
  }
  console.log(`${resolvedLabel(groupName, runIds.length)}.`);
  console.log("");
  printGroupingState(state);
  return 0;
}

function parseRunIds(entries: string[]): string[] {
  return entries
    .flatMap((entry) => entry.split(","))
    .map((id) => id.trim())
    .filter(Boolean);
}

function resolvedLabel(groupName: string, runCount: number): string {
  const runs = `${runCount} ${runCount === 1 ? "run" : "runs"}`;
  if (!groupName) return `Resolved ${runs}`;
  return runCount > 0 ? `Resolved ${runs} of "${groupName}"` : `Resolved "${groupName}"`;
}
