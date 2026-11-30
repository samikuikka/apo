// PROTOTYPE · the evidence layer: one task, its verdict, and the proof.
// Every claim on the lists is one click from here: the Last Failed value,
// the run count it rests on, the per-model agreement, and the run strip.

import { Button } from "@/components/ui/button";
import {
  MIN_GRADED,
  failingSinceLabel,
  formatDollars,
  formatDateTick,
  lastFailedLabel,
  shortModel,
  type HealthOutcome,
  type TaskHealth,
} from "./health-data";
import type { ExperienceActions } from "./experience";

const OUTCOME_STYLE: Record<HealthOutcome, string> = {
  passed: "bg-success",
  failed: "bg-destructive",
  error: "bg-warning",
};

export default function TaskDetailView({
  projectId,
  task,
  actions,
  runLess,
  demo,
}: {
  projectId: string;
  task: TaskHealth | undefined;
  actions: ExperienceActions;
  runLess: boolean;
  demo: boolean;
}) {
  if (!task) {
    return (
      <div className="mx-auto max-w-3xl px-6 py-6 text-xs text-muted-foreground">
        Task not found.{" "}
        <button type="button" className="underline" onClick={() => actions.setView({ kind: "tasks" })}>
          Back to Tasks
        </button>
      </div>
    );
  }

  const neverFailing = task.failed === 0 && task.graded >= MIN_GRADED;
  const strip = task.runs.slice(-40);

  return (
    <div className="mx-auto max-w-3xl px-6 py-6">
      <button
        type="button"
        onClick={() => actions.setView({ kind: "tasks" })}
        className="text-xs text-muted-foreground hover:text-foreground"
      >
        ‹ Tasks
      </button>
      <h1 className="mt-2 font-mono text-sm font-semibold tracking-tight">
        {task.displayName}
      </h1>
      <p className="mt-0.5 text-[11px] text-muted-foreground">{task.taskPath}</p>

      {/* The verdict line: the one metric, with its evidence attached. */}
      <div className="mt-4 border border-border bg-card p-4">
        <p className="font-mono text-sm tabular-nums">
          {task.failStreak >= 8 ? (
            <>
              <span className="text-destructive">failing {failingSinceLabel(task)}</span>
              <span className="text-muted-foreground"> · last {task.failStreak} runs</span>
            </>
          ) : (
            <>
              <span className={neverFailing ? "text-warning" : "text-foreground"}>
                last failed {lastFailedLabel(task)}
              </span>
              <span className="text-muted-foreground">
                {" · "}
                {task.passed}/{task.graded} passed over{" "}
                {task.windowDays !== null ? `${task.windowDays} days` : "the window"}
              </span>
            </>
          )}
        </p>
        <p className="mt-2 text-xs text-muted-foreground">
          {task.facets.length > 0
            ? task.facets
                .map((f) => `${shortModel(f.model)} ${f.passed}/${f.graded}`)
                .join(" · ")
            : "no model has enough graded runs here"}
          {task.distinctModels < 2 && task.graded >= MIN_GRADED
            ? " · only one model has run this test; its Last Failed verdict is an unknown until a second model tries"
            : ""}
        </p>
        {neverFailing && (
          <div className="mt-3 flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={() => actions.toggleRunLess(task.taskId)}
            >
              {runLess ? "Undo run less" : "Run less"}
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {task.costPerMonth !== null
                ? `backs off the schedule · ≈${formatDollars(task.costPerMonth)}/mo at this cadence`
                : "backs off the schedule"}
            </span>
          </div>
        )}
      </div>

      {/* The proof: every recent run, one square each. */}
      <section className="mt-6">
        <h2 className="text-sm font-semibold">Last {strip.length} Runs</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Oldest left, newest right. Hover a run for date, outcome, and model.
        </p>
        <div className="mt-2 flex flex-wrap gap-0.5" role="img" aria-label="Run outcome strip">
          {strip.map((run) => (
            <span
              key={run.taskRunId}
              title={`${run.at ? formatDateTick(run.at) : "?"} · ${run.outcome}${run.model ? ` · ${shortModel(run.model)}` : ""}`}
              className={`size-3 border border-border/40 ${OUTCOME_STYLE[run.outcome]}`}
            />
          ))}
        </div>
        <div className="mt-1 flex justify-between font-mono text-[10px] text-muted-foreground">
          <span>{strip[0]?.at ? formatDateTick(strip[0].at) : ""}</span>
          <span>{strip[strip.length - 1]?.at ? formatDateTick(strip[strip.length - 1].at) : ""}</span>
        </div>
      </section>

      {demo ? (
        <p className="mt-6 text-[11px] text-muted-foreground">
          Demo task: links into the real task page (runs, checks, traces,
          rejudge) are disabled here. In the real surface this page is the
          existing task detail with the verdict line and strip added.
        </p>
      ) : (
        <a
          href={`/project/${projectId}/tasks`}
          className="mt-6 inline-block text-xs underline hover:text-foreground"
        >
          Open the real task page (runs, checks, traces, rejudge)
        </a>
      )}
    </div>
  );
}
