import { apiClient } from "./api-client";

export interface FailureGroupingSettings {
  project: string;
  enabled: boolean;
  enabled_at: string | null;
  base_url: string;
  summary_model: string;
  embedding_model: string;
  /** Runs older than this many days leave the map; null keeps every run. */
  window_days: number | null;
  has_key: boolean;
}

export interface UpdateFailureGroupingSettingsRequest {
  enabled?: boolean;
  base_url?: string;
  /** Sent only when the user typed one; never read back. */
  api_key?: string;
  summary_model?: string;
  embedding_model?: string;
  /** 0 keeps every run. */
  window_days?: number;
}

export interface FailureRunSummary {
  run_id: string;
  task_id: string;
  summary: string;
  status: string | null;
  started_at: string | null;
  completed_at: string | null;
  failed_check_count: number | null;
  total_check_count: number | null;
  configured_model: string | null;
}

export interface FailureGroup {
  name: string;
  description: string;
  size: number;
  runs: FailureRunSummary[];
  /** Set when the group failed again after it was resolved. */
  resolved_at?: string | null;
}

export interface FailureGroupingResult {
  model: string;
  embedding_model: string;
  threshold: number | null;
  groups: FailureGroup[];
  outliers: string[];
  outlier_runs?: FailureRunSummary[];
}

export interface FailureGroupingState {
  project: string;
  status: "idle" | "running" | "ready" | "error";
  error: string | null;
  refreshed_at: string | null;
  result: FailureGroupingResult | null;
  resolutions?: FailureGroupResolution[];
}

export interface FailureGroupResolution {
  id: string;
  name: string;
  description: string;
  run_count: number;
  resolved_at: string;
  resolved_by: string | null;
}

const base = (projectId: string) =>
  `/v1/projects/${encodeURIComponent(projectId)}/failure-grouping`;

export const getFailureGroupingSettings = (projectId: string): Promise<FailureGroupingSettings> =>
  apiClient(`${base(projectId)}/settings`);

export const updateFailureGroupingSettings = (
  projectId: string,
  request: UpdateFailureGroupingSettingsRequest,
): Promise<FailureGroupingSettings> =>
  apiClient(`${base(projectId)}/settings`, { method: "PUT", body: request });

export const refreshFailureGrouping = (projectId: string): Promise<FailureGroupingState> =>
  apiClient(`${base(projectId)}/refresh`, { method: "POST" });

export const getFailureGroupingState = (projectId: string): Promise<FailureGroupingState> =>
  apiClient(base(projectId));

/** Names can repeat, so the shown group's run ids say which group is meant. */
export const resolveFailureGroup = (
  projectId: string,
  group: FailureGroup,
): Promise<FailureGroupingState> =>
  apiClient(`${base(projectId)}/resolutions`, {
    method: "POST",
    body: { group_name: group.name, run_ids: group.runs.map((run) => run.run_id) },
  });

export const reopenFailureGroup = (
  projectId: string,
  resolutionId: string,
): Promise<FailureGroupingState> =>
  apiClient(`${base(projectId)}/resolutions/${encodeURIComponent(resolutionId)}`, {
    method: "DELETE",
  });
