"use client";

// PROTOTYPE · the decision layer: the Suite Health list. Same content as
// round 2's winning shape (one table, one metric, advisory), now wired into
// the shared state so every call is reflected on Tasks and the task detail.

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  MIN_GRADED,
  failingSinceLabel,
  formatDollars,
  lastFailedLabel,
  shortModel,
  type TaskHealth,
} from "./health-data";
import type { ExperienceActions } from "./experience";

export default function HealthView({
  projectId,
  tasks,
  actions,
  runLess,
  kept,
  demo,
}: {
  projectId: string;
  tasks: TaskHealth[];
  actions: ExperienceActions;
  runLess: Set<string>;
  kept: Set<string>;
  demo: boolean;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleExpand = (id: string) =>
    setExpanded((prev) =>
      prev.has(id) ? new Set([...prev].filter((x) => x !== id)) : new Set([...prev, id]),
    );

  const eligible = tasks.filter((t) => t.graded >= MIN_GRADED);
  const neverFailing = eligible
    .filter((t) => t.failed === 0 && !kept.has(t.taskId))
    .sort((a, b) => b.graded - a.graded);
  const alwaysFailing = eligible.filter((t) => t.failStreak >= 8);
  const tooNew = tasks.filter((t) => t.graded < MIN_GRADED);
  const windowDays = neverFailing[0]?.windowDays ?? alwaysFailing[0]?.windowDays ?? null;
  const savings = [...runLess]
    .map((id) => tasks.find((t) => t.taskId === id))
    .filter((t): t is TaskHealth => t !== undefined && t.costPerMonth !== null)
    .reduce((sum, t) => sum + (t.costPerMonth ?? 0), 0);

  return (
    <div className="mx-auto max-w-4xl px-6 py-6">
      <h1 className="text-[18px] font-semibold tracking-tight">Suite Health</h1>
      <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
        A test that has not failed lately runs on every batch and proves
        nothing. Does it justify its run cost? Nothing below changes the suite
        automatically.
      </p>
      <p className="mt-3 font-mono text-xs tabular-nums">
        {neverFailing.length + kept.size} of {tasks.length} tests never failed
        {windowDays !== null ? ` in the last ${windowDays} days` : ""} ·{" "}
        {alwaysFailing.length} always failing ·{" "}
        {eligible.filter((t) => t.failed > 0 && t.failStreak < 8).length} failed
        at least once
      </p>
      {runLess.size > 0 && (
        <p className="mt-1 font-mono text-xs tabular-nums text-success">
          Your calls: {runLess.size} running less (saves ≈${savings.toFixed(2)}/mo)
          {kept.size > 0 ? ` · ${kept.size} kept as guard` : ""}
        </p>
      )}

      <section className="mt-6">
        <h2 className="text-sm font-semibold">Never Failed</h2>
        <table className="mt-2 w-full text-xs">
          <thead>
            <tr className="border-b border-border text-left text-[10px] text-muted-foreground">
              <th className="py-1.5 pr-3 w-6 font-medium" aria-label="Expand" />
              <th className="py-1.5 pr-3 font-medium">Test</th>
              <th className="py-1.5 pr-3 font-medium">Last Failed</th>
              <th className="py-1.5 pr-3 font-medium">Runs</th>
              <th className="py-1.5 pr-3 font-medium">Cost / Mo</th>
              <th className="py-1.5 font-medium" aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {neverFailing.map((task) => {
              const isOpen = expanded.has(task.taskId);
              const runsLess = runLess.has(task.taskId);
              return (
                <ExpandableRow
                  key={task.taskId}
                  task={task}
                  isOpen={isOpen}
                  onToggleExpand={() => toggleExpand(task.taskId)}
                  runsLess={runsLess}
                  actions={actions}
                  demo={demo}
                  projectId={projectId}
                />
              );
            })}
          </tbody>
        </table>
        {kept.size > 0 && (
          <p className="mt-2 text-[11px] text-muted-foreground">
            Kept as a deliberate guard: {kept.size} (stub; a real Keep would
            snooze the listing for 30 days).{" "}
            <button
              type="button"
              className="underline hover:text-foreground"
              onClick={() => [...kept].forEach(actions.toggleKept)}
            >
              Undo all
            </button>
          </p>
        )}
      </section>

      {alwaysFailing.length > 0 && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold">Always Failing</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Not removal candidates. Inspect the test or accept it as known-hard.
          </p>
          <table className="mt-2 w-full text-xs">
            <tbody>
              {alwaysFailing.map((task) => (
                <tr
                  key={task.taskId}
                  className="cursor-pointer border-b border-border/50 hover:bg-accent/40"
                  onClick={() => actions.openTask(task.taskId)}
                >
                  <td className="py-2 pr-4 w-56 font-mono">{task.displayName}</td>
                  <td className="py-2 pr-4 font-mono tabular-nums text-destructive whitespace-nowrap">
                    failing {failingSinceLabel(task)}
                  </td>
                  <td className="py-2 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {task.facets
                      .map((f) => `${shortModel(f.model)} ${f.passed}/${f.graded}`)
                      .join(" · ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <p className="mt-8 text-[11px] text-muted-foreground">
        {tooNew.length > 0
          ? `${tooNew.length} test${tooNew.length === 1 ? "" : "s"} not listed yet (under ${MIN_GRADED} runs). `
          : ""}
        Buttons are in-memory stubs; nothing here writes to the server. Run
        less maps to the schedule back-off on the real task.
      </p>
    </div>
  );
}

function ExpandableRow({
  task,
  isOpen,
  onToggleExpand,
  runsLess,
  actions,
  demo,
  projectId,
}: {
  task: TaskHealth;
  isOpen: boolean;
  onToggleExpand: () => void;
  runsLess: boolean;
  actions: ExperienceActions;
  demo: boolean;
  projectId: string;
}) {
  return (
    <>
      <tr className={`border-b border-border/50 ${runsLess ? "opacity-60" : ""}`}>
        <td className="py-2 pr-3">
          <button
            type="button"
            aria-label={isOpen ? "Collapse details" : "Expand details"}
            aria-expanded={isOpen}
            onClick={onToggleExpand}
            className="flex size-5 items-center justify-center text-muted-foreground hover:text-foreground"
          >
            <ChevronRight
              className={`size-3 transition-transform ${isOpen ? "rotate-90" : ""}`}
              aria-hidden
            />
          </button>
        </td>
        <td className="py-2 pr-3">
          <button
            type="button"
            className="font-mono text-xs hover:underline"
            onClick={() => actions.openTask(task.taskId)}
          >
            {task.displayName}
          </button>
        </td>
        <td className="py-2 pr-3 font-mono tabular-nums text-warning">
          {lastFailedLabel(task)}
          {runsLess && (
            <span className="ml-2 text-[10px] text-muted-foreground">runs less (stub)</span>
          )}
        </td>
        <td className="py-2 pr-3 font-mono tabular-nums">{task.graded}</td>
        <td className="py-2 pr-3 font-mono tabular-nums">{formatDollars(task.costPerMonth)}</td>
        <td className="py-2 text-right whitespace-nowrap">
          <Button
            type="button"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={() => actions.toggleRunLess(task.taskId)}
          >
            {runsLess ? "Undo" : "Run less"}
          </Button>{" "}
          <Button
            type="button"
            variant="ghost"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={() => actions.toggleKept(task.taskId)}
          >
            Keep
          </Button>
        </td>
      </tr>
      {isOpen && (
        <tr className="border-b border-border/50">
          <td />
          <td colSpan={5} className="py-2 pb-3 text-[11px] text-muted-foreground">
            <span className="font-mono">
              {task.facets
                .map((f) => `${shortModel(f.model)} ${f.passed}/${f.graded}`)
                .join(" · ") || "no model facets"}
            </span>
            <span className="mt-1 block">
              Run less keeps the test in the suite and backs off its scheduled
              cadence. Manual runs, history, and stats stay untouched.
            </span>
            {demo ? null : (
              <a
                href={`/project/${projectId}/tasks`}
                className="mt-1 block underline hover:text-foreground"
              >
                Open the real task page
              </a>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
