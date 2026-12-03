import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import FailureGroupsExperience from "../experience";
import * as api from "@/lib/failure-grouping-api";
import type {
  FailureGroupingSettings,
  FailureGroupingState,
} from "@/lib/failure-grouping-api";

vi.mock("@/lib/failure-grouping-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/failure-grouping-api")>();
  return {
    ...actual,
    getFailureGroupingState: vi.fn(),
    refreshFailureGrouping: vi.fn(),
    resolveFailureGroup: vi.fn(),
    reopenFailureGroup: vi.fn(),
    updateFailureGroupingSettings: vi.fn(),
  };
});

class MockResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    this.cb(
      [
        {
          target,
          contentRect: { width: 960, height: 320 } as DOMRectReadOnly,
        } as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

const ENABLED_SETTINGS: FailureGroupingSettings = {
  project: "p1",
  enabled: true,
  enabled_at: "2026-12-02T10:00:00Z",
  base_url: "https://openrouter.ai/api/v1",
  summary_model: "deepseek/deepseek-v4.1-flash",
  embedding_model: "openai/text-embedding-3-small",
  window_days: 30,
  has_key: true,
};

function makeRun(id: string, task: string, status: "failed" | "error" = "failed") {
  return {
    run_id: id,
    task_id: `suite/${task}`,
    summary: `summary for ${id}`,
    status,
    started_at: "2026-12-02T11:00:00Z",
    completed_at: "2026-12-02T11:00:05Z",
    failed_check_count: 1,
    total_check_count: 3,
    configured_model: "deepseek/deepseek-v4.1-flash",
  };
}

const STATE_WITH_GROUPS_AND_OUTLIERS: FailureGroupingState = {
  project: "p1",
  status: "ready",
  error: null,
  refreshed_at: "2026-12-02T12:00:00Z",
  result: {
    model: "deepseek/deepseek-v4.1-flash",
    embedding_model: "openai/text-embedding-3-small",
    threshold: 0.72,
    groups: [
      {
        name: "Repeated mode",
        description: "First cluster",
        size: 1,
        runs: [makeRun("run-g0", "task-g0")],
      },
      {
        name: "Repeated mode",
        description: "Second cluster with same LLM title",
        size: 1,
        runs: [makeRun("run-g1", "task-g1")],
      },
    ],
    outliers: ["run-out-1", "run-out-2", "run-out-3", "run-out-4", "run-out-5", "run-out-6", "run-out-7", "run-out-8"],
    outlier_runs: [makeRun("run-out-1", "task-out-1")],
  },
};

describe("FailureGroupsExperience", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 960,
      height: 320,
      top: 0,
      left: 0,
      right: 960,
      bottom: 320,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows the off state card when disabled", () => {
    render(
      <FailureGroupsExperience
        projectId="p1"
        initialSettings={{ ...ENABLED_SETTINGS, enabled: false }}
        initialState={null}
      />,
    );
    expect(screen.getByText("Failure grouping is off")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refresh Groups" })).toBeNull();
  });

  it("computes shares against total failures, renders per-group swatches, and links unmatched runs", () => {
    const { container } = render(
      <FailureGroupsExperience
        projectId="p1"
        initialSettings={ENABLED_SETTINGS}
        initialState={STATE_WITH_GROUPS_AND_OUTLIERS}
      />,
    );

    // 2 grouped + 8 unmatched = 10 total -> unmatched is 80%, never 400%.
    const unmatchedTile = screen.getByRole("button", { name: "Unmatched, 8 runs" });
    expect(unmatchedTile.getAttribute("title")).toContain("80% of failures");

    // Table rows carry their group's own category token, not hardcoded group 0.
    const swatches = [...container.querySelectorAll("tbody td:first-child span.h-2.w-2")].map(
      (el) => (el as HTMLElement).style.backgroundColor,
    );
    expect(swatches).toContain("var(--category-1)");
    expect(swatches).toContain("var(--category-2)");

    // Clicking Unmatched shows both hydrated outlier_runs and legacy id-only outliers as clickable links.
    fireEvent.click(unmatchedTile);
    const hydratedLink = screen.getByRole("link", { name: "task-out-1" });
    expect(hydratedLink.getAttribute("href")).toBe("/project/p1/runs/task/run-out-1");
    const legacyLink = screen.getByRole("link", { name: "run-out-2" });
    expect(legacyLink.getAttribute("href")).toBe("/project/p1/runs/task/run-out-2");
  });

  it("shows an alert when clicking Refresh fails instead of swallowing the error", async () => {
    vi.mocked(api.refreshFailureGrouping).mockRejectedValueOnce(new Error("403 forbidden"));

    render(
      <FailureGroupsExperience
        projectId="p1"
        initialSettings={ENABLED_SETTINGS}
        initialState={STATE_WITH_GROUPS_AND_OUTLIERS}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Refresh Groups" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("403 forbidden");
    });
    // Existing groups remain visible after a failed refresh.
    expect(screen.getByRole("link", { name: "task-g0" })).toBeTruthy();
  });

  it("draws only groups with runs of the picked status, so errored-only groups leave the Failed map", () => {
    const mixed: FailureGroupingState = {
      ...STATE_WITH_GROUPS_AND_OUTLIERS,
      result: {
        ...STATE_WITH_GROUPS_AND_OUTLIERS.result!,
        groups: [
          {
            name: "Seat occupied",
            description: "Never started",
            size: 2,
            runs: [makeRun("run-e0", "task-e0", "error"), makeRun("run-e1", "task-e1", "error")],
          },
          {
            name: "Skipped the guide",
            description: "Edited before reading",
            size: 3,
            runs: [
              makeRun("run-f0", "task-f0"),
              makeRun("run-f1", "task-f1"),
              makeRun("run-f2", "task-f2", "error"),
            ],
          },
        ],
        outliers: ["run-out-1", "run-out-2"],
        outlier_runs: [makeRun("run-out-1", "task-out-1"), makeRun("run-out-2", "task-out-2", "error")],
      },
    };
    render(
      <FailureGroupsExperience projectId="p1" initialSettings={ENABLED_SETTINGS} initialState={mixed} />,
    );

    // Failed (the default): the errored-only group is gone and counts are failed runs only.
    expect(screen.queryByRole("button", { name: /^Seat occupied/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Skipped the guide, 2 runs" })).toBeTruthy();
    expect(screen.getByText(/3 failed runs · 1 mode · 1 unmatched/)).toBeTruthy();

    // Picking a group, then a filter that empties it, lets the group go.
    fireEvent.click(screen.getByRole("button", { name: "Skipped the guide, 2 runs" }));
    fireEvent.click(screen.getByRole("button", { name: "Errored" }));
    expect(screen.queryByRole("button", { name: "Clear group filter" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Seat occupied, 2 runs" })).toBeTruthy();
    expect(screen.getByText(/4 errored runs · 2 modes · 1 unmatched/)).toBeTruthy();

    // All shows every run again.
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByRole("button", { name: "Skipped the guide, 3 runs" })).toBeTruthy();
    expect(screen.getByText(/7 runs · 2 modes · 2 unmatched/)).toBeTruthy();
  });

  it("resolves the picked group and reopens it from the resolved list", async () => {
    const resolution = {
      id: "res_1",
      name: "Repeated mode",
      description: "First cluster",
      run_count: 1,
      resolved_at: "2026-12-02T12:30:00Z",
      resolved_by: "u1",
    };
    const afterResolve: FailureGroupingState = {
      ...STATE_WITH_GROUPS_AND_OUTLIERS,
      result: {
        ...STATE_WITH_GROUPS_AND_OUTLIERS.result!,
        groups: [STATE_WITH_GROUPS_AND_OUTLIERS.result!.groups[1]],
      },
      resolutions: [resolution],
    };
    vi.mocked(api.resolveFailureGroup).mockResolvedValueOnce(afterResolve);
    vi.mocked(api.reopenFailureGroup).mockResolvedValueOnce(STATE_WITH_GROUPS_AND_OUTLIERS);
    const { container } = render(
      <FailureGroupsExperience
        projectId="p1"
        initialSettings={ENABLED_SETTINGS}
        initialState={STATE_WITH_GROUPS_AND_OUTLIERS}
      />,
    );
    expect(screen.getByText(/· last 30 days/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();

    fireEvent.click(container.querySelector('button[aria-label^="Repeated mode"]')!);
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    await waitFor(() => {
      expect(screen.getByText("Resolved groups (1)")).toBeTruthy();
    });
    expect(api.resolveFailureGroup).toHaveBeenCalledWith(
      "p1",
      STATE_WITH_GROUPS_AND_OUTLIERS.result!.groups[0],
    );
    expect(screen.queryByRole("button", { name: "Clear group filter" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => {
      expect(screen.queryByText(/Resolved groups/)).toBeNull();
    });
    expect(api.reopenFailureGroup).toHaveBeenCalledWith("p1", "res_1");
  });

  it("reloads the groups when the window changes", async () => {
    vi.mocked(api.updateFailureGroupingSettings).mockResolvedValueOnce({
      ...ENABLED_SETTINGS,
      window_days: 7,
    });
    vi.mocked(api.getFailureGroupingState).mockResolvedValueOnce({
      ...STATE_WITH_GROUPS_AND_OUTLIERS,
      result: { ...STATE_WITH_GROUPS_AND_OUTLIERS.result!, groups: [], outliers: [], outlier_runs: [] },
    });
    render(
      <FailureGroupsExperience
        projectId="p1"
        initialSettings={ENABLED_SETTINGS}
        initialState={STATE_WITH_GROUPS_AND_OUTLIERS}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.change(await screen.findByLabelText("Window (days)"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Connection" }));
    await waitFor(() => {
      expect(api.getFailureGroupingState).toHaveBeenCalledWith("p1");
    });
    expect(api.updateFailureGroupingSettings).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ window_days: 7 }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "task-g0" })).toBeNull();
    });
  });

  it("says when a resolved group failed again", () => {
    const again: FailureGroupingState = {
      ...STATE_WITH_GROUPS_AND_OUTLIERS,
      result: {
        ...STATE_WITH_GROUPS_AND_OUTLIERS.result!,
        groups: [
          {
            ...STATE_WITH_GROUPS_AND_OUTLIERS.result!.groups[0],
            resolved_at: "2026-12-01T12:00:00Z",
          },
        ],
      },
    };
    const { container } = render(
      <FailureGroupsExperience projectId="p1" initialSettings={ENABLED_SETTINGS} initialState={again} />,
    );
    fireEvent.click(container.querySelector('button[aria-label^="Repeated mode"]')!);
    expect(screen.getByText(/failed again since resolved/)).toBeTruthy();
  });

  it("shows unmatched runs even when zero groups have formed yet", () => {
    const outliersOnly: FailureGroupingState = {
      project: "p1",
      status: "ready",
      error: null,
      refreshed_at: "2026-12-02T12:00:00Z",
      result: {
        model: "m",
        embedding_model: "e",
        threshold: 0.72,
        groups: [],
        outliers: ["run-solo"],
        outlier_runs: [makeRun("run-solo", "task-solo")],
      },
    };
    render(
      <FailureGroupsExperience
        projectId="p1"
        initialSettings={ENABLED_SETTINGS}
        initialState={outliersOnly}
      />,
    );
    expect(screen.queryByText("No groups yet")).toBeNull();
    expect(screen.getByRole("link", { name: "task-solo" }).getAttribute("href")).toBe(
      "/project/p1/runs/task/run-solo",
    );
  });
});
