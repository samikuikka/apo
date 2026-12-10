/**
 * Scene tests: the Tasks page remembers the filters set on it, per project,
 * so arriving without them in the URL (the nav link) shows what was last
 * set: search, status, the active tab and the Main tab's cohort.
 */

import { describe, expect, it, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { AgentTasksClient } from "@/app/project/[projectId]/tasks/tasks-client";
import type { AgentTaskSummary, ArchivedAgentTask } from "@/lib/agent-task-api";
import type { ProjectTaskSource } from "@/lib/projects-api";

// This vitest jsdom exposes an inert localStorage (no methods at all), so
// the persistence tests run against an in-memory Storage instead.
class MemoryStorage implements Storage {
  private store = new Map<string, string>();
  get length() {
    return this.store.size;
  }
  clear() {
    this.store.clear();
  }
  getItem(key: string) {
    return this.store.get(key) ?? null;
  }
  key(index: number) {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }
}

beforeAll(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});
afterAll(() => vi.unstubAllGlobals());

vi.mock("@/lib/agent-task-api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agent-task-api")>(
    "@/lib/agent-task-api",
  );
  return {
    ...actual,
    createAgentTaskBatchRun: vi.fn(),
    listArchivedAgentTasks: vi.fn().mockResolvedValue([]),
    getConnectedExecutorStatus: vi.fn().mockResolvedValue({ state: "ready" }),
  };
});

vi.mock("@/lib/agent-task-view-api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agent-task-view-api")>(
    "@/lib/agent-task-view-api",
  );
  return {
    ...actual,
    fetchTaskViewConfigFacets: vi.fn().mockResolvedValue([]),
    fetchTaskViewStats: vi.fn().mockResolvedValue({}),
    fetchSavedViews: vi.fn().mockResolvedValue([]),
    fetchTaskHostFacets: vi.fn().mockResolvedValue([]),
    createTaskViewComparison: vi.fn(),
    updateSavedView: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useParams: () => ({ projectId: "acme-evals" }),
}));

const project = vi.hoisted(() => ({ id: "acme-evals" }));
vi.mock("@/lib/project-router", () => ({
  useProjectId: () => project.id,
  useIsDemo: () => false,
  DEFAULT_PROJECT: "example-service",
  DEMO_PROJECT: "demo",
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const STORAGE_KEY = "apo:task-filters:acme-evals";

function task(overrides: Partial<AgentTaskSummary> = {}): AgentTaskSummary {
  return {
    id: "support/refund",
    task_path: "tasks/support/refund",
    folder_path: "support",
    display_name: "refund",
    adapter_name: "claude-code",
    has_checks: false,
    tags: [],
    run_stats: null,
    ...overrides,
  };
}

const taskSource = {
  source_type: "published",
  inventory_stale: false,
} as unknown as ProjectTaskSource;

function archivedEntry(): ArchivedAgentTask {
  return {
    task_id: "ai-sdk-agent/serving-integrity",
    display_name: "serving-integrity",
    folder_path: "ai-sdk-agent",
    task_path: "ai-sdk-agent/serving-integrity",
    removed_at: "2026-10-15T12:00:00Z",
    source_commit_sha: "2d81b43d9aa",
    run_count: 43,
    run_stats: null,
  };
}

const savedView = {
  id: "v-91",
  label: "Opus only",
  model: "gpt-5.2",
  effort: null,
  since: null,
  provider: null,
};

function tasksElement() {
  return <AgentTasksClient tasks={[task()]} error={null} taskSource={taskSource} isDemo={false} />;
}

function renderTasks() {
  return render(tasksElement());
}

function stored(): Record<string, unknown> | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

const remember = (filters: Record<string, unknown>) =>
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      q: "",
      status: "",
      view: null,
      main: { model: null, effort: null, since: null, provider: null },
      ...filters,
    }),
  );

const urlParam = (name: string) => new URLSearchParams(window.location.search).get(name);

