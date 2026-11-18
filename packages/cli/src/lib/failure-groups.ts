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

export type FailureGroup = {
  name: string;
  description: string;
  size: number;
  runs: Array<{
    run_id: string;
    task_id: string;
    summary: string;
    status: string | null;
  }>;
};

export type FailureGroupingState = {
  project: string;
  status: "idle" | "running" | "ready" | "error";
  error: string | null;
  refreshed_at: string | null;
  result: {
    model: string;
    embedding_model: string;
    threshold: number;
    groups: FailureGroup[];
    outliers: string[];
  } | null;
};

export function failureGroupingPath(projectId: string, suffix = ""): string {
  return `/v1/projects/${encodeURIComponent(projectId)}/failure-grouping${suffix}`;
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
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        if (key !== varName) continue;
        const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (value) {
          return { value, source: filePath };
        }
      }
    } catch {
      // Unreadable .env file: skip silently, matching task-run.ts.
    }
  }

  return null;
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
  console.log(`Embedding model: ${settings.embedding_model}`);
}

/**
 * Parse a relative duration ("7d", "24h", "30m") or ISO date/datetime into an
 * ISO-8601 UTC string for the refresh scope API.
 */
export function parseSinceFlag(raw: string, nowMs = Date.now()): string | null {
  const rel = /^(\d+)([mhd])$/i.exec(raw.trim());
  if (rel) {
    const amount = Number(rel[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = rel[2].toLowerCase();
    const mult = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return new Date(nowMs - amount * mult).toISOString();
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function printPreview(preview: FailureGroupingPreview): void {
  console.log(`Scope:    ${preview.scope}`);
  console.log(`Matched:  ${preview.matched_runs} failed run${preview.matched_runs === 1 ? "" : "s"}${preview.truncated ? ` (capped at ${preview.limit})` : ""}`);
  console.log(`Cached:   ${preview.cached_runs} (0 model calls)`);
  console.log(`New:      ${preview.uncached_runs} (will call summary + embedding models)`);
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
    return;
  }

  const total =
    result.groups.reduce((sum, group) => sum + group.size, 0) +
    result.outliers.length;
  const rows = result.groups.map((group) => [
    group.name,
    String(group.size),
    total > 0 ? `${Math.round((group.size / total) * 100)}%` : "0%",
    group.description,
  ]);

  console.log(formatTable(["Mode", "Runs", "Share", "Description"], rows));
  console.log("");
  console.log(
    dim(
      `${total} failed runs, ${result.groups.length} modes, ${result.outliers.length} unmatched` +
        (state.refreshed_at ? ` (refreshed ${state.refreshed_at})` : ""),
    ),
  );
}
