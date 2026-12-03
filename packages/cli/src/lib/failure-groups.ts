import { existsSync, readFileSync } from "fs";
import { envFileCandidates } from "./env-view.ts";
import { dim, formatTable } from "./format.ts";

export type FailureGroupingSettings = {
  project: string;
  enabled: boolean;
  enabled_at: string | null;
  base_url: string;
  summary_model: string;
  embedding_model: string;
  window_days?: number | null;
  has_key: boolean;
};

export type FailureGroupingPreview = {
  project: string;
  matched_runs: number;
  cached_runs: number;
  uncached_runs: number;
  limit: number;
  truncated: boolean;
  scope: string;
};

export type FailureRunSummary = {
  run_id: string;
  task_id: string;
  summary: string;
  status: string | null;
};

export type FailureGroup = {
  name: string;
  description: string;
  size: number;
  runs: FailureRunSummary[];
  resolved_at?: string | null;
};

export type FailureGroupResolution = {
  id: string;
  name: string;
  run_count: number;
  resolved_at: string;
};

export type FailureGroupingState = {
  project: string;
  status: "idle" | "running" | "ready" | "error";
  error: string | null;
  refreshed_at: string | null;
  result: {
    model: string;
    embedding_model: string;
    threshold: number | null;
    groups: FailureGroup[];
    outliers: string[];
    outlier_runs?: FailureRunSummary[];
  } | null;
  resolutions?: FailureGroupResolution[];
};

const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

export function failureGroupingPath(projectId: string, suffix = ""): string {
  return `/v1/projects/${encodeURIComponent(projectId)}/failure-grouping${suffix}`;
}

export function validateValueFlags(
  flags: Record<string, string | boolean>,
  names: readonly string[],
): string | null {
  for (const name of names) {
    if (flags[name] === true) {
      return `--${name} requires a value`;
    }
  }
  return null;
}

/**
 * Look up an env variable without mutating process.env: process.env wins, then
 * the same .env file chain `apo task run` uses (first file with the key wins).
 */
export function readEnvValue(
  varName: string,
  taskRoot: string,
  processEnv: Record<string, string | undefined> = process.env,
): { value: string; source: string } | null {
  const fromProcess = processEnv[varName];
  if (fromProcess) {
    return { value: fromProcess, source: "process env" };
  }

  for (const filePath of envFileCandidates(taskRoot)) {
    if (!existsSync(filePath)) continue;
    try {
      const content = readFileSync(filePath, "utf8");
      for (const line of content.split("\n")) {
        const parsed = parseEnvLine(line);
        if (parsed && parsed.key === varName && parsed.value) {
          return { value: parsed.value, source: filePath };
        }
      }
    } catch {
      // Unreadable .env file: skip silently, matching task-run.ts.
    }
  }

  return null;
}

function parseEnvLine(line: string): { key: string; value: string } | null {
  let trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (trimmed.startsWith("export ") || trimmed.startsWith("export\t")) {
    trimmed = trimmed.slice(6).trim();
  }
  const eq = trimmed.indexOf("=");
  if (eq <= 0) return null;
  const key = trimmed.slice(0, eq).trim();
  let raw = trimmed.slice(eq + 1).trim();
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    raw = raw.slice(1, -1);
  } else {
    const commentIdx = raw.search(/\s+#/);
    if (commentIdx >= 0) {
      raw = raw.slice(0, commentIdx).trim();
    }
  }
  return { key, value: raw };
}

export function printSettings(settings: FailureGroupingSettings): void {
  console.log(`Project:         ${settings.project}`);
  console.log(`Enabled:         ${settings.enabled ? "yes" : "no"}`);
  if (settings.enabled_at) {
    console.log(`Watching since:  ${settings.enabled_at}`);
  }
  console.log(`API key:         ${settings.has_key ? "configured" : "not set"}`);
  console.log(`Base URL:        ${settings.base_url}`);
  console.log(`Summary model:   ${settings.summary_model}`);
  console.log(`Embedding model: ${settings.embedding_model || "none (the summary model groups runs)"}`);
  console.log(`Window:          ${settings.window_days ? `last ${settings.window_days} days` : "every run"}`);
}

export function parseSinceFlag(raw: string, nowMs = Date.now()): string | null {
  const trimmed = raw.trim();
  const rel = /^(\d+)([mhd])$/i.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = rel[2].toLowerCase();
    const mult = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return new Date(nowMs - amount * mult).toISOString();
  }
  if (!ISO_DATE_PATTERN.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function printPreview(preview: FailureGroupingPreview): void {
  console.log(`Scope:    ${preview.scope}`);
  console.log(
    `Matched:  ${preview.matched_runs} failed run${preview.matched_runs === 1 ? "" : "s"}${preview.truncated ? ` (capped at ${preview.limit})` : ""}`,
  );
  console.log(`Cached:   ${preview.cached_runs} (0 model calls)`);
  console.log(`New:      ${preview.uncached_runs} (will call the configured models)`);
  console.log(dim("Dry run: no tokens spent."));
}

export function printGroupingState(state: FailureGroupingState): void {
  if (state.status === "idle") {
    console.log(dim("No failure groups yet. Run 'apo failure-groups refresh --wait'."));
    return;
  }
  if (state.status === "running") {
    console.log("Failure grouping is running. Run 'apo failure-groups show' again shortly.");
    return;
  }
  if (state.status === "error") {
    console.error(`Last refresh failed: ${state.error ?? "unknown error"}`);
    return;
  }

  const result = state.result;
  if (!result || result.groups.length === 0) {
    console.log(dim("Ready, but no failure groups matched (too few failed runs)."));
    printResolutions(state.resolutions ?? []);
    return;
  }

  const total =
    result.groups.reduce((sum, group) => sum + group.size, 0) +
    result.outliers.length;
  const rows = result.groups.map((group) => [
    group.resolved_at ? `${group.name} (failed again since resolved)` : group.name,
    String(group.size),
    total > 0 ? `${Math.round((group.size / total) * 100)}%` : "0%",
    group.description,
  ]);

  console.log(formatTable(["Mode", "Runs", "Share", "Description"], rows));
  console.log("");
  const runWord = total === 1 ? "run" : "runs";
  const modeWord = result.groups.length === 1 ? "mode" : "modes";
  console.log(
    dim(
      `${total} failed ${runWord}, ${result.groups.length} ${modeWord}, ${result.outliers.length} unmatched` +
        (state.refreshed_at ? ` (refreshed ${state.refreshed_at})` : ""),
    ),
  );
  printResolutions(state.resolutions ?? []);
}

function printResolutions(resolutions: FailureGroupResolution[]): void {
  if (resolutions.length === 0) return;
  console.log("");
  console.log(
    formatTable(
      ["Resolved", "Runs", "When", "Id"],
      resolutions.map((item) => [item.name, String(item.run_count), item.resolved_at, item.id]),
    ),
  );
  console.log(dim("Reopen one with 'apo failure-groups reopen <id>'."));
}
