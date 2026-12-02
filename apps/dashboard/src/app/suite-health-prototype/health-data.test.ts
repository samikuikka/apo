import { describe, expect, it } from "vitest";
import { classifyTaskHealth, type HealthOutcome, type HealthRun } from "./health-data";

function makeRun(index: number, outcome: HealthOutcome, model: string | null): HealthRun {
  return {
    taskRunId: `run-${index}`,
    taskId: "task-1",
    taskPath: "tasks/sample.eval.ts",
    outcome,
    model,
    at: `2026-11-${String(10 + index).padStart(2, "0")}T00:00:00Z`,
    cost: 0.01,
  };
}

describe("classifyTaskHealth", () => {
  it("reports quiet accurately when a second model has fewer than 3 graded runs", () => {
    const runs = [
      ...Array.from({ length: 4 }, (_, i) => makeRun(i, "passed", "model-a")),
      ...Array.from({ length: 2 }, (_, i) => makeRun(4 + i, "passed", "model-b")),
    ];
    const health = classifyTaskHealth("task-1", "tasks/sample.eval.ts", runs);
    expect(health.state).toBe("quiet");
    expect(health.reason).not.toContain("only one model");
    expect(health.reason).toContain("fewer than two models have 3+ graded runs");
  });

  it("reports quiet accurately when no model is recorded", () => {
    const runs = Array.from({ length: 5 }, (_, i) => makeRun(i, "passed", null));
    const health = classifyTaskHealth("task-1", "tasks/sample.eval.ts", runs);
    expect(health.state).toBe("quiet");
    expect(health.reason).toContain("no model was recorded");
  });

  it("does not claim 'only model' on stuck tasks when a second unfaceted model also failed", () => {
    const runs = [
      ...Array.from({ length: 8 }, (_, i) => makeRun(i, "failed", "model-a")),
      ...Array.from({ length: 2 }, (_, i) => makeRun(8 + i, "failed", "model-b")),
    ];
    const health = classifyTaskHealth("task-1", "tasks/sample.eval.ts", runs);
    expect(health.state).toBe("stuck");
    expect(health.reason).toBe("Failed the last 10 runs. Inspect the task or accept it as known-hard.");
  });

  it("claims 'under the only model' on stuck tasks only when a single model ran it", () => {
    const runs = Array.from({ length: 8 }, (_, i) => makeRun(i, "failed", "model-a"));
    const health = classifyTaskHealth("task-1", "tasks/sample.eval.ts", runs);
    expect(health.state).toBe("stuck");
    expect(health.reason).toContain("under the only model that ran it");
  });

  it("omits the model scope on stuck tasks when an earlier run passed", () => {
    const runs = [
      makeRun(0, "passed", "model-a"),
      ...Array.from({ length: 8 }, (_, i) => makeRun(1 + i, "failed", "model-a")),
    ];
    const health = classifyTaskHealth("task-1", "tasks/sample.eval.ts", runs);
    expect(health.state).toBe("stuck");
    expect(health.reason).toBe("Failed the last 8 runs. Inspect the task or accept it as known-hard.");
  });
});
