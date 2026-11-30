// PROTOTYPE · the ambient layer: the Tasks list with ONE new column, Last
// Failed. Chip at top carries the aggregate; rows are clickable into the
// evidence view; tasks the user called "run less" say so in place.

import {
  MIN_GRADED,
  failingSinceLabel,
  formatDateTick,
  lastFailedLabel,
  type TaskHealth,
} from "./health-data";
import type { ExperienceActions } from "./experience";

function latestOutcome(task: TaskHealth): { text: string; tone: string } {
  const last = task.runs[task.runs.length - 1];
  if (!last) return { text: "not run", tone: "text-muted-foreground" };
  if (last.outcome === "passed") return { text: "passing", tone: "text-success" };
  if (last.outcome === "failed") return { text: "failing", tone: "text-destructive" };
  return { text: "error", tone: "text-warning" };
}

function lastFailedCell(task: TaskHealth): { text: string; tone: string } {
  if (task.failStreak >= 8 && task.graded >= MIN_GRADED) {
    return { text: failingSinceLabel(task), tone: "text-destructive" };
  }
  const never = task.failed === 0 && task.graded >= MIN_GRADED;
  return {
    text: task.graded < MIN_GRADED ? "too new" : lastFailedLabel(task),
    tone: never ? "text-warning" : "text-muted-foreground",
  };
}

export default function TasksView({
  tasks,
  actions,
  runLess,
  demo,
}: {
  tasks: TaskHealth[];
  actions: ExperienceActions;
  runLess: Set<string>;
  demo: boolean;
}) {
  const neverFailing = tasks.filter((t) => t.graded >= MIN_GRADED && t.failed === 0);
  const windowDays = neverFailing[0]?.windowDays ?? null;
  const savings = neverFailing
    .filter((t) => runLess.has(t.taskId) && t.costPerMonth !== null)
    .reduce((sum, t) => sum + (t.costPerMonth ?? 0), 0);

  return (
    <div className="mx-auto max-w-4xl px-6 py-6">
      <h1 className="text-[18px] font-semibold tracking-tight">Tasks</h1>

      <button
        type="button"
        onClick={() => actions.setView({ kind: "health" })}
        className="mt-3 flex w-full items-baseline gap-2 border border-border bg-card px-3 py-2 text-left font-mono text-xs tabular-nums hover:bg-accent"
      >
        <span className="text-warning">
          {neverFailing.length} of {tasks.length} tests never failed
        </span>
        {windowDays !== null && (
          <span className="text-muted-foreground">in the last {windowDays} days</span>
        )}
        {savings > 0 && (
          <span className="text-success">· saving ≈${savings.toFixed(2)}/mo</span>
        )}
        <span className="ml-auto text-muted-foreground">Review ›</span>
      </button>

      <table className="mt-4 w-full text-xs">
        <thead>
          <tr className="border-b border-border text-left text-[10px] text-muted-foreground">
            <th className="py-1.5 pr-4 font-medium">Test</th>
            <th className="py-1.5 pr-4 font-medium">Status</th>
            <th className="py-1.5 pr-4 font-medium">Last Run</th>
            <th className="py-1.5 pr-4 font-medium">Runs</th>
            <th className="py-1.5 font-medium">Last Failed</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => {
            const status = latestOutcome(task);
            const failedCell = lastFailedCell(task);
            const last = task.runs[task.runs.length - 1];
            const runsLess = runLess.has(task.taskId);
            return (
              <tr
                key={task.taskId}
                className="cursor-pointer border-b border-border/50 hover:bg-accent/40"
                onClick={() => actions.openTask(task.taskId)}
              >
                <td className="py-2 pr-4 font-mono">
                  {task.displayName}
                  {runsLess && (
                    <span className="ml-2 text-[10px] text-muted-foreground">
                      runs less{task.costPerMonth !== null ? " · backed off" : ""}
                    </span>
                  )}
                </td>
                <td className={`py-2 pr-4 ${status.tone}`}>{status.text}</td>
                <td className="py-2 pr-4 font-mono tabular-nums">
                  {last?.at ? formatDateTick(last.at) : "never"}
                </td>
                <td className="py-2 pr-4 font-mono tabular-nums">{task.runs.length}</td>
                <td className={`py-2 font-mono tabular-nums ${failedCell.tone}`}>
                  {failedCell.text}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-3 text-[11px] text-muted-foreground">
        {demo
          ? "Demo data. Placeholder rows standing in for the real Tasks table (folders, filters, and selection are not mocked); the Last Failed column and the chip above are the additions."
          : "Real data. The Last Failed column and the chip above are the additions this prototype proposes."}
        Click any row for the evidence behind its Last Failed value.
      </p>
    </div>
  );
}
