"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  archivedTaskToSummary,
  listArchivedAgentTasks,
  type AgentTaskSummary,
  type ArchivedAgentTask,
} from "@/lib/agent-task-api";

import { usePersistentStringSet } from "@/hooks/use-persistent-string-set";
import { useProjectId, useIsDemo } from "@/lib/project-router";
import { usePublishRunCohort } from "@/lib/run-cohort-context";
import { setSearchParamShallow } from "@/lib/shallow-search-params";
import type { ProjectTaskSource } from "@/lib/projects-api";

import { DemoReadOnlyBanner } from "./components/DemoReadOnlyBanner";
import { EvidenceViewsBar } from "./components/EvidenceViewsBar";
import { FolderList } from "./components/FolderList";
import { OnboardingPanel } from "./components/OnboardingPanel";
import type { OnboardingSignals } from "./components/onboarding-steps";
import { SelectionActionBar } from "./components/SelectionActionBar";
import { RunLabelsDialog } from "./components/RunLabelsDialog";
import { TasksToolbar } from "./components/TasksToolbar";
import { useEvidenceViews } from "./components/use-evidence-views";
import { fetchTaskHostFacets } from "@/lib/agent-task-view-api";
import {
  loadRememberedTaskFilters,
  saveRememberedTaskFilters,
} from "./components/remembered-task-filters";
import { useTaskSelection } from "./components/use-task-selection";
import { useTaskRunActions } from "./components/use-task-run-actions";
import { executorRunWarning, useConnectedExecutorState } from "./components/executor-run-warning";
import {
  groupByFolder,
  MAIN_VIEW_ID,
  STATUS_FILTER_KEYS,
  taskFilterStatus,
} from "./components/task-list-shared";

interface AgentTasksClientProps {
  tasks: AgentTaskSummary[];
  error: string | null;
  taskSource: ProjectTaskSource | null;
  isDemo: boolean;
  /** Write affordances render only when the permission summary allows. */
  canRunTasks?: boolean;
  /** Server-derived onboarding signals; null once a run is recorded. */
  onboardingSignals?: OnboardingSignals | null;
  /** `?view=` from the URL: re-select that saved tab on arrival. */
  initialViewId?: string | null;
}