describe("Tasks page — remembered filters", () => {
  beforeEach(async () => {
    localStorage.clear();
    project.id = "acme-evals";
    window.history.replaceState(null, "", "/");
    const { fetchSavedViews } = await import("@/lib/agent-task-view-api");
    vi.mocked(fetchSavedViews).mockResolvedValue([]);
    const { listArchivedAgentTasks } = await import("@/lib/agent-task-api");
    vi.mocked(listArchivedAgentTasks).mockResolvedValue([]);
  });

  it("stores the status and search as they are set, and forgets them on Clear all", async () => {
    const user = userEvent.setup();
    renderTasks();
    expect(stored()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Status filter" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Failed/ }));
    await user.keyboard("{Escape}");
    await user.type(screen.getByTestId("tasks-search-input"), "refund");
    await waitFor(() => expect(stored()).toMatchObject({ status: "failed", q: "refund" }));

    await user.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(stored()).toBeNull());
  });

  it("keeps another project's filters out when switching to one with nothing remembered", async () => {
    const user = userEvent.setup();
    const view = renderTasks();
    await user.click(screen.getByRole("button", { name: "Status filter" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Failed/ }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(stored()).toMatchObject({ status: "failed" }));

    project.id = "beta-evals";
    // A project switch navigates to a clean URL; the old project's
    // shallow-written params are not this project's intent.
    window.history.replaceState(null, "", "/project/beta-evals/tasks");
    view.rerender(tasksElement());

    expect(
      screen.queryByRole("button", { name: "Remove Failed filter" }),
    ).not.toBeInTheDocument();
    expect(localStorage.getItem("apo:task-filters:beta-evals")).toBeNull();
    expect(stored()).toMatchObject({ status: "failed" });

    project.id = "acme-evals";
    window.history.replaceState(null, "", "/project/acme-evals/tasks");
    view.rerender(tasksElement());
    expect(
      await screen.findByRole("button", { name: "Remove Failed filter" }),
    ).toBeInTheDocument();
  });

  it("leaves the archived mode behind on a project switch", async () => {
    const { listArchivedAgentTasks } = await import("@/lib/agent-task-api");
    vi.mocked(listArchivedAgentTasks).mockResolvedValue([archivedEntry()]);
    const user = userEvent.setup();
    const view = renderTasks();

    await user.click(screen.getByRole("button", { name: "Status filter" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Archived/ }));
    await user.keyboard("{Escape}");
    expect(await screen.findByText(/not in the active suite/)).toBeInTheDocument();

    project.id = "beta-evals";
    window.history.replaceState(null, "", "/project/beta-evals/tasks");
    view.rerender(tasksElement());

    expect(screen.queryByText(/not in the active suite/)).not.toBeInTheDocument();
    expect(screen.getByText("refund")).toBeInTheDocument();
  });

  it("restores the remembered status and search on a visit without them in the URL", async () => {
    remember({ status: "failed", q: "refund" });
    renderTasks();

    expect(
      await screen.findByRole("button", { name: "Remove Failed filter" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("tasks-search-input")).toHaveValue("refund");
    expect(urlParam("status")).toBe("failed");
    expect(urlParam("q")).toBe("refund");
  });

  it("lets a filter named in the URL win over the remembered one", async () => {
    remember({ status: "failed" });
    window.history.replaceState(null, "", "/?status=passed");
    renderTasks();

    await screen.findByTestId("tasks-search-input");
    expect(urlParam("status")).toBe("passed");
    expect(screen.queryByRole("button", { name: "Remove Failed filter" })).not.toBeInTheDocument();
  });

  it("re-opens the remembered saved tab", async () => {
    const { fetchSavedViews } = await import("@/lib/agent-task-view-api");
    vi.mocked(fetchSavedViews).mockResolvedValue([savedView]);
    remember({ view: "v-91" });
    renderTasks();

    await screen.findByText("scoped to this view");
    expect(urlParam("view")).toBe("v-91");
  });

  it("falls back to Main and forgets a remembered tab that was deleted", async () => {
    remember({ view: "v-gone", status: "failed" });
    renderTasks();

    await waitFor(() => expect(stored()).toMatchObject({ view: null, status: "failed" }));
    expect(urlParam("view")).toBeNull();
  });

  it("restores the cohort set on the Main tab", async () => {
    remember({ main: { model: "gpt-5.2", effort: null, since: "7d", provider: null } });
    renderTasks();

    expect(
      await screen.findByRole("button", { name: "Remove gpt-5.2 filter" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove 7 days filter" })).toBeInTheDocument();
    // Saved views loading after the restore must not reset Main.
    await waitFor(() => expect(stored()).toMatchObject({ main: { model: "gpt-5.2", since: "7d" } }));
  });

  it("ignores a corrupt stored value", async () => {
    localStorage.setItem(STORAGE_KEY, "{not json");
    renderTasks();

    await screen.findByTestId("tasks-search-input");
    expect(screen.queryByText("Clear all")).not.toBeInTheDocument();
  });
});
