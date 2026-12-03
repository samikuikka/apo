import { describe, expect, it } from "vitest";
import { groupHue, squarify, tileLabelLayout, tileTier } from "../treemap";
import { resolveSelection, rowsFor } from "../types";
import type { FailureGroupingResult } from "@/lib/failure-grouping-api";

describe("treemap", () => {
  it("lays out positive values covering the target rectangle", () => {
    const tiles = squarify([10, 6, 4], 0, 0, 400, 200);
    expect(tiles).toHaveLength(3);
    const totalArea = tiles.reduce((sum, tile) => sum + tile.w * tile.h, 0);
    expect(totalArea).toBeCloseTo(400 * 200, 3);
    for (const tile of tiles) {
      expect(Number.isFinite(tile.x)).toBe(true);
      expect(Number.isFinite(tile.y)).toBe(true);
      expect(tile.w).toBeGreaterThan(0);
      expect(tile.h).toBeGreaterThan(0);
    }
  });

  it("returns no tiles for non-positive or non-finite values", () => {
    expect(squarify([5, 0], 0, 0, 400, 200)).toEqual([]);
    expect(squarify([5, -1], 0, 0, 400, 200)).toEqual([]);
    expect(squarify([Number.NaN], 0, 0, 400, 200)).toEqual([]);
    expect(squarify([], 0, 0, 400, 200)).toEqual([]);
  });

  it("maps group ranks to category design tokens", () => {
    expect(groupHue(0)).toBe("var(--category-1)");
    expect(groupHue(1)).toBe("var(--category-2)");
    expect(groupHue(2)).toBe("var(--category-3)");
    expect(groupHue(3)).toBe("var(--category-1)");
  });

  it("prioritizes name over count on small tiles", () => {
    expect(tileTier(300, 200)).toBe("large");
    expect(tileTier(30, 20)).toBe("tiny");
    const layout = tileLabelLayout("Very long failure mode name that wraps", 60, 40, "small");
    expect(layout.showCount).toBe(false);
    expect(layout.nameLines).toBeGreaterThanOrEqual(1);
  });
});

describe("failure-groups row helpers", () => {
  const result: FailureGroupingResult = {
    model: "m",
    embedding_model: "e",
    threshold: 0.72,
    groups: [
      {
        name: "Mode A",
        description: "desc A",
        size: 1,
        runs: [
          {
            run_id: "run-1",
            task_id: "suite/task-1",
            summary: "sum 1",
            status: "failed",
            started_at: null,
            completed_at: null,
            failed_check_count: 1,
            total_check_count: 2,
            configured_model: null,
          },
        ],
      },
      {
        name: "Mode B",
        description: "desc B",
        size: 1,
        runs: [
          {
            run_id: "run-2",
            task_id: "suite/task-2",
            summary: "sum 2",
            status: "error",
            started_at: null,
            completed_at: null,
            failed_check_count: 0,
            total_check_count: 0,
            configured_model: null,
          },
        ],
      },
    ],
    outliers: ["run-out-1", "run-legacy-out"],
    outlier_runs: [
      {
        run_id: "run-out-1",
        task_id: "suite/task-out",
        summary: "unique error",
        status: "failed",
        started_at: null,
        completed_at: null,
        failed_check_count: 1,
        total_check_count: 3,
        configured_model: "m",
      },
    ],
  };

  it("drops stale group selections when group count shrinks", () => {
    expect(resolveSelection({ kind: "group", groupIndex: 5 }, result)).toBeNull();
    expect(resolveSelection({ kind: "group", groupIndex: 1 }, result)).toEqual({
      kind: "group",
      groupIndex: 1,
    });
    expect(resolveSelection({ kind: "unmatched" }, { ...result, outliers: [] })).toBeNull();
  });

  it("carries each group's real index and includes unmatched rows on selection", () => {
    const allRows = rowsFor(result, null, "all");
    expect(allRows.find((r) => r.run_id === "run-1")?.groupIndex).toBe(0);
    expect(allRows.find((r) => r.run_id === "run-2")?.groupIndex).toBe(1);
    expect(allRows.find((r) => r.run_id === "run-out-1")?.groupIndex).toBeNull();

    const unmatchedFailed = rowsFor(result, { kind: "unmatched" }, "failed");
    expect(unmatchedFailed.map((r) => r.run_id)).toEqual(["run-out-1", "run-legacy-out"]);
    expect(unmatchedFailed[0]?.task_id).toBe("suite/task-out");
    expect(unmatchedFailed[1]?.status).toBeNull();
  });
});