export function AgentTasksClient({
  tasks,
  error,
  taskSource,
  isDemo,
  canRunTasks = true,
  onboardingSignals = null,
  initialViewId = null,
}: AgentTasksClientProps) {
  const projectId = useProjectId();
  const clientIsDemo = useIsDemo();
  const isDemoProject = isDemo || clientIsDemo;
  const searchParams = useSearchParams();
  // Folders default to open, so the durable state is the COLLAPSED set,
  // per project: folders the user closed stay closed across visits, and
  // folders added later arrive open.
  const {
    values: collapsed,
    toggle: toggleExpand,
    replace: setCollapsed,
  } = usePersistentStringSet(`apo:collapsed-task-folders:${projectId}`);
  // Search and status persist in the URL (shallow — no server refetch) so a
  // filtered view is shareable and survives reload, like Runs/Task-detail.
  // The local mirror drives re-renders; the shallow write keeps the address
  // bar in sync without depending on Next's history integration.
  const [query, setQueryState] = useState(() => searchParams.get("q") ?? "");
  const [statusParam, setStatusParamState] = useState(
    () => searchParams.get("status") ?? "",
  );
  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    setSearchParamShallow("q", value || null);
  }, []);
  const statusFilter = useMemo(
    () => new Set(statusParam.split(",").filter(Boolean)),
    [statusParam],
  );
  // Empty or all-selected means "no status filter": drop the param entirely
  // so the URL stays clean and reloads show everything.
  const handleStatusChange = useCallback(
    (next: Set<string>) => {
      const isAll = next.size === 0 || next.size === STATUS_FILTER_KEYS.length;
      const joined = isAll ? "" : Array.from(next).join(",");
      setStatusParamState(joined);
      setSearchParamShallow("status", joined || null);
    },
    [],
  );

  // Archived mode: "Not in the suite" in the status menu. The
  // archived list loads once per visit (cheap — one small table) so the
  // filter can show its count and a fruitless search can point at removed
  // tasks instead of a bare "no results".
  const [archivedActive, setArchivedActiveState] = useState(
    () => searchParams.get("archived") === "1",
  );
  const setArchivedActive = useCallback((next: boolean) => {
    setArchivedActiveState(next);
    setSearchParamShallow("archived", next ? "1" : null);
  }, []);
  const [archived, setArchived] = useState<ArchivedAgentTask[]>([]);
  useEffect(() => {
    if (isDemoProject) {
      setArchived([]);
      return;
    }
    const controller = new AbortController();
    listArchivedAgentTasks(projectId, controller.signal)
      .then(setArchived)
      .catch(() => {});
    return () => controller.abort();
  }, [projectId, isDemoProject]);

  const {
    views,
    activeView,
    activeViewId,
    setActiveViewId,
    facets,
    addingTab,
    viewStatsLoading,
    effectiveTasks,
    updateActiveView,
    setMainCohort,
    duplicateActive,
    closeView,
    setModelArchivedState,
  } = useEvidenceViews({ projectId, isDemoProject, tasks, initialViewId });

  // Keep the active tab in the URL (?view=<id>) so a reload — or arriving
  // back from a task's detail page — re-opens the same view. Main is the
  // default, so it drops the param instead of writing view=main, mirroring
  // how an "all" status filter stays out of the URL. Covers every path that
  // moves the tab: select, duplicate, close-active, and the fallback when a
  // bookmarked ?view= no longer exists.
  useEffect(() => {
    setSearchParamShallow(
      "view",
      activeViewId === MAIN_VIEW_ID ? null : activeViewId,
    );
  }, [activeViewId]);

  // Search, status, the active tab and Main's cohort are remembered per
  // project, so opening Tasks from the nav shows what was last set. A param
  // in the URL wins over its remembered value, so a shared link shows what
  // it names. A project with nothing remembered starts empty, also on a
  // switch from another project, whose filters must not leak into this
  // project's storage. Storage is browser-only: restore on mount, before
  // paint.
  const [rememberedFor, setRememberedFor] = useState<string | null>(null);
  useLayoutEffect(() => {
    const remembered = loadRememberedTaskFilters(projectId);
    const url = new URLSearchParams(window.location.search);
    if (!url.has("q")) setQuery(remembered?.q ?? "");
    if (!url.has("status")) {
      setStatusParamState(remembered?.status ?? "");
      if (remembered?.status) setSearchParamShallow("status", remembered.status);
    }
    if (!url.has("view") && initialViewId == null) {
      setActiveViewId(remembered?.view ?? MAIN_VIEW_ID);
    }
    // Archived mode is URL-only and deliberately not remembered. Reset it
    // from the same hook the initial state reads, so a project switch
    // starts clean while an ?archived=1 arrival stays.
    setArchivedActiveState(searchParams.get("archived") === "1");
    setMainCohort(
      remembered?.main ?? { model: null, effort: null, since: null, provider: null },
    );
    setRememberedFor(projectId);
  }, [projectId, initialViewId, setQuery, setActiveViewId, setMainCohort]);
  const mainView = views.find((v) => v.id === MAIN_VIEW_ID);
  const mainModel = mainView?.model ?? null;
  const mainEffort = mainView?.effort ?? null;
  const mainSince = mainView?.since ?? null;
  const mainProvider = mainView?.provider ?? null;
  useEffect(() => {
    // Gated on the restore, so the empty first render never overwrites
    // what is stored.
    if (rememberedFor !== projectId) return;
    saveRememberedTaskFilters(projectId, {
      q: query,
      status: statusParam,
      view: activeViewId === MAIN_VIEW_ID ? null : activeViewId,
      main: { model: mainModel, effort: mainEffort, since: mainSince, provider: mainProvider },
    });
  }, [
    rememberedFor,
    projectId,
    query,
    statusParam,
    activeViewId,
    mainModel,
    mainEffort,
    mainSince,
    mainProvider,
  ]);

  // The active tab is a model/effort/date cohort. Publish it so the Runs nav
  // link opens the same cohort instead of the unfiltered run list; Main
  // publishes an empty cohort, which leaves the link plain. The saved-view
  // identity rides along so task cards can carry ?view= into the detail page.
  usePublishRunCohort(
    {
      model: activeView.model,
      effort: activeView.effort,
      since: activeView.since,
      provider: activeView.provider,
    },
    activeViewId !== MAIN_VIEW_ID ? activeViewId : null,
  );

  // Serving-host palette for the Tasks page's Hosts view filter (issue #307).
  // The host is a refinement of the model ("same model, which host"), so —
  // like the effort tiers — the palette loads for the selected model's runs
  // and the control appears only once a model is pinned.
  const [hostFacets, setHostFacets] = useState<{ label: string; count: number }[]>([]);
  useEffect(() => {
    if (isDemoProject || !activeView.model) {
      setHostFacets([]);
      return;
    }
    const controller = new AbortController();
    fetchTaskHostFacets(projectId, controller.signal, activeView.model)
      .then((f) => setHostFacets(f))
      .catch(() => {});
    return () => controller.abort();
  }, [projectId, isDemoProject, activeView.model]);

  const statusFilteredTasks = useMemo<AgentTaskSummary[]>(() => {
    // No param = all statuses; an explicitly-complete selection is also "all"
    // (and covers taskFilterStatus's transient "running", which is not a
    // filterable vocabulary value).
    if (statusFilter.size === 0 || statusFilter.size === STATUS_FILTER_KEYS.length) {
      return effectiveTasks;
    }
    return effectiveTasks.filter((t) => statusFilter.has(taskFilterStatus(t)));
  }, [effectiveTasks, statusFilter]);

  // Per-status counts for the status menu rows.
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const task of effectiveTasks) {
      const key = taskFilterStatus(task);
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }, [effectiveTasks]);

  const folders = useMemo(() => groupByFolder(statusFilteredTasks), [statusFilteredTasks]);

  // The archived view is the same list, different membership: same folder
  // grouping, same cards — only the rows change.
  const archivedSummaries = useMemo(
    () => archived.map(archivedTaskToSummary),
    [archived],
  );
  const archivedFolders = useMemo(() => {
    const grouped = groupByFolder(archivedSummaries);
    if (!query) return grouped;
    const q = query.toLowerCase();
    return grouped.filter(
      (f) =>
        f.id.toLowerCase().includes(q) ||
        f.tasks.some(
          (t) =>
            t.display_name.toLowerCase().includes(q) ||
            t.task_path.toLowerCase().includes(q),
        ),
    );
  }, [query, archivedSummaries]);
  const archivedQueryMatches = useMemo(() => {
    if (!query) return [];
    const q = query.toLowerCase();
    return archived.filter(
      (t) =>
        t.task_id.toLowerCase().includes(q) ||
        t.display_name.toLowerCase().includes(q),
    );
  }, [query, archived]);

  const filtered = useMemo(() => {
    if (!query) return folders;
    const q = query.toLowerCase();
    return folders.reduce<typeof folders>((acc, f) => {
      const fm = f.id.toLowerCase().includes(q);
      // The description matches too: a task is findable by what it is for,
      // not only by its name and path (mirrors the backend's grep).
      const fTasks = fm ? f.tasks : f.tasks.filter((t) => t.display_name.toLowerCase().includes(q) || t.task_path.toLowerCase().includes(q) || (t.description?.toLowerCase().includes(q) ?? false));
      if (fTasks.length > 0) acc.push({ ...f, tasks: fTasks });
      return acc;
    }, []);
  }, [query, folders]);

  const {
    selected,
    setSelected,
    toggleTask,
    toggleFolder,
    toggleSelectAll,
    selectAllState,
    visibleTaskIds,
  } = useTaskSelection({ folders: filtered });
  // Selection runs tasks — meaningless for archived rows, so the archived
  // view renders the same list with inert checkboxes.
  const noOp = useCallback(() => {}, []);
  const listFolders = archivedActive ? archivedFolders : filtered;
  const listSelected = archivedActive ? new Set<string>() : selected;

  const {
    syncing,
    handleSync,
    runState,
    handleRun,
    comparing,
    handleCompare,
  } = useTaskRunActions({
    projectId,
    isDemoProject,
    taskSource,
    tasks,
    selected,
    activeView,
  });

  const executorState = useConnectedExecutorState(
    projectId,
    canRunTasks && !isDemoProject && selected.size > 0,
  );

  // Run goes through the labels dialog: it shows the selection size and the
  // optional labels that make the runs filterable later.
  const [runDialogOpen, setRunDialogOpen] = useState(false);
  const openRunDialog = useCallback(() => {
    if (selected.size > 0 && !isDemoProject) setRunDialogOpen(true);
  }, [selected.size, isDemoProject]);

  const visibleFolderIds = listFolders.map((folder) => folder.id);
  const expanded = new Set(visibleFolderIds.filter((id) => !collapsed.has(id)));
  const allExpanded =
    visibleFolderIds.length > 0 &&
    visibleFolderIds.every((id) => expanded.has(id));
  // Only the visible folders change, so a filtered view's Expand/Collapse
  // all leaves the remembered state of hidden folders alone.
  const toggleExpandAll = () => {
    const next = new Set(collapsed);
    for (const id of visibleFolderIds) {
      if (allExpanded) next.add(id);
      else next.delete(id);
    }
    setCollapsed(next);
  };

  // The onboarding panel owns the page only while there is nothing to
  // show beneath it; once tasks exist it rides above the real list until
  // the first run is recorded.
  const showOnboarding = onboardingSignals !== null;

  return (
    <div className="flex flex-col">
      {isDemoProject && <DemoReadOnlyBanner />}
      {showOnboarding && (
        <OnboardingPanel signals={onboardingSignals} />
      )}
      {(!showOnboarding || tasks.length > 0) && (
        <>
          <TasksToolbar
            taskSource={taskSource}
            isDemoProject={isDemoProject}
            canRunTasks={canRunTasks}
            syncing={syncing}
            selectedCount={selected.size}
            runRunning={runState.running}
            onSync={handleSync}
            onRun={openRunDialog}
          />
          {tasks.length > 0 && (
            <EvidenceViewsBar
              hostFacets={hostFacets}
              views={views}
              activeViewId={activeViewId}
              facets={facets}
              loading={viewStatsLoading}
              isDerived={
                activeView.model !== null ||
                activeView.effort !== null ||
                activeView.provider !== null
              }
              viewsActive={!isDemoProject}
              addingTab={addingTab}
              statusCounts={statusCounts}
              query={query}
              onQueryChange={setQuery}
              selectedCount={selected.size}
              onClearSelection={() => setSelected(new Set())}
              onToggleExpandAll={toggleExpandAll}
              allExpanded={allExpanded}
              status={archivedActive ? new Set<string>() : statusFilter}
              onStatusChange={handleStatusChange}
              archivedStatus={
                isDemoProject
                  ? undefined
                  : {
                      count: archived.length,
                      active: archivedActive,
                      onToggle: () => setArchivedActive(!archivedActive),
                    }
              }
              onSelect={setActiveViewId}
              onChange={updateActiveView}
              onSetArchived={setModelArchivedState}
              onDuplicate={duplicateActive}
              onClose={closeView}
            />
          )}

      {/* Error alerts */}
      {(error || runState.error) && (
        <div className="mx-6 mt-4 border border-destructive/30 bg-destructive/10 px-4 py-3 text-[13px] text-destructive">
          {error || runState.error}
        </div>
      )}

      {/* Empty state — not while the archived view is showing its own
          rows; its banner already explains the different membership. */}
      {!error && !archivedActive && tasks.length === 0 && (
        <div className="m-6 border border-dashed border-border bg-muted/10 p-10 text-center text-[13px] text-muted-foreground">
          No agent tasks discovered. Configure the task source above, or run{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-[12px]">
            apo task list
          </code>{" "}
          in the project to verify discovery.
          {archived.length > 0 && (
            <div className="mt-2">
              {removedTasksHint(archived)}{" "}
              <button
                type="button"
                onClick={() => setArchivedActive(true)}
                className="text-foreground/80 underline underline-offset-4 hover:text-foreground"
              >
                Show the archived view
              </button>
            </div>
          )}
        </div>
      )}

      {/* Archived banner: same page, different membership — with a way back. */}
      {archivedActive && (
        <div className="mx-6 mt-4 flex flex-wrap items-center gap-3 border border-border bg-muted/10 px-4 py-2.5 text-[12px] text-muted-foreground">
          <span className="font-mono text-[11px] uppercase tracking-wide text-muted-foreground/60">
            Archived
          </span>
          <span>
            {archivedSummaries.length} task{archivedSummaries.length === 1 ? "" : "s"} not in
            the active suite — removed from the catalog, runs retained. Restore by
            re-adding the task folder and publishing.
          </span>
          <button
            type="button"
            onClick={() => setArchivedActive(false)}
            className="ml-auto py-1 text-foreground/70 underline underline-offset-4 hover:text-foreground"
          >
            &larr; back to the active suite
          </button>
        </div>
      )}

      {/* A search that matches nothing active but a removed task answers
          "where did it go?" instead of a bare empty state. */}
      {!archivedActive && query && filtered.length === 0 && archivedQueryMatches.length > 0 && (
        <div className="mx-6 mt-4 border border-dashed border-border bg-muted/10 p-4 text-center text-[13px] text-muted-foreground">
          No active tasks match &ldquo;{query}&rdquo; —{" "}
          {archivedQueryMatches.length} archived match
          {archivedQueryMatches.length === 1 ? "" : "es"}:{" "}
          <span className="font-medium text-foreground/80">
            {archivedQueryMatches.slice(0, 3).map((t) => t.display_name).join(", ")}
            {archivedQueryMatches.length > 3 ? `, +${archivedQueryMatches.length - 3}` : ""}
          </span>
          <div className="mt-2">
            <button
              type="button"
              onClick={() => setArchivedActive(true)}
              className="border border-border px-2.5 py-1 text-[12px] text-foreground/80 hover:border-foreground/40 hover:text-foreground"
            >
              Show the archived view
            </button>
          </div>
        </div>
      )}

      {/* Folder list */}
      <FolderList
        folders={listFolders}
        expanded={expanded}
        selected={listSelected}
        isDemoProject={isDemoProject}
        query={query}
        selectAllState={archivedActive ? "none" : selectAllState}
        visibleTaskCount={archivedActive ? archivedFolders.reduce((n, f) => n + f.tasks.length, 0) : visibleTaskIds.length}
        onToggleSelectAll={archivedActive ? noOp : toggleSelectAll}
        onToggleFolder={archivedActive ? noOp : toggleFolder}
        onToggleTask={archivedActive ? noOp : toggleTask}
        onToggleExpand={toggleExpand}
      />

      {/* Sticky bottom action bar */}
      {selected.size > 0 && (
        <SelectionActionBar
          selectedCount={selected.size}
          runRunning={runState.running}
          comparing={comparing}
          isDemoProject={isDemoProject}
          canRunTasks={canRunTasks}
          runWarning={executorRunWarning(executorState)}
          compareOptions={[
            ...facets.flatMap((f) =>
              f.model !== activeView.model ? [{ model: f.model, label: f.model }] : [],
            ),
            ...(activeView.model !== null ? [{ model: null as string | null, label: "All models" }] : []),
          ]}
          onClear={() => setSelected(new Set())}
          onRun={openRunDialog}
          onCompare={handleCompare}
        />
      )}
        </>
      )}

      <RunLabelsDialog
        open={runDialogOpen}
        onOpenChange={setRunDialogOpen}
        projectId={projectId}
        selectedCount={selected.size}
        running={runState.running}
        onStart={(labels) => {
          setRunDialogOpen(false);
          void handleRun(labels);
        }}
      />
    </div>
  );
}

/** The empty state's pointer at the archived view. Names the retained runs
 *  only when there are any — a tombstone can exist before the first run. */
function removedTasksHint(archived: ArchivedAgentTask[]): string {
  const runs = archived.reduce((total, task) => total + task.run_count, 0);
  const count = `${archived.length} removed task${archived.length === 1 ? "" : "s"}`;
  if (runs === 0) return `${count} not in the active suite.`;
  return `${count} still ${archived.length === 1 ? "holds" : "hold"} ${runs} retained run${runs === 1 ? "" : "s"}.`;
}
