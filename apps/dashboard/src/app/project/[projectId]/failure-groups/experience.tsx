"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { formatTaskRunRelativeTime } from "@/components/task-run-list.utils";
import { Button } from "@/components/ui/button";
import {
  getFailureGroupingState,
  refreshFailureGrouping,
  reopenFailureGroup,
  resolveFailureGroup,
  type FailureGroup,
  type FailureGroupResolution,
  type FailureGroupingResult,
  type FailureGroupingSettings,
  type FailureGroupingState,
} from "@/lib/failure-grouping-api";
import GroupMap from "./GroupMap";
import RunsTable from "./RunsTable";
import SettingsDialog from "./SettingsDialog";
import { groupHue } from "./treemap";
import {
  resolveSelection,
  rowsFor,
  visibleResult,
  type Picked,
  type Selection,
  type StatusFilter,
} from "./types";

interface FailureGroupsExperienceProps {
  projectId: string;
  initialSettings: FailureGroupingSettings | null;
  initialState: FailureGroupingState | null;
}

const STATUS_LABEL: Record<StatusFilter, string> = {
  failed: "Failed",
  error: "Errored",
  all: "All",
};

export default function FailureGroupsExperience({
  projectId,
  initialSettings,
  initialState,
}: FailureGroupsExperienceProps) {
  const [settings, setSettings] = useState(initialSettings);
  const [state, setState] = useState(initialState);
  const [selection, setSelection] = useState<Selection>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("failed");
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);

  const active = Boolean(settings?.enabled && settings.has_key);
  const result = state?.result ?? null;
  const effectiveSelection = resolveSelection(selection, result);

  // Poll while a refresh runs. An interval, not a timeout chain: the dep is
  // `status`, which stays "running" between polls, so a one-shot timeout
  // would never reschedule.
  useEffect(() => {
    if (state?.status !== "running") return;
    let cancelled = false;
    const id = setInterval(() => {
      getFailureGroupingState(projectId)
        .then((next) => {
          if (!cancelled) setState(next);
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [state?.status, projectId]);

  function toggle(next: Picked) {
    const deselect =
      selection?.kind === next.kind
      && (next.kind !== "group" || selection.kind !== "group" || selection.groupIndex === next.groupIndex);
    setSelection(deselect ? null : next);
  }

  function changeStatusFilter(next: StatusFilter) {
    setStatusFilter(next);
    // The map follows the filter, so a picked group it no longer shows is let go.
    if (selection && result && rowsFor(result, selection, next).length === 0) {
      setSelection(null);
    }
  }

  async function act(run: () => Promise<FailureGroupingState>, fallback: string) {
    setActionError(null);
    setActing(true);
    try {
      setState(await run());
      setSelection(null);
    } catch (exc) {
      setActionError(exc instanceof Error ? exc.message : fallback);
    } finally {
      setActing(false);
    }
  }

  function resolveGroup(group: FailureGroup) {
    return act(() => resolveFailureGroup(projectId, group), "Could not resolve the group.");
  }

  function saveSettings(next: FailureGroupingSettings) {
    const windowChanged = next.window_days !== settings?.window_days;
    setSettings(next);
    // The window decides which runs the state holds, so a new one needs a new read.
    if (windowChanged) {
      getFailureGroupingState(projectId)
        .then(setState)
        .catch(() => undefined);
    }
  }

  function reopenGroup(resolutionId: string) {
    return act(() => reopenFailureGroup(projectId, resolutionId), "Could not reopen the group.");
  }

  async function refresh() {
    setRefreshError(null);
    try {
      setState(await refreshFailureGrouping(projectId));
    } catch (exc) {
      setRefreshError(exc instanceof Error ? exc.message : "Could not start refresh.");
    }
  }

  if (!active) {
    return (
      <main className="mx-auto min-h-svh max-w-7xl px-6 py-6">
        <Header
          settings={settings}
          onSettingsChange={saveSettings}
          projectId={projectId}
          onRefresh={refresh}
          refreshing={state?.status === "running"}
          showActions={false}
        />
        <OffStateCard
          settings={settings}
          projectId={projectId}
          onSaved={saveSettings}
        />
      </main>
    );
  }

  const errorBanner =
    refreshError
    ?? actionError
    ?? (state?.status === "error" && state.error ? `Last refresh failed: ${state.error}` : null);

  return (
    <main className="mx-auto min-h-svh max-w-7xl px-6 py-6">
      <Header
        settings={settings}
        onSettingsChange={saveSettings}
        projectId={projectId}
        onRefresh={refresh}
        refreshing={state?.status === "running"}
      />
      {errorBanner ? (
        <p role="alert" className="mt-4 border border-destructive/50 p-3 text-xs text-destructive">
          {errorBanner}
        </p>
      ) : null}
      <ActiveGroupsBody
        result={result}
        state={state}
        enabledAt={settings?.enabled_at ?? null}
        selection={effectiveSelection}
        statusFilter={statusFilter}
        projectId={projectId}
        windowDays={settings?.window_days ?? null}
        acting={acting}
        onToggle={toggle}
        onStatusFilterChange={changeStatusFilter}
        onClear={() => setSelection(null)}
        onResolve={resolveGroup}
      />
      <ResolvedGroups
        resolutions={state?.resolutions ?? []}
        acting={acting}
        onReopen={reopenGroup}
      />
    </main>
  );
}

function OffStateCard({
  settings,
  projectId,
  onSaved,
}: {
  settings: FailureGroupingSettings | null;
  projectId: string;
  onSaved: (next: FailureGroupingSettings) => void;
}) {
  const setupLabel = settings?.has_key ? "Turn On Grouping" : "Add API Key & Turn On";
  return (
    <div className="mt-8 max-w-xl border border-border p-6">
      <h2 className="text-sm font-semibold">Failure grouping is off</h2>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        Group new failed runs into named failure modes using your own model
        API key. Old runs are never processed automatically; you or an agent
        can backfill older runs with an explicit scope.
      </p>
      <div className="mt-4">
        <SettingsDialog
          settings={settings}
          projectId={projectId}
          onSaved={onSaved}
          asSetup
          setupLabel={setupLabel}
        />
      </div>
      <p className="mt-4 text-xs text-muted-foreground">
        Or run from your terminal or agent:{" "}
        <code className="font-mono text-foreground">
          apo failure-groups config --enable --from-env
        </code>
      </p>
    </div>
  );
}

function ActiveGroupsBody({
  result,
  state,
  enabledAt,
  selection,
  statusFilter,
  projectId,
  windowDays,
  acting,
  onToggle,
  onStatusFilterChange,
  onClear,
  onResolve,
}: {
  result: FailureGroupingResult | null;
  state: FailureGroupingState | null;
  enabledAt: string | null;
  selection: Selection;
  statusFilter: StatusFilter;
  projectId: string;
  windowDays: number | null;
  acting: boolean;
  onToggle: (next: Picked) => void;
  onStatusFilterChange: (next: StatusFilter) => void;
  onClear: () => void;
  onResolve: (group: FailureGroup) => void;
}) {
  const hasGroups = Boolean(result && result.groups.length > 0);
  const hasOutliers = Boolean(result && result.outliers.length > 0);

  if (result && (hasGroups || hasOutliers)) {
    const visible = visibleResult(result, statusFilter);
    const visibleModes = visible.groups.filter((group) => group.size > 0).length;
    const shown =
      visible.groups.reduce((sum, group) => sum + group.size, 0) + visible.outliers.length;
    const runLabel = statusFilter === "all" ? "" : `${STATUS_LABEL[statusFilter].toLowerCase()} `;
    const selectionKey =
      selection?.kind === "group" ? `group-${selection.groupIndex}` : (selection?.kind ?? "all");
    const tableKey = `${selectionKey}:${statusFilter}`;

    return (
      <>
        <p className="mt-4 text-xs text-muted-foreground">
          {shown} {runLabel}{shown === 1 ? "run" : "runs"} · {visibleModes}{" "}
          {visibleModes === 1 ? "mode" : "modes"} · {visible.outliers.length} unmatched
          {windowDays ? ` · last ${windowDays} days` : ""}
          {state?.refreshed_at ? ` · refreshed ${formatTaskRunRelativeTime(state.refreshed_at)}` : ""}
        </p>
        {hasGroups && shown === 0 ? (
          <p className="mt-3 text-xs text-muted-foreground">
            No {runLabel}runs in the current groups. Switch the status filter to see the others.
          </p>
        ) : hasGroups ? (
          <GroupMap className="mt-2" result={visible} selection={selection} onToggle={onToggle} />
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">
            No repeated failure modes yet. Unmatched runs are listed below and will cluster once similar failures recur.
          </p>
        )}
        <SelectionBar
          result={result}
          selection={hasGroups ? selection : { kind: "unmatched" }}
          hasGroups={hasGroups}
          statusFilter={statusFilter}
          acting={acting}
          onStatusFilterChange={onStatusFilterChange}
          onClear={onClear}
          onResolve={onResolve}
        />
        <RunsTable
          key={tableKey}
          result={result}
          selection={hasGroups ? selection : { kind: "unmatched" }}
          statusFilter={statusFilter}
          projectId={projectId}
        />
      </>
    );
  }

  if (state?.status === "running") {
    return <p className="mt-10 text-xs text-muted-foreground">Grouping failed runs…</p>;
  }

  return (
    <div className="mt-8 max-w-xl border border-border p-6">
      <h2 className="text-sm font-semibold">No groups yet</h2>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        New failed runs are grouped automatically
        {enabledAt ? ` (watching since ${formatTaskRunRelativeTime(enabledAt)})` : ""}
        . Old runs before that are skipped so you never get a surprise bill.
      </p>
      <p className="mt-3 text-xs text-muted-foreground">
        Backfill older runs via CLI or agent:{" "}
        <code className="font-mono text-foreground">
          apo failure-groups refresh --last 50 --dry-run
        </code>
      </p>
    </div>
  );
}

function Header({
  settings,
  onSettingsChange,
  projectId,
  onRefresh,
  refreshing,
  showActions = true,
}: {
  settings: FailureGroupingSettings | null;
  onSettingsChange: (next: FailureGroupingSettings) => void;
  projectId: string;
  onRefresh: () => void | Promise<void>;
  refreshing: boolean;
  /** Off state: the setup card below is the only entry point, so the header
   *  shows no Settings/Refresh buttons that would duplicate or dead-end it. */
  showActions?: boolean;
}) {
  return (
    <header className="flex flex-wrap items-center gap-3">
      <h1 className="text-[18px] font-semibold tracking-tight">Failure Groups</h1>
      {showActions ? (
        <div className="ml-auto flex items-center gap-2">
          <SettingsDialog settings={settings} projectId={projectId} onSaved={onSettingsChange} />
          <Button variant="default" type="button" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? "Refreshing…" : "Refresh Groups"}
          </Button>
        </div>
      ) : null}
    </header>
  );
}

function SelectionBar({
  result,
  selection,
  hasGroups,
  statusFilter,
  acting,
  onStatusFilterChange,
  onClear,
  onResolve,
}: {
  result: FailureGroupingResult;
  selection: Selection;
  hasGroups: boolean;
  statusFilter: StatusFilter;
  acting: boolean;
  onStatusFilterChange: (next: StatusFilter) => void;
  onClear: () => void;
  onResolve: (group: FailureGroup) => void;
}) {
  const selectedGroup = selection?.kind === "group" ? result.groups[selection.groupIndex] : undefined;
  const selectedName = selectedGroup?.name ?? (selection?.kind === "unmatched" ? "Unmatched runs" : null);
  return (
    <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {hasGroups && selectedName ? (
        <>
          <span className="inline-flex items-center gap-1.5 border border-border bg-card px-2 py-1 text-foreground">
            <span
              className="h-2 w-2"
              style={{
                backgroundColor:
                  selection?.kind === "group"
                    ? groupHue(selection.groupIndex)
                    : "var(--muted-foreground)",
              }}
            />
            {selectedName}
            <button type="button" aria-label="Clear group filter" onClick={onClear} className="ml-1">
              <X className="h-3 w-3" />
            </button>
          </span>
          <span>filtered</span>
          {selectedGroup ? (
            <>
              <Button
                variant="outline"
                size="sm"
                type="button"
                disabled={acting}
                onClick={() => onResolve(selectedGroup)}
              >
                Resolve
              </Button>
              {selectedGroup.resolved_at ? (
                <span>
                  failed again since resolved {formatTaskRunRelativeTime(selectedGroup.resolved_at)}
                </span>
              ) : null}
            </>
          ) : null}
        </>
      ) : hasGroups ? (
        <span>Pick a group on the map to narrow the runs below.</span>
      ) : (
        <span>Unmatched runs</span>
      )}
      <div className="ml-auto flex items-center gap-2">
        <span>Status</span>
        <div className="flex border border-border text-xs">
          {(["failed", "error", "all"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={statusFilter === option}
              onClick={() => onStatusFilterChange(option)}
              className={`h-7 px-2.5 ${
                statusFilter === option ? "bg-accent" : "hover:bg-accent/50"
              }`}
            >
              {STATUS_LABEL[option]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function ResolvedGroups({
  resolutions,
  acting,
  onReopen,
}: {
  resolutions: FailureGroupResolution[];
  acting: boolean;
  onReopen: (resolutionId: string) => void;
}) {
  if (resolutions.length === 0) return null;
  return (
    <details className="mt-6 border border-border text-xs">
      <summary className="cursor-pointer px-3 py-2 text-muted-foreground">
        Resolved groups ({resolutions.length})
      </summary>
      <ul className="divide-y divide-border border-t border-border">
        {resolutions.map((resolution) => (
          <li key={resolution.id} className="flex items-center gap-3 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-foreground">{resolution.name}</p>
              <p className="truncate text-muted-foreground">
                {resolution.run_count} {resolution.run_count === 1 ? "run" : "runs"} · resolved{" "}
                {formatTaskRunRelativeTime(resolution.resolved_at)}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              type="button"
              disabled={acting}
              onClick={() => onReopen(resolution.id)}
            >
              Reopen
            </Button>
          </li>
        ))}
      </ul>
    </details>
  );
}
