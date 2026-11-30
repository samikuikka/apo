import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({
  apiClient: vi.fn().mockResolvedValue({ has_traces: true }),
}));
vi.mock("@/lib/projects-api", () => ({
  getProject: vi.fn().mockResolvedValue({ permissions: { can_run_tasks: true } }),
}));
vi.mock("@/lib/traces-api", () => ({
  listTraces: vi.fn().mockResolvedValue({ data: [], totalCount: 0, page: 0, pageSize: 40, totalPages: 0 }),
  getTraceFilterOptions: vi.fn().mockResolvedValue({}),
  listTraceSessions: vi.fn(),
  fetchSpanFieldFacets: vi.fn().mockImplementation(() => new Promise(() => {})),
}));
vi.mock("./traces-page-client", () => ({ TracesPageClient: () => null }));

import TracesPage from "./page";

describe("Traces page", () => {
  it("renders the trace list without waiting for span filter options", async () => {
    const result = TracesPage({
      params: Promise.resolve({ projectId: "acme" }),
      searchParams: Promise.resolve({}),
    });
    const rendered = await Promise.race([
      result.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    expect(rendered).toBe(true);
  });
});
