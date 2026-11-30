// PROTOTYPE · the trend layer: two lines that only make sense together.
// Pass rate says whether the harness is getting better; "tests that can
// still fail" says whether the suite is still measuring anything. Both rise
// when engineering goes well; when the second line flattens near zero while
// the first sits at 100%, the suite has become a rubber stamp.

import {
  formatDateTick,
  formatPercent,
  shortModel,
  type HealthRun,
  type TaskHealth,
} from "./health-data";
import type { ExperienceActions } from "./experience";

interface BatchPoint {
  at: string;
  graded: number;
  passed: number;
  passRate: number | null;
  /** Share of tests existing by this batch that have ever failed by it. */
  aliveShare: number | null;
  models: string[];
}

function buildTimeline(tasks: TaskHealth[]): BatchPoint[] {
  const byBatch = new Map<string, HealthRun[]>();
  for (const task of tasks) {
    for (const run of task.runs) {
      if (!run.at) continue;
      const list = byBatch.get(run.at);
      if (list) list.push(run);
      else byBatch.set(run.at, [run]);
    }
  }
  const points: BatchPoint[] = [];
  // Per-task bookkeeping as the timeline advances: first failure date and
  // existence date, keyed by task id.
  const firstFail = new Map<string, string>();
  const seen = new Set<string>();
  for (const at of [...byBatch.keys()].sort()) {
    const runs = byBatch.get(at) ?? [];
    const graded = runs.filter((r) => r.outcome !== "error");
    const passed = graded.filter((r) => r.outcome === "passed").length;
    const models = new Set<string>();
    for (const run of runs) {
      seen.add(run.taskId);
      if (run.model) models.add(run.model);
      if (run.outcome === "failed" && !firstFail.has(run.taskId)) {
        firstFail.set(run.taskId, at);
      }
    }
    const existing = [...seen].filter((id) => tasks.some((t) => t.taskId === id));
    const alive = existing.filter((id) => {
      const fail = firstFail.get(id);
      return fail !== undefined && fail <= at;
    });
    points.push({
      at,
      graded: graded.length,
      passed,
      passRate: graded.length > 0 ? passed / graded.length : null,
      aliveShare: existing.length > 0 ? alive.length / existing.length : null,
      models: [...models].sort(),
    });
  }
  return points;
}

function LineChart({
  points,
  value,
  label,
  caption,
}: {
  points: BatchPoint[];
  value: (p: BatchPoint) => number | null;
  label: string;
  caption: string;
}) {
  const W = 720;
  const H = 130;
  const M = { top: 12, right: 10, bottom: 16, left: 36 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const x = (i: number) => M.left + (points.length <= 1 ? 0 : (i / (points.length - 1)) * plotW);
  const y = (v: number) => M.top + (1 - v) * plotH;
  // Split into contiguous segments so nulls (no graded runs) become gaps,
  // never fake zeros.
  const segments: string[] = [];
  let current: string[] = [];
  points.forEach((p, i) => {
    const v = value(p);
    if (v === null) {
      if (current.length > 0) segments.push(current.join(" "));
      current = [];
    } else {
      current.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    }
  });
  if (current.length > 0) segments.push(current.join(" "));

  // Model-change markers: where the distinct model set changes between
  // consecutive batches.
  const markers: { i: number; label: string }[] = [];
  points.forEach((p, i) => {
    if (i === 0) return;
    const prev = points[i - 1].models.join(",");
    if (p.models.join(",") !== prev && p.models.length > 0) {
      markers.push({ i, label: shortModel(p.models[0]) });
    }
  });

  const last = [...points].reverse().find((p) => value(p) !== null);
  const lastValue = last ? value(last) : null;

  return (
    <figure className="mt-4">
      <figcaption className="text-xs font-semibold">{label}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-1 w-full" role="img" aria-label={label}>
        {[0, 0.5, 1].map((tick) => (
          <g key={tick}>
            <line x1={M.left} x2={W - M.right} y1={y(tick)} y2={y(tick)} className="stroke-border" strokeWidth="1" />
            <text x={M.left - 6} y={y(tick) + 3} textAnchor="end" className="fill-muted-foreground" fontSize="9">
              {Math.round(tick * 100)}
            </text>
          </g>
        ))}
        {markers.map((m) => (
          <g key={m.i}>
            <line x1={x(m.i)} x2={x(m.i)} y1={M.top} y2={M.top + plotH} className="stroke-foreground/40" strokeWidth="1" strokeDasharray="2 3" />
            <text x={x(m.i) + 3} y={M.top + 8} className="fill-muted-foreground" fontSize="8">
              {m.label}
            </text>
          </g>
        ))}
        {segments.map((seg, i) => (
          <polyline key={i} points={seg} fill="none" className="stroke-foreground" strokeWidth="1.5" />
        ))}
        <text x={M.left} y={H - 4} className="fill-muted-foreground" fontSize="9">
          {points[0]?.at ? formatDateTick(points[0].at) : ""}
        </text>
        <text x={W - M.right} y={H - 4} textAnchor="end" className="fill-muted-foreground" fontSize="9">
          {last?.at ? formatDateTick(last.at) : ""}
        </text>
      </svg>
      <p className="mt-1 text-[11px] text-muted-foreground">
        {caption}
        {lastValue !== null && (
          <span className="ml-1 font-mono tabular-nums">now {formatPercent(lastValue)}</span>
        )}
      </p>
    </figure>
  );
}

export default function TrendsView({
  tasks,
  actions,
}: {
  tasks: TaskHealth[];
  actions: ExperienceActions;
}) {
  const points = buildTimeline(tasks);
  return (
    <div className="mx-auto max-w-4xl px-6 py-6">
      <h1 className="text-[18px] font-semibold tracking-tight">Trends</h1>
      <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
        Both lines together answer the real question. Pass rate rising is the
        harness getting better. The alive share falling is the suite going
        blind.{" "}
        <button type="button" className="underline hover:text-foreground" onClick={() => actions.setView({ kind: "health" })}>
          Suite Health
        </button>{" "}
        lists the tests behind the second line.
      </p>
      <LineChart
        points={points}
        value={(p) => p.passRate}
        label="Pass Rate"
        caption="Passed tests over graded tests per run."
      />
      <LineChart
        points={points}
        value={(p) => p.aliveShare}
        label="Tests That Can Still Fail"
        caption="Share of tests with at least one failure so far."
      />
    </div>
  );
}
