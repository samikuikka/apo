import type {
  LoggedCall,
  Trace as SharedTrace,
  TraceDetail as SharedTraceDetail,
  TraceMetric,
} from "@/components/trace-detail";
import { apiClient, apiClientRaw } from "./api-client";
import { isApiError } from "./api-error";
import { getBrowserBackendBaseUrl } from "./config";
import { backendFetch } from "./backend-fetch";
import { traceListParams } from "./trace-list-context";

export type { TraceMetric };

interface TraceSummaryTransport {
  id: string;
  project: string;
  flow_name: string | null;
  task_id: string | null;
  version: string | null;
  session_id: string | null;
  environment: string;
  tags: string[];
  user_id: string | null;
  primary_model: string | null;
  providers: string[] | null;
  service_name: string | null;
  call_count: number;
  duration_ms: number | null;
  created_at: string;
  completed_at: string | null;
  status: string;
  error_count: number;
  warning_count: number;
  metrics: TraceMetric[];
  input_preview: string | null;
  output_preview: string | null;
  bookmarked: boolean;
}

export interface TraceSummary {
  id: string;
  project: string;
  scopeKey: string | null;
  task_id: string | null;
  version: string | null;
  session_id: string | null;
  environment: string;
  tags: string[];
  user_id: string | null;
  primary_model: string | null;
  /** Distinct serving-host labels (route wins over provider; issue #307).
   * Empty when no call reported a host. */
  providers: string[];
  serviceName: string | null;
  call_count: number;
  duration_ms: number | null;
  created_at: string;
  completed_at: string | null;
  status: string;
  error_count: number;
  warning_count: number;
  metrics: TraceMetric[];
  input_preview: string | null;
  output_preview: string | null;
  bookmarked: boolean;
}

export type TraceDetail = SharedTraceDetail;

type TraceTransport = Omit<SharedTrace, "scopeKey"> & {
  flow_name: string | null;
};

interface TraceDetailTransport {
  run: TraceTransport;
  metrics: TraceMetric[];
  calls: LoggedCall[];
  /** Present on `?slim=true` responses — call payloads are deferred. */
  slim_calls?: boolean;
}

export interface GetTraceDetailOptions {
  /** `slim: true` (the default here): omit per-call input/output/tool
   * payloads (agentic traces ship megabytes of accumulated history
   * otherwise); the selected call's full payload is fetched separately
   * via `getCallDetail`. `slim: false` fetches the full payloads. */
  slim?: boolean;
}

interface PaginatedTraceSummaryTransport {
  data: TraceSummaryTransport[];
  total_count: number;
  page: number;
  page_size: number;
  total_pages: number;
}

export interface PaginatedTraceSummary {
  data: TraceSummary[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface TraceFilterOptions {
  projects?: string[];
  tasks?: string[];
  models?: string[];
  metrics?: string[];
}

export interface TraceListParams {
  project?: string;
  taskId?: string;
  environment?: string;
  sessionId?: string;
  userId?: string;
  tags?: string;
  models?: string;
  /** Comma-separated serving provider/route list (issue #307). */
  providers?: string;
  metricName?: string;
  minScore?: string;
  maxScore?: string;
  search?: string;
  service?: string;
  operation?: string;
  spanText?: string;
  spanFilter?: string;
  minDurationMs?: string;
  maxDurationMs?: string;
  createdAfter?: string;
  createdBefore?: string;
  status?: string;
  sortBy?: string;
  sortOrder?: string;
  bookmarked?: boolean;
  page?: number;
  pageSize?: number;
}

export interface TraceExportFile {
  blob: Blob;
  filename: string;
}

const _CONTENT_DISPOSITION_FILENAME = /filename="?([^";]+)"?/i;

export const exportTraces = async (
  runIds: string[],
): Promise<TraceExportFile> => {
  const res = await apiClientRaw("/v1/runs/bulk-export", {
    method: "POST",
    body: { run_ids: runIds, format: "json" },
  });
  const disposition = res.headers?.get("content-disposition") ?? "";
  const match = _CONTENT_DISPOSITION_FILENAME.exec(disposition);
  return {
    blob: await res.blob(),
    filename: match?.[1] ?? "runs_export.json",
  };
};

export interface FacetBucket {
  value: string;
  count: number;
}

