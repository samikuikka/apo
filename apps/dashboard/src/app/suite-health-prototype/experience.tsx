"use client";

// PROTOTYPE · round 3: the whole linked experience in one clickable flow
// (see NOTES.md). Three simulated surfaces over one shared in-memory state:
// the Tasks list (ambient column), the Suite Health list (decisions), and
// Trends (aliveness over time), plus a per-task evidence view. Acting in one
// place (Run less) is visible in the others; nothing persists, nothing hits
// the server.

import { useState } from "react";
import type { TaskHealth } from "./health-data";
import TasksView from "./tasks-view";
import HealthView from "./health-view";
import TaskDetailView from "./task-detail";
import TrendsView from "./trends-view";

type View =
  | { kind: "tasks" }
  | { kind: "health" }
  | { kind: "trends" }
  | { kind: "task"; taskId: string };

export interface ExperienceActions {
  toggleRunLess: (taskId: string) => void;
  toggleKept: (taskId: string) => void;
  openTask: (taskId: string) => void;
  setView: (view: View) => void;
}

export default function SuiteHealthExperience({
  projectId,
  tasks,
  demo,
}: {
  projectId: string;
  tasks: TaskHealth[];
  demo: boolean;
}) {
  const [view, setView] = useState<View>({ kind: "tasks" });
  // Shared decision state: what the user called on each task. This is the
  // "everything is linked" part of the prototype.
  const [runLess, setRunLess] = useState<Set<string>>(new Set());
  const [kept, setKept] = useState<Set<string>>(new Set());

  const toggle = (set: Set<string>, id: string) =>
    new Set(set.has(id) ? [...set].filter((x) => x !== id) : [...set, id]);
  const actions: ExperienceActions = {
    toggleRunLess: (id) => setRunLess(toggle(runLess, id)),
    toggleKept: (id) => setKept(toggle(kept, id)),
    openTask: (id) => setView({ kind: "task", taskId: id }),
    setView,
  };

  const navItem = (label: string, target: View, active: boolean) => (
    <button
      type="button"
      onClick={() => setView(target)}
      className={`block w-full px-3 py-1.5 text-left text-xs ${
        active ? "bg-accent font-semibold text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex min-h-svh">
      {/* Simulated app shell: sidebar + breadcrumb, evoking the real chrome
          so the placement reads in context. */}
      <nav className="w-44 shrink-0 border-r border-border bg-card/50 py-4" aria-label="Prototype views">
        <p className="px-3 pb-2 text-[10px] font-medium text-muted-foreground">Agent Testing</p>
        {navItem("Tasks", { kind: "tasks" }, view.kind === "tasks" || view.kind === "task")}
        {navItem("Suite Health", { kind: "health" }, view.kind === "health")}
        <p className="px-3 pt-4 pb-2 text-[10px] font-medium text-muted-foreground">Observability</p>
        {navItem("Trends", { kind: "trends" }, view.kind === "trends")}
        <p className="mt-6 px-3 text-[10px] leading-4 text-muted-foreground">
          Prototype shell. Runs, Schedules, and Traces exist in the real app
          and are out of scope here.
        </p>
      </nav>

      <main className="h-svh flex-1 overflow-y-auto">
        <header className="flex h-9 items-center gap-2 border-b border-border px-4 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">Agent demo</span>
          <span aria-hidden>›</span>
          <span>
            {view.kind === "task"
              ? `Tasks / ${tasks.find((t) => t.taskId === view.taskId)?.displayName ?? "task"}`
              : view.kind === "health"
                ? "Suite Health"
                : view.kind === "trends"
                  ? "Trends"
                  : "Tasks"}
          </span>
          <span className="ml-auto font-mono text-[10px]">
            {runLess.size > 0 ? `${runLess.size} running less` : "no calls made yet"}
          </span>
        </header>

        {view.kind === "tasks" ? (
          <TasksView tasks={tasks} actions={actions} runLess={runLess} demo={demo} />
        ) : view.kind === "health" ? (
          <HealthView
            projectId={projectId}
            tasks={tasks}
            actions={actions}
            runLess={runLess}
            kept={kept}
            demo={demo}
          />
        ) : view.kind === "trends" ? (
          <TrendsView tasks={tasks} actions={actions} />
        ) : (
          <TaskDetailView
            projectId={projectId}
            task={tasks.find((t) => t.taskId === view.taskId) ?? tasks[0]}
            actions={actions}
            runLess={runLess.has(view.taskId)}
            demo={demo}
          />
        )}
      </main>

      <DataToggle demo={demo} projectId={projectId} />
    </div>
  );
}

/** The one piece of prototype scaffolding: swap real and demo data. */
function DataToggle({ demo, projectId }: { demo: boolean; projectId: string }) {
  const href = demo
    ? `/suite-health-prototype?project=${projectId}`
    : `/suite-health-prototype?project=${projectId}&data=demo`;
  return (
    <a
      href={href}
      className="fixed right-3 bottom-4 z-50 border border-border bg-card px-3 py-2 text-xs text-muted-foreground shadow-lg hover:text-foreground"
    >
      Data: {demo ? "Demo" : "Real"}
    </a>
  );
}
