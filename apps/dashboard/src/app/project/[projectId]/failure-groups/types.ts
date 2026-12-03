import type {
  FailureGroupingResult,
  FailureRunSummary,
} from "@/lib/failure-grouping-api";

export type Picked = { kind: "group"; groupIndex: number } | { kind: "unmatched" };
export type Selection = Picked | null;
export type StatusFilter = "failed" | "error" | "all";

export type FailureRunRow = FailureRunSummary & {
  mode: string;
  groupIndex: number | null;
};

export function taskFamily(taskId: string): string {
  const slash = taskId.lastIndexOf("/");
  return slash === -1 ? taskId : taskId.slice(slash + 1);
}

export function resolveSelection(
  selection: Selection,
  result: FailureGroupingResult | null,
): Selection {
  if (!selection || !result) return null;
  if (selection.kind === "group") {
    return selection.groupIndex >= 0 && selection.groupIndex < result.groups.length
      ? selection
      : null;
  }
  return result.outliers.length > 0 ? selection : null;
}

export function outlierRowsFor(
  result: FailureGroupingResult,
  statusFilter: StatusFilter,
  includeUnknownStatus: boolean,
): FailureRunRow[] {
  const byId = new Map<string, FailureRunSummary>();
  for (const run of result.outlier_runs ?? []) {
    byId.set(run.run_id, run);
  }
  const rows: FailureRunRow[] = [];
  for (const runId of result.outliers) {
    const summary = byId.get(runId);
    if (summary) {
      if (matchesStatus(summary.status, statusFilter, includeUnknownStatus)) {
        rows.push({ ...summary, mode: "__unmatched", groupIndex: null });
      }
    } else if (includeUnknownStatus || statusFilter === "all") {
      rows.push(blankRun(runId));
    }
  }
  return rows;
}

/**
 * The result as the map and counts show it under a status filter: each group
 * keeps its index (selection refers to it) with only matching runs, and
 * unmatched keeps the runs whose status matches or is unknown. A group with no
 * matching runs ends up with size 0, and the map leaves it out.
 */
export function visibleResult(
  result: FailureGroupingResult,
  statusFilter: StatusFilter,
): FailureGroupingResult {
  if (statusFilter === "all") return result;
  const groups = result.groups.map((group) => {
    const runs = group.runs.filter((run) => matchesStatus(run.status, statusFilter, false));
    return { ...group, runs, size: runs.length };
  });
  // An id-only outlier (older results) has no known status, so it stays, as in the run list.
  const statusById = new Map((result.outlier_runs ?? []).map((run) => [run.run_id, run.status]));
  const outliers = result.outliers.filter((runId) =>
    matchesStatus(statusById.get(runId) ?? null, statusFilter, true),
  );
  const kept = new Set(outliers);
  return {
    ...result,
    groups,
    outliers,
    outlier_runs: (result.outlier_runs ?? []).filter((run) => kept.has(run.run_id)),
  };
}

export function rowsFor(
  result: FailureGroupingResult,
  selection: Selection,
  statusFilter: StatusFilter,
): FailureRunRow[] {
  if (selection?.kind === "group") {
    const group = result.groups[selection.groupIndex];
    if (!group) return [];
    return group.runs
      .filter((run) => matchesStatus(run.status, statusFilter, false))
      .map((run) => ({ ...run, mode: group.name, groupIndex: selection.groupIndex }));
  }
  if (selection?.kind === "unmatched") {
    return outlierRowsFor(result, statusFilter, true);
  }
  return [
    ...result.groups.flatMap((group, groupIndex) =>
      group.runs
        .filter((run) => matchesStatus(run.status, statusFilter, false))
        .map((run) => ({ ...run, mode: group.name, groupIndex })),
    ),
    ...outlierRowsFor(result, statusFilter, false),
  ];
}

function matchesStatus(
  status: string | null,
  statusFilter: StatusFilter,
  includeUnknown: boolean,
): boolean {
  if (statusFilter === "all") return true;
  if (status === null) return includeUnknown;
  return status === statusFilter;
}

function blankRun(runId: string): FailureRunRow {
  return {
    run_id: runId,
    task_id: "",
    summary: "",
    status: null,
    started_at: null,
    completed_at: null,
    failed_check_count: null,
    total_check_count: null,
    configured_model: null,
    mode: "__unmatched",
    groupIndex: null,
  };
}
