// Failure Groups surface: live settings, refresh, and the grouped runs.
// Treemap tiles, tiered labels, and the run rows follow the prototype that
// was judged in /failure-groups-prototype (see backend/prototypes/
// failure-grouping/NOTES.md for the design history); this is the same
// surface wired to the real endpoints.

"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Clock, X } from "lucide-react";
import {
  formatTaskRunDuration,
  formatTaskRunRelativeTime,
  taskRunStatusConfig,
} from "@/components/task-run-list.utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ListPagination } from "@/components/table";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  getFailureGroupingState,
  refreshFailureGrouping,
  updateFailureGroupingSettings,
  type FailureGroupingSettings,
  type FailureGroupingState,
  type FailureRunSummary,
} from "@/lib/failure-grouping-api";
import {
  groupHue,
  squarify,
  tileBorder,
  tileFill,
  tileLabelLayout,
  tileTier,
  TIER_COUNT_SIZE,
  TIER_NAME_SIZE,
} from "./treemap";

const TILE_GAP = 8;
const NAME_CLAMP = ["line-clamp-1", "line-clamp-2", "line-clamp-3", "line-clamp-4"];
const PAGE_SIZE = 20;

type Picked = { kind: "group"; groupIndex: number } | { kind: "unmatched" };
type Selection = Picked | null;

