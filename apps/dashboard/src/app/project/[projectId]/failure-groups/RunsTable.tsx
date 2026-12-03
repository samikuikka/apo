"use client";

import { useState } from "react";
import Link from "next/link";
import { Clock } from "lucide-react";
import {
  formatTaskRunDuration,
  formatTaskRunRelativeTime,
  taskRunStatusConfig,
} from "@/components/task-run-list.utils";
import { ListPagination } from "@/components/table";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { FailureGroupingResult } from "@/lib/failure-grouping-api";
import { groupHue } from "./treemap";
import {
  rowsFor,
  taskFamily,
  type FailureRunRow,
  type Selection,
  type StatusFilter,
} from "./types";

const PAGE_SIZE = 20;
const COL = { mode: 190, checks: 110, duration: 140, started: 120 } as const;

interface RunsTableProps {
  result: FailureGroupingResult;
  selection: Selection;
  statusFilter: StatusFilter;
  projectId: string;
}

export default function RunsTable({
  result,
  selection,
  statusFilter,
  projectId,
}: RunsTableProps) {
  const rows = rowsFor(result, selection, statusFilter);
  const [page, setPage] = useState(0);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = rows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  return (
    <div className="mt-2 border border-border">
      <div className="relative overflow-x-auto">
        <Table className="min-w-[680px]" style={{ tableLayout: "fixed" }}>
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
            {pageRows.length > 0 ? (
              pageRows.map((run) => (
                <RunRow key={run.run_id} run={run} projectId={projectId} />
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={5} className="py-6 text-center text-xs text-muted-foreground">
                  No matching runs for this filter.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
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

function RunRow({ run, projectId }: { run: FailureRunRow; projectId: string }) {
  const statusConfig = run.status
    ? taskRunStatusConfig(run.status as Parameters<typeof taskRunStatusConfig>[0])
    : { dot: "bg-muted-foreground", text: "text-muted-foreground", label: "Unknown" };
  const total = run.total_check_count ?? 0;
  const failed = run.failed_check_count ?? 0;
  const passed = Math.max(total - failed, 0);
  const passRate = total > 0 ? Math.round((passed / total) * 100) : 0;
  const href = `/project/${encodeURIComponent(projectId)}/runs/task/${encodeURIComponent(run.run_id)}`;
  const swatchColor =
    run.groupIndex === null ? "var(--muted-foreground)" : groupHue(run.groupIndex);

  return (
    <TableRow className="border-border/60 transition-colors hover:bg-muted/30">
      <TableCell className="max-w-[190px] truncate pl-6">
        <span className="flex items-center gap-1.5 text-xs">
          <span
            className="h-2 w-2 shrink-0"
            style={{ backgroundColor: swatchColor }}
          />
          <span className="truncate">{run.mode === "__unmatched" ? "Unmatched" : run.mode}</span>
        </span>
      </TableCell>
      <TableCell className="max-w-[420px]">
        <div className="flex items-center gap-2.5">
          <span className={`h-2 w-2 shrink-0 rounded-full ${statusConfig.dot}`} aria-hidden />
          <span className="sr-only">{statusConfig.label}</span>
          <Link
            href={href}
            prefetch={false}
            className={
              run.task_id
                ? "truncate text-[14px] font-medium text-foreground hover:text-primary"
                : "truncate font-mono text-xs text-foreground hover:text-primary"
            }
            title={run.task_id || run.run_id}
          >
            {run.task_id ? taskFamily(run.task_id) : run.run_id}
          </Link>
          <span className={`shrink-0 text-[11px] font-medium uppercase tracking-wide ${statusConfig.text}`}>
            {statusConfig.label}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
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
              <span className="w-8 text-right font-mono text-xs tabular-nums text-muted-foreground">
                {passRate}%
              </span>
            </div>
          </>
        ) : (
          <span className="font-mono text-xs text-muted-foreground">-</span>
        )}
      </TableCell>
      <TableCell className="text-right">
        <span className="inline-flex items-center gap-1.5 font-mono text-[13px] tabular-nums text-foreground">
          <Clock className="h-3 w-3 text-muted-foreground" />
          {formatTaskRunDuration(run.started_at, run.completed_at)}
        </span>
        {run.configured_model ? (
          <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={run.configured_model}>
            {run.configured_model}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="pr-6 text-right">
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {formatTaskRunRelativeTime(run.started_at)}
        </span>
      </TableCell>
    </TableRow>
  );
}
