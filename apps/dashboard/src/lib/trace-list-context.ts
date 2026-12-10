/**
 * The trace list a trace page belongs to. A trace URL carries it in `list`,
 * as that list's own filter and sort query string; the page's previous/next
 * walk that list and its back link returns to it.
 */

/** The list page's filter and sort params: everything that decides which
 * rows it shows and in what order, and nothing about paging or panels. */
const LIST_KEYS = [
  "task_id",
  "environment",
  "session_id",
  "user_id",
  "tags",
  "models",
  "providers",
  "metric_name",
  "min_score",
  "max_score",
  "search",
  "service",
  "operation",
  "span_text",
  "span_filter",
  "min_duration_ms",
  "max_duration_ms",
  "created_after",
  "created_before",
  "status",
  "sort_by",
  "sort_order",
  "bookmarked",
] as const;

/** In the URL, the unfiltered list: distinct from no `list` at all. */
const ALL_TRACES = "all";

type SearchParamsLike = { get(name: string): string | null };

/** The filter and sort part of a query string, in a stable key order. */
export function traceListQuery(params: SearchParamsLike): string {
  const query = new URLSearchParams();
  for (const key of LIST_KEYS) {
    const value = params.get(key);
    if (value) query.set(key, value);
  }
  return query.toString();
}

export function traceListParams(listQuery: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(listQuery));
}

/**
 * The list a trace page walks. A link out of the list names it. Any other
 * way in (a task run, a comparison, a pasted link) names none: a task's
 * trace then walks that task's traces, and any other trace walks them all.
 */
export function resolveTraceList(
  listParam: string | undefined,
  taskId: string | null | undefined,
): string {
  if (listParam != null) return traceListQuery(new URLSearchParams(listParam));
  return taskId ? new URLSearchParams({ task_id: taskId }).toString() : "";
}

export function traceListHref(projectId: string, listQuery: string): string {
  const base = `/project/${projectId}/traces`;
  return listQuery ? `${base}?${listQuery}` : base;
}

export function traceHref(projectId: string, traceId: string, listQuery: string): string {
  const query = new URLSearchParams({ list: listQuery || ALL_TRACES });
  return `/project/${projectId}/traces/${traceId}?${query.toString()}`;
}

/** What the back link calls the list, which is also what the arrows walk. */
export function traceListLabel(listQuery: string): string {
  const keys = Object.keys(traceListParams(listQuery)).filter(
    (key) => key !== "sort_by" && key !== "sort_order",
  );
  if (keys.length === 0) return "Traces";
  if (keys.length === 1 && keys[0] === "task_id") return "Task traces";
  return "Filtered traces";
}