const NO_CACHE = { cache: "no-store" } as const;

function normalizeTraceSummary(
  trace: TraceSummaryTransport,
): TraceSummary {
  return {
    id: trace.id,
    project: trace.project,
    scopeKey: trace.flow_name,
    task_id: trace.task_id,
    version: trace.version,
    session_id: trace.session_id,
    environment: trace.environment,
    tags: trace.tags,
    user_id: trace.user_id,
    primary_model: trace.primary_model,
    providers: trace.providers ?? [],
    serviceName: trace.service_name ?? null,
    call_count: trace.call_count,
    duration_ms: trace.duration_ms,
    created_at: trace.created_at,
    completed_at: trace.completed_at,
    status: trace.status,
    error_count: trace.error_count,
    warning_count: trace.warning_count,
    metrics: trace.metrics,
    input_preview: trace.input_preview,
    output_preview: trace.output_preview,
    bookmarked: trace.bookmarked,
  };
}

function normalizeTraceDetail(
  traceDetail: TraceDetailTransport,
): SharedTraceDetail {
  const { flow_name, ...run } = traceDetail.run;
  return {
    ...traceDetail,
    run: {
      ...run,
      scopeKey: flow_name ?? null,
    },
  };
}

export async function listTraces(
  params: TraceListParams,
): Promise<PaginatedTraceSummary> {
  const data = await apiClient<PaginatedTraceSummaryTransport>("/v1/runs", {
    ...NO_CACHE,
    query: {
      project: params.project,
      task_id: params.taskId,
      environment: params.environment,
      session_id: params.sessionId,
      user_id: params.userId,
      tags: params.tags,
      models: params.models,
      providers: params.providers,
      metric_name: params.metricName,
      min_score: params.minScore,
      max_score: params.maxScore,
      search: params.search,
      service: params.service,
      operation: params.operation,
      span_text: params.spanText,
      span_filter: params.spanFilter,
      min_duration_ms: params.minDurationMs,
      max_duration_ms: params.maxDurationMs,
      created_after: params.createdAfter,
      created_before: params.createdBefore,
      status: params.status,
      sort_by: params.sortBy,
      sort_order: params.sortOrder,
      bookmarked: params.bookmarked,
      page: params.page ?? 0,
      page_size: params.pageSize ?? 40,
    },
  });
  return {
    data: data.data.map(normalizeTraceSummary),
    totalCount: data.total_count,
    page: data.page,
    pageSize: data.page_size,
    totalPages: data.total_pages,
  };
}

// Four parallel fetches where each tolerates individual failure — stays on
// the low-level fetch so a failing endpoint returns undefined rather than
// rejecting the whole Promise.all.
export async function getTraceFilterOptions(): Promise<TraceFilterOptions> {
  const [projectsRes, tasksRes, modelsRes, metricsRes] = await Promise.all([
    backendFetch(`${getBrowserBackendBaseUrl()}/v1/runs/distinct-projects`, NO_CACHE),
    backendFetch(`${getBrowserBackendBaseUrl()}/v1/runs/distinct-tasks`, NO_CACHE),
    backendFetch(`${getBrowserBackendBaseUrl()}/v1/runs/distinct-models`, NO_CACHE),
    backendFetch(`${getBrowserBackendBaseUrl()}/v1/runs/distinct-metrics`, NO_CACHE),
  ]);

  const [projects, tasks, models, metrics] = await Promise.all([
    projectsRes.ok ? projectsRes.json() : undefined,
    tasksRes.ok ? tasksRes.json() : undefined,
    modelsRes.ok ? modelsRes.json() : undefined,
    metricsRes.ok ? metricsRes.json() : undefined,
  ]);

  return { projects, tasks, models, metrics };
}

export interface AdjacentTraces {
  prev_id: string | null;
  next_id: string | null;
}

/** The traces above and below this one in the trace list `listQuery` names. */
export async function getAdjacentTraces(
  runId: string,
  projectId?: string,
  listQuery = "",
): Promise<AdjacentTraces> {
  try {
    return await apiClient<AdjacentTraces>(`/v1/runs/${runId}/adjacent`, {
      ...NO_CACHE,
      query: { ...traceListParams(listQuery), project: projectId },
    });
  } catch {
    return { prev_id: null, next_id: null };
  }
}

