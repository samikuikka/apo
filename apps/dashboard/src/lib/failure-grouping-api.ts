/**
 * Failure grouping API: per-project settings (toggle + model connection),
 * refresh trigger, and the resulting grouped state. The API key is
 * write-only; reads carry `has_key`.
 */
import { apiClient } from "./api-client";

export interface FailureGroupingSettings {
  project: string;
  enabled: boolean;
  enabled_at: string | null;
  base_url: string;
  summary_model: string;
  embedding_model: string;
  has_key: boolean;
}

export interface UpdateFailureGroupingSettingsRequest {
  enabled?: boolean;
  base_url?: string;
  /** Sent only when the user typed one; never read back. */
  api_key?: string;
  summary_model?: string;
  embedding_model?: string;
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
}

export interface FailureGroupingResult {
  model: string;
  embedding_model: string;
  threshold: number;
  groups: FailureGroup[];
  outliers: string[];
}

export interface FailureGroupingState {
  project: string;
  status: "idle" | "running" | "ready" | "error";
  error: string | null;
  refreshed_at: string | null;
  result: FailureGroupingResult | null;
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
