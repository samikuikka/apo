import { getFlagValue, parseArgs } from "../lib/args.ts";
import { resolveConfig } from "../lib/config.ts";
import { formatJson } from "../lib/format.ts";
import { apiGet, apiPut } from "../lib/api.ts";
import { reportCommandError } from "../lib/command-error.ts";
import {
  failureGroupingPath,
  printSettings,
  readEnvValue,
  type FailureGroupingSettings,
} from "../lib/failure-groups.ts";

export async function run(argv: string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const config = resolveConfig(flags);

  const projectId = getFlagValue(flags, "project") ?? config.projectId;
  if (!projectId) {
    console.error("--project or a saved project is required");
    return 1;
  }

  const enable = flags.enable === true;
  const disable = flags.disable === true;
  if (enable && disable) {
    console.error("Cannot pass both --enable and --disable");
    return 2;
  }

  const modelKeyFlag = getFlagValue(flags, "model-key");
  const keyEnvFlag = getFlagValue(flags, "key-env");
  const fromEnv = flags["from-env"] === true;
  const baseUrl = getFlagValue(flags, "base-url");
  const summaryModel = getFlagValue(flags, "summary-model");
  const embeddingModel = getFlagValue(flags, "embedding-model");

  let apiKey: string | undefined = modelKeyFlag;
  if (!apiKey && (fromEnv || keyEnvFlag)) {
    const varName = keyEnvFlag ?? "OPENROUTER_API_KEY";
    const resolved = readEnvValue(varName, config.taskRoot);
    if (!resolved) {
      console.error(
        `Environment variable ${varName} was not found in process env or .env files`,
      );
      return 1;
    }
    apiKey = resolved.value;
  }

  const body: Record<string, unknown> = {};
  if (enable) body.enabled = true;
  if (disable) body.enabled = false;
  if (apiKey !== undefined) body.api_key = apiKey;
  if (baseUrl !== undefined) body.base_url = baseUrl;
  if (summaryModel !== undefined) body.summary_model = summaryModel;
  if (embeddingModel !== undefined) body.embedding_model = embeddingModel;

  const path = failureGroupingPath(projectId, "/settings");
  let settings: FailureGroupingSettings;
  try {
    settings =
      Object.keys(body).length === 0
        ? await apiGet<FailureGroupingSettings>(config.backendUrl, path, undefined, config)
        : await apiPut<FailureGroupingSettings>(config.backendUrl, path, body, config);
  } catch (error) {
    return reportCommandError(error, config.backendUrl);
  }

  if (config.json) {
    console.log(formatJson(settings));
    return 0;
  }

  printSettings(settings);
  return 0;
}