export async function getTraceDetail(
  runId: string,
  projectId?: string,
  signal?: AbortSignal,
  options?: GetTraceDetailOptions,
): Promise<TraceDetail> {
  try {
    // The flag is always explicit: the backend's slim default may change,
    // but what this app renders must not drift with it.
    const data = await apiClient<TraceDetailTransport>(`/v1/runs/${runId}`, {
      ...NO_CACHE,
      query: { project: projectId, slim: options?.slim !== false },
      signal,
    });
    return normalizeTraceDetail(data);
  } catch (error) {
    if (isApiError(error) && error.status === 404) {
      throw new Error("Trace not found");
    }
    throw error;
  }
}

/** Full payload for ONE call of a trace — the on-demand companion of a
 * `?slim=true` trace fetch. */
export async function getCallDetail(
  runId: string,
  callId: string,
  projectId?: string,
  signal?: AbortSignal,
): Promise<LoggedCall> {
  return apiClient<LoggedCall>(`/v1/runs/${runId}/calls/${callId}`, {
    ...NO_CACHE,
    query: { project: projectId },
    signal,
  });
}

export const bulkDeleteTraces = (runIds: string[]): Promise<void> =>
  apiClient("/v1/runs/bulk-delete", {
    method: "POST",
    body: { run_ids: runIds },
  });

interface TraceSessionSummaryTransport {
  session_id: string;
  trace_count: number;
  first_trace_at: string;
  last_trace_at: string;
  total_cost: number;
  total_tokens: number;
}

export interface TraceSessionSummary {
  id: string;
  traceCount: number;
  firstTraceAt: string;
  lastTraceAt: string;
  totalCost: number;
  totalTokens: number;
}

interface PaginatedTraceSessionSummaryTransport {
  data: TraceSessionSummaryTransport[];
  total_count: number;
  page: number;
  page_size: number;
  total_pages: number;
}

export interface PaginatedTraceSessionSummary {
  data: TraceSessionSummary[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

function normalizeTraceSessionSummary(
  session: TraceSessionSummaryTransport,
): TraceSessionSummary {
  return {
    id: session.session_id,
    traceCount: session.trace_count,
    firstTraceAt: session.first_trace_at,
    lastTraceAt: session.last_trace_at,
    totalCost: session.total_cost,
    totalTokens: session.total_tokens,
  };
}

export async function listTraceSessions(
  project?: string,
  page: number = 0,
  pageSize: number = 20,
): Promise<PaginatedTraceSessionSummary | null> {
  try {
    const data = await apiClient<PaginatedTraceSessionSummaryTransport>(
      "/v1/runs/sessions",
      { ...NO_CACHE, query: { project, page, page_size: pageSize } },
    );
    return {
      data: data.data.map(normalizeTraceSessionSummary),
      totalCount: data.total_count,
      page: data.page,
      pageSize: data.page_size,
      totalPages: data.total_pages,
    };
  } catch {
    return null;
  }
}

export const toggleBookmark = (
  runId: string,
): Promise<{ id: string; bookmarked: boolean }> =>
  apiClient(`/v1/runs/${runId}/bookmark`, { method: "PATCH" });

export const saveCorrection = (
  runId: string,
  callId: string,
  correctedOutput: string | null,
): Promise<{ id: string; corrected_output: string | null }> =>
  apiClient(`/v1/runs/${runId}/calls/${callId}/correction`, {
    method: "PATCH",
    body: { corrected_output: correctedOutput },
  });


export interface SpanFieldFacets {
  services: { value: string; count: number }[];
  operations: { value: string; count: number }[];
}

/** Span-derived facet buckets for the traces filter bar. */
export async function fetchSpanFieldFacets(
  projectId: string,
  signal?: AbortSignal,
): Promise<SpanFieldFacets | null> {
  try {
    const data = await apiClient<{ services: { value: string; count: number }[]; operations: { value: string; count: number }[] }>(
      "/v1/runs/facets/span-fields",
      {
        ...NO_CACHE,
        signal,
        query: { project: projectId },
      },
    );
    return { services: data.services ?? [], operations: data.operations ?? [] };
  } catch {
    return null; // Filter bar works without facets; dropdowns just start empty.
  }
}
