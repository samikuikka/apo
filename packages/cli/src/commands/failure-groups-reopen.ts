import { getFlagValue, parseArgs } from "../lib/args.ts";
import { resolveConfig } from "../lib/config.ts";
import { formatJson } from "../lib/format.ts";
import { apiDelete } from "../lib/api.ts";
import { reportCommandError } from "../lib/command-error.ts";
import {
  failureGroupingPath,
  printGroupingState,
  validateValueFlags,
  type FailureGroupingState,
} from "../lib/failure-groups.ts";

export async function run(argv: string[]): Promise<number> {
  const { flags, positional } = parseArgs(argv);
  const flagError = validateValueFlags(flags, ["project"]);
  if (flagError) {
    console.error(flagError);
    return 2;
  }
  const resolutionId = positional[0]?.trim();
  if (!resolutionId) {
    console.error("Usage: apo failure-groups reopen <resolution id>");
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
    state = await apiDelete<FailureGroupingState>(
      config.backendUrl,
      failureGroupingPath(projectId, `/resolutions/${encodeURIComponent(resolutionId)}`),
      config,
    );
  } catch (error) {
    return reportCommandError(error, config.backendUrl);
  }

  if (config.json) {
    console.log(formatJson(state));
    return 0;
  }
  console.log(`Reopened ${resolutionId}.`);
  console.log("");
  printGroupingState(state);
  return 0;
}