export default function FailureGroupsExperience({
  projectId,
  initialSettings,
  initialState,
}: {
  projectId: string;
  initialSettings: FailureGroupingSettings | null;
  initialState: FailureGroupingState | null;
}) {
  const [settings, setSettings] = useState(initialSettings);
  const [state, setState] = useState(initialState);
  const [selection, setSelection] = useState<Selection>(null);
  const [statusFilter, setStatusFilter] = useState<"failed" | "error" | "all">("failed");

  const active = settings?.enabled && settings.has_key;
  const result = state?.status === "ready" ? state.result : null;

  // Poll while a refresh runs. An interval, not a timeout chain: the dep is
  // `status`, which stays "running" between polls, so a one-shot timeout
  // would never reschedule.
  useEffect(() => {
    if (state?.status !== "running") return;
    const id = setInterval(() => {
      getFailureGroupingState(projectId)
        .then(setState)
        .catch(() => undefined);
    }, 2000);
    return () => clearInterval(id);
  }, [state?.status, projectId]);

  function toggle(next: Picked) {
    setSelection((current) =>
      current?.kind === next.kind
      && (next.kind !== "group" || current.kind !== "group" || current.groupIndex === next.groupIndex)
        ? null
        : next,
    );
  }

  async function refresh() {
    try {
      setState(await refreshFailureGrouping(projectId));
    } catch {
      // The poll loop picks up terminal states; a refused refresh keeps the
      // current view.
    }
  }

  if (!active) {
    return (
      <main className="mx-auto min-h-svh max-w-7xl px-6 py-6">
        <Header
          settings={settings}
          onSettingsChange={setSettings}
          projectId={projectId}
          onRefresh={refresh}
          refreshing={state?.status === "running"}
          showActions={false}
        />
        <OffStateCard
          settings={settings}
          projectId={projectId}
          onSaved={setSettings}
        />
      </main>
    );
  }

  return (
    <main className="mx-auto min-h-svh max-w-7xl px-6 py-6">
      <Header
        settings={settings}
        onSettingsChange={setSettings}
        projectId={projectId}
        onRefresh={refresh}
        refreshing={state?.status === "running"}
      />
      {state?.status === "error" && state.error ? (
        <p className="mt-4 border border-destructive/50 p-3 text-xs text-destructive">
          Last refresh failed: {state.error}
        </p>
      ) : null}
      <ActiveGroupsBody
        result={result}
        state={state}
        enabledAt={settings?.enabled_at ?? null}
        selection={selection}
        statusFilter={statusFilter}
        projectId={projectId}
        onToggle={toggle}
        onStatusFilterChange={setStatusFilter}
        onClear={() => setSelection(null)}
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
  onToggle,
  onStatusFilterChange,
  onClear,
}: {
  result: FailureGroupingState["result"];
  state: FailureGroupingState | null;
  enabledAt: string | null;
  selection: Selection;
  statusFilter: "failed" | "error" | "all";
  projectId: string;
  onToggle: (next: Picked) => void;
  onStatusFilterChange: (next: "failed" | "error" | "all") => void;
  onClear: () => void;
}) {
  if (result && result.groups.length > 0) {
    const failed =
      result.groups.reduce((sum, group) => sum + group.size, 0) + result.outliers.length;
    return (
      <>
        <p className="mt-4 text-xs text-muted-foreground">
          {failed} failed runs · {result.groups.length} modes · {result.outliers.length} unmatched
          {state?.refreshed_at ? ` · refreshed ${formatTaskRunRelativeTime(state.refreshed_at)}` : ""}
        </p>
        <GroupMap className="mt-2" result={result} selection={selection} onToggle={onToggle} />
        <SelectionBar
          result={result}
          selection={selection}
          statusFilter={statusFilter}
          onStatusFilterChange={onStatusFilterChange}
          onClear={onClear}
        />
        <RunsTable result={result} selection={selection} statusFilter={statusFilter} projectId={projectId} />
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

// ── Settings dialog with the on/off toggle ─────────────────────────────────

function SettingsDialog({
  settings,
  projectId,
  onSaved,
  asSetup = false,
  setupLabel = "Add API Key & Turn On",
}: {
  settings: FailureGroupingSettings | null;
  projectId: string;
  onSaved: (next: FailureGroupingSettings) => void;
  asSetup?: boolean;
  setupLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(asSetup ? true : (settings?.enabled ?? false));
  const [baseUrl, setBaseUrl] = useState(settings?.base_url ?? "https://openrouter.ai/api/v1");
  const [apiKey, setApiKey] = useState("");
  const [summaryModel, setSummaryModel] = useState(settings?.summary_model ?? "");
  const [embeddingModel, setEmbeddingModel] = useState(settings?.embedding_model ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(nextOpen: boolean) {
    if (nextOpen) {
      // Sync form fields from current server settings on open; from the off
      // card, pre-check Enabled so pasting a key + Save turns grouping on in
      // one step.
      setEnabled(asSetup ? true : (settings?.enabled ?? false));
      setBaseUrl(settings?.base_url ?? "https://openrouter.ai/api/v1");
      setApiKey("");
      setSummaryModel(settings?.summary_model ?? "");
      setEmbeddingModel(settings?.embedding_model ?? "");
      setError(null);
    }
    setOpen(nextOpen);
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const next = await updateFailureGroupingSettings(projectId, {
        enabled,
        base_url: baseUrl,
        ...(apiKey ? { api_key: apiKey } : {}),
        ...(summaryModel ? { summary_model: summaryModel } : {}),
        ...(embeddingModel ? { embedding_model: embeddingModel } : {}),
      });
      onSaved(next);
      setOpen(false);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : "Saving failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button variant={asSetup ? "default" : "outline"} type="button">
          {asSetup ? setupLabel : "Settings"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Model Connection</DialogTitle>
          <DialogDescription>
            Per project. Summarize, embed, and name calls bill to this key.
            Only new failed runs are grouped automatically; old runs need an
            explicit backfill.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <label className="flex items-center gap-2 text-xs">
            <Checkbox
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked === true)}
            />
            Enabled
          </label>
          <div className="grid gap-1">
            <Label htmlFor="fg-base-url" className="text-xs">Base URL</Label>
            <Input
              id="fg-base-url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-key" className="text-xs">
              API key{settings?.has_key ? " (configured; leave blank to keep)" : ""}
            </Label>
            <Input
              id="fg-key"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={settings?.has_key ? "••••••••" : "sk-or-…"}
              className="h-8 text-xs"
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-summary-model" className="text-xs">Summary and naming model</Label>
            <Input
              id="fg-summary-model"
              value={summaryModel}
              onChange={(event) => setSummaryModel(event.target.value)}
              placeholder={settings?.summary_model}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-embedding-model" className="text-xs">Embedding model</Label>
            <Input
              id="fg-embedding-model"
              value={embeddingModel}
              onChange={(event) => setEmbeddingModel(event.target.value)}
              placeholder={settings?.embedding_model}
              className="h-8 font-mono text-xs"
            />
          </div>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <Button variant="default" type="button" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save Connection"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── The map (treemap tiles from ./treemap, identical contract to the
//    judged prototype) ───────────────────────────────────────────────────────

type MapItem = {
  key: string;
  label: string;
  description: string;
  count: number;
  share: number;
  rank: number;
  selection: Picked;
  unassigned?: boolean;
};

function GroupMap({
  className,
  result,
  selection,
  onToggle,
}: {
  className: string;
  result: NonNullable<FailureGroupingState["result"]>;
  selection: Selection;
  onToggle: (next: Picked) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) setSize({ width: rect.width, height: rect.height });
    });
    observer.observe(element);
    // Occluded webviews starve ResizeObserver callbacks (they ride the
    // rendering loop, which a hidden pane throttles to zero). Seed the size
    // synchronously so the map renders even when the pane is not visible.
    const rect = element.getBoundingClientRect();
    setSize({ width: rect.width, height: rect.height });
    return () => observer.disconnect();
  }, []);

  const total = result.groups.reduce((sum, group) => sum + group.size, 0);
  const items: MapItem[] = [
    ...result.groups.map((group, index) => ({
      key: group.name,
      label: group.name,
      description: group.description,
      count: group.size,
      share: total > 0 ? group.size / total : 0,
      rank: index,
      selection: { kind: "group", groupIndex: index } satisfies Picked,
    })),
    {
      key: "__unmatched",
      label: "Unmatched",
      description: "Runs no current mode explains.",
      count: result.outliers.length,
      share: total > 0 ? result.outliers.length / total : 0,
      rank: -1,
      selection: { kind: "unmatched" } satisfies Picked,
      unassigned: true,
    },
  ].filter((item) => item.count > 0);

  // Unassigned never takes more than a ninth of the assigned area; the count
  // shown on its tile stays the real one.
  const assigned = total;
  const weights = items.map((item) =>
    item.unassigned ? Math.min(item.count, Math.max(1, assigned / 9)) : item.count,
  );

  const tiles = squarify(
    weights,
    TILE_GAP,
    TILE_GAP,
    Math.max(size.width - TILE_GAP * 2, 0),
    Math.max(size.height - TILE_GAP * 2, 0),
  );

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden ${className}`}
      style={{ height: "min(42vh, 480px)", minHeight: "256px" }}
    >
      {tiles.map((tileRect, index) => {
        const item = items[index];
        const tier = tileTier(tileRect.w, tileRect.h);
        const { nameLines, showCount, showShare, showDescription } = tileLabelLayout(
          item.label,
          tileRect.w,
          tileRect.h,
          tier,
        );
        const selected =
          selection?.kind === item.selection.kind
          && (item.selection.kind !== "group"
            || selection.kind !== "group"
            || selection.groupIndex === item.selection.groupIndex);
        const percent = `${Math.round(item.share * 100)}% of failures`;
        const big = tier === "large" || tier === "medium";
        return (
          <button
            key={item.key}
            type="button"
            aria-pressed={selected}
            aria-label={`${item.label}, ${item.count} runs`}
            title={`${item.label} · ${item.count} runs · ${percent}`}
            onClick={() => onToggle(item.selection)}
            style={{
              left: tileRect.x,
              top: tileRect.y,
              width: tileRect.w,
              height: tileRect.h,
              backgroundColor: item.unassigned
                ? selected
                  ? "color-mix(in oklab, var(--foreground) 25%, transparent)"
                  : "transparent"
                : tileFill(item.rank, selected ? "active" : big ? "big" : "small"),
              borderColor: item.unassigned
                ? undefined
                : selected || big
                  ? tileBorder(item.rank)
                  : undefined,
            }}
            className={`absolute overflow-hidden border text-left ${
              (tier === "small" || tier === "tiny") ? "p-2" : "p-3"
            } ${item.unassigned ? "border-dashed border-border" : ""} ${
              selected ? "border-foreground" : !item.unassigned ? "hover:brightness-125" : ""
            }`}
          >
            <span className="flex h-full flex-col items-start gap-0.5">
              <span className={`${NAME_CLAMP[nameLines - 1]} font-semibold ${TIER_NAME_SIZE[tier]}`}>
                {item.label}
              </span>
              {showCount && (
                <span className={`font-mono font-semibold leading-none tabular-nums ${TIER_COUNT_SIZE[tier]}`}>
                  {item.count}
                </span>
              )}
              {showShare && (
                <span className="text-xs text-muted-foreground">{percent}</span>
              )}
              {showDescription && (
                <span className="mt-auto line-clamp-2 text-xs text-muted-foreground">
                  {item.description}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ── Selection chip + status filter ─────────────────────────────────────────

function SelectionBar({
  result,
  selection,
  statusFilter,
  onStatusFilterChange,
  onClear,
}: {
  result: NonNullable<FailureGroupingState["result"]>;
  selection: Selection;
  statusFilter: "failed" | "error" | "all";
  onStatusFilterChange: (next: "failed" | "error" | "all") => void;
  onClear: () => void;
}) {
  const selectedName =
    selection?.kind === "group"
      ? result.groups[selection.groupIndex]?.name
      : selection?.kind === "unmatched"
        ? "Unmatched runs"
        : null;
  return (
    <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {selectedName ? (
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
        </>
      ) : (
        <span>Pick a group on the map to narrow the runs below.</span>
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
              {option === "all" ? "All" : option === "failed" ? "Failed" : "Errored"}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Runs table (TaskRunRow markup, Mode column ours) ───────────────────────

type Row = FailureRunSummary & { mode: string };

function taskFamily(taskId: string): string {
  const slash = taskId.lastIndexOf("/");
  return slash === -1 ? taskId : taskId.slice(slash + 1);
}

function rowsFor(
  result: NonNullable<FailureGroupingState["result"]>,
  selection: Selection,
  statusFilter: "failed" | "error" | "all",
): Row[] {
  const matchesStatus = (status: string | null) =>
    statusFilter === "all" ? true : status === statusFilter;
  if (selection?.kind === "group") {
    const group = result.groups[selection.groupIndex];
    if (!group) return [];
    return group.runs
      .filter((run) => matchesStatus(run.status))
      .map((run) => ({ ...run, mode: group.name }));
  }
  if (selection?.kind === "unmatched") {
    // Outlier entries carry only run ids until they gain statuses.
    return statusFilter === "all"
      ? result.outliers.map((runId) => blankRun(runId))
      : [];
  }
  return [
    ...result.groups.flatMap((group) =>
      group.runs.filter((run) => matchesStatus(run.status)).map((run) => ({ ...run, mode: group.name })),
    ),
    ...(statusFilter === "all" ? result.outliers.map((runId) => blankRun(runId)) : []),
  ];
}

function blankRun(runId: string): Row {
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
  };
}

function RunsTable({
  result,
  selection,
  statusFilter,
  projectId,
}: {
  result: NonNullable<FailureGroupingState["result"]>;
  selection: Selection;
  statusFilter: "failed" | "error" | "all";
  projectId: string;
}) {
  const rows = rowsFor(result, selection, statusFilter);
  const [page, setPage] = useState(0);
  const selectionKey =
    selection?.kind === "group" ? `group-${selection.groupIndex}` : selection?.kind ?? "all";
  const filterKey = `${selectionKey}:${statusFilter}`;
  const [lastFilterKey, setLastFilterKey] = useState(filterKey);
  if (lastFilterKey !== filterKey) {
    setLastFilterKey(filterKey);
    setPage(0);
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = rows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const COL = { mode: 190, checks: 110, duration: 140, started: 120 } as const;

  return (
    <div className="mt-2 border border-border">
      <Table style={{ tableLayout: "fixed" }}>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-6" style={{ width: COL.mode }}>Mode</TableHead>
            <TableHead>Run</TableHead>
            <TableHead className="text-right" style={{ width: COL.checks }}>Checks</TableHead>
            <TableHead className="text-right" style={{ width: COL.duration }}>Duration</TableHead>
            <TableHead className="pr-6 text-right" style={{ width: COL.started }}>Started</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pageRows.map((run) => (
            <RunRow key={run.run_id} run={run} projectId={projectId} />
          ))}
        </TableBody>
      </Table>
      <ListPagination
        totalCount={rows.length}
        page={safePage}
        pageSize={PAGE_SIZE}
        totalPages={totalPages}
        itemName="failed runs"
        onPageChange={setPage}
      />
    </div>
  );
}

function RunRow({ run, projectId }: { run: Row; projectId: string }) {
  const statusConfig = taskRunStatusConfig(
    (run.status ?? "failed") as Parameters<typeof taskRunStatusConfig>[0],
  );
  const total = run.total_check_count ?? 0;
  const failed = run.failed_check_count ?? 0;
  const passed = Math.max(total - failed, 0);
  const passRate = total > 0 ? Math.round((passed / total) * 100) : 0;
  const href = `/project/${projectId}/runs/task/${run.run_id}`;

  return (
    <TableRow className="border-border/60 transition-colors hover:bg-muted/30">
      <TableCell className="max-w-[190px] truncate pl-6">
        <span className="flex items-center gap-1.5 text-xs">
          <span
            className="h-2 w-2 shrink-0"
            style={{
              backgroundColor:
                run.mode === "__unmatched" ? "var(--muted-foreground)" : groupHue(0),
            }}
          />
          <span className="truncate">{run.mode === "__unmatched" ? "Unmatched" : run.mode}</span>
        </span>
      </TableCell>
      <TableCell className="max-w-[420px]">
        <div className="flex items-center gap-2.5">
          <span className={`h-2 w-2 shrink-0 rounded-full ${statusConfig.dot}`} aria-hidden />
          <span className="sr-only">{statusConfig.label}</span>
          {run.task_id ? (
            <Link
              href={href}
              prefetch={false}
              className="truncate text-[14px] font-medium text-foreground hover:text-primary"
              title={run.task_id}
            >
              {taskFamily(run.task_id)}
            </Link>
          ) : (
            <span className="font-mono text-[12px] text-muted-foreground">{run.run_id}</span>
          )}
          <span className={`shrink-0 text-[11px] font-medium uppercase tracking-wide ${statusConfig.text}`}>
            {statusConfig.label}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-[12px] text-muted-foreground">
          <span className="font-mono text-muted-foreground">{run.run_id.slice(0, 10)}</span>
          {run.summary ? <span className="truncate">{run.summary}</span> : null}
        </div>
      </TableCell>
      <TableCell className="text-right">
        {total > 0 ? (
          <>
            <span className="inline-flex items-center font-mono text-[13px] tabular-nums">
              <span className="text-success">{passed}</span>
              <span className="text-muted-foreground">/</span>
              <span className="text-destructive">{failed}</span>
              <span className="text-muted-foreground">/</span>
              <span className="text-muted-foreground">{total}</span>
            </span>
            <div className="mt-1 flex items-center justify-end gap-2">
              <div className="h-1 w-12 overflow-hidden rounded-full bg-border">
                <div
                  className={`h-full ${passRate >= 80 ? "bg-success" : passRate < 50 ? "bg-destructive" : "bg-foreground/30"}`}
                  style={{ width: `${passRate}%` }}
                />
              </div>
              <span className="w-8 text-right font-mono text-[12px] tabular-nums text-muted-foreground">
                {passRate}%
              </span>
            </div>
          </>
        ) : (
          <span className="font-mono text-[12px] text-muted-foreground">&mdash;</span>
        )}
      </TableCell>
      <TableCell className="text-right">
        <span className="inline-flex items-center gap-1.5 font-mono text-[13px] tabular-nums text-foreground">
          <Clock className="h-3 w-3 text-muted-foreground" />
          {formatTaskRunDuration(run.started_at, run.completed_at)}
        </span>
        {run.configured_model ? (
          <div className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground" title={run.configured_model}>
            {run.configured_model}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="pr-6 text-right">
        <span className="font-mono text-[12px] tabular-nums text-muted-foreground">
          {formatTaskRunRelativeTime(run.started_at)}
        </span>
      </TableCell>
    </TableRow>
  );
}
