/**
 * The Traces sidebar's Run labels group: each caller-defined dimension is a
 * native section under one collapsible group, and checking a value reports
 * the label selection the traces list filters by.
 */

import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { TraceFilterControls } from "@/components/trace-filter-controls";
import type { FilterActions, TraceFilters } from "@/hooks/use-filters";
import * as tracesApi from "@/lib/traces-api";

function filters(overrides: Partial<TraceFilters> = {}): TraceFilters {
  return {
    timePreset: "all",
    tags: [],
    models: [],
    providers: [],
    span_predicates: [],
    labels: {},
    ...overrides,
  };
}

function actions(): FilterActions {
  return {
    setTimePreset: vi.fn(),
    setCustomTimeRange: vi.fn(),
    setProject: vi.fn(),
    setTaskId: vi.fn(),
    setEnvironment: vi.fn(),
    setLabels: vi.fn(),
    setSessionId: vi.fn(),
    setTags: vi.fn(),
    setModels: vi.fn(),
    setProviders: vi.fn(),
    setMetricFilter: vi.fn(),
    setSearch: vi.fn(),
    setSpanSearch: vi.fn(),
    setSpanPredicates: vi.fn(),
    setDurationRange: vi.fn(),
    clearAllFilters: vi.fn(),
    removeFilter: vi.fn(),
  };
}

const labelFacets = {
  environments: [],
  labels: [
    {
      key: "customer",
      values: [
        { id: "acme", name: "Acme", count: 3 },
        { id: "globex", name: "Globex", count: 2 },
      ],
    },
    { key: "team", values: [{ id: "platforms", name: "platforms", count: 3 }] },
  ],
};

describe("Traces sidebar run labels", () => {
  it("groups every dimension under a Run labels header, expanded", () => {
    render(
      <TraceFilterControls
        projectId="acme"
        filters={filters()}
        actions={actions()}
        labelFacets={labelFacets}
      />,
    );
    expect(screen.getByRole("button", { name: /Run labels/ })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "customer Acme" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "team platforms" })).toBeInTheDocument();
  });

  it("checking a value reports the label selection", async () => {
    const act = actions();
    render(<TraceFilterControls projectId="acme" filters={filters()} actions={act} labelFacets={labelFacets} />);
    await userEvent.click(screen.getByRole("checkbox", { name: "customer Acme" }));
    expect(act.setLabels).toHaveBeenCalledWith({ customer: ["acme"] });
  });

  it("a second value of the same key ORs into the selection", async () => {
    const act = actions();
    render(
      <TraceFilterControls
        projectId="acme"
        filters={filters({ labels: { customer: ["acme"] } })}
        actions={act}
        labelFacets={labelFacets}
      />,
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "customer Globex" }));
    expect(act.setLabels).toHaveBeenCalledWith({ customer: ["acme", "globex"] });
  });

  it("hides every dimension when the group header is clicked, keeping the count", async () => {
    render(
      <TraceFilterControls
        projectId="acme"
        filters={filters({ labels: { customer: ["acme"] } })}
        actions={actions()}
        labelFacets={labelFacets}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Run labels \(1\)/ }));
    expect(screen.queryByRole("checkbox", { name: "customer Acme" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "team platforms" })).toBeNull();
  });

  it("renders nothing without facets", () => {
    const { container } = render(
      <TraceFilterControls projectId="acme" filters={filters()} actions={actions()} labelFacets={null} />,
    );
    expect(screen.queryByRole("button", { name: /Run labels/ })).toBeNull();
    expect(container).toBeInTheDocument();
  });
});

describe("Traces span filters", () => {
  it("does not navigate on mount when the search has not changed", () => {
    vi.useFakeTimers();
    const filterActions = actions();
    render(<TraceFilterControls projectId="acme" filters={filters()} actions={filterActions} />);
    act(() => vi.advanceTimersByTime(300));
    expect(filterActions.setSearch).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("still applies a changed search after the debounce", () => {
    vi.useFakeTimers();
    const filterActions = actions();
    render(<TraceFilterControls projectId="acme" filters={filters()} actions={filterActions} />);
    fireEvent.change(screen.getByPlaceholderText("Run ID or external ID..."), { target: { value: "trace-123" } });
    act(() => vi.advanceTimersByTime(300));
    expect(filterActions.setSearch).toHaveBeenCalledWith("trace-123");
    vi.useRealTimers();
  });

  it("keeps an active service and operation visible while options load", async () => {
    const fetchFacets = vi.spyOn(tracesApi, "fetchSpanFieldFacets")
      .mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    render(<TraceFilterControls projectId="acme" filters={filters({ service: "existing-service", operation: "existing-operation" })} actions={actions()} />);
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    expect(screen.getByRole("combobox", { name: "Filter by service" })).toHaveTextContent("existing-service");
    expect(screen.getByRole("combobox", { name: "Filter by operation" })).toHaveTextContent("existing-operation");
    fetchFacets.mockRestore();
  });

  it("loads options only when opened and keeps the request across collapse", async () => {
    let resolveFacets: (value: tracesApi.SpanFieldFacets) => void = () => {};
    const facets = new Promise<tracesApi.SpanFieldFacets>((resolve) => { resolveFacets = resolve; });
    const fetchFacets = vi.spyOn(tracesApi, "fetchSpanFieldFacets").mockReturnValue(facets);
    const user = userEvent.setup();
    const filterActions = actions();
    render(<TraceFilterControls projectId="acme" filters={filters()} actions={filterActions} />);
    expect(fetchFacets).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Loading service and operation options");
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    expect(fetchFacets).toHaveBeenCalledTimes(1);
    await act(async () => resolveFacets({
      services: [{ value: "agent-service", count: 2 }],
      operations: [{ value: "answer", count: 1 }],
    }));
    await user.click(screen.getByRole("combobox", { name: "Filter by service" }));
    await user.click(await screen.findByRole("option", { name: "agent-service" }));
    expect(filterActions.setSpanSearch).toHaveBeenCalledWith({ service: "agent-service" });
    await user.click(screen.getByRole("combobox", { name: "Filter by operation" }));
    await user.click(await screen.findByRole("option", { name: "answer" }));
    expect(filterActions.setSpanSearch).toHaveBeenCalledWith({ operation: "answer" });
    fetchFacets.mockRestore();
  });

  it("offers a retry when options fail to load", async () => {
    const fetchFacets = vi.spyOn(tracesApi, "fetchSpanFieldFacets")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ services: [{ value: "agent-service", count: 1 }], operations: [] });
    const user = userEvent.setup();
    render(<TraceFilterControls projectId="acme" filters={filters()} actions={actions()} />);
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await user.click(screen.getByRole("combobox", { name: "Filter by service" }));
    expect(await screen.findByRole("option", { name: "agent-service" })).toBeInTheDocument();
    expect(fetchFacets).toHaveBeenCalledTimes(2);
    fetchFacets.mockRestore();
  });

  it("does not show options from a previous project", async () => {
    let resolveOld: (value: tracesApi.SpanFieldFacets) => void = () => {};
    let resolveNew: (value: tracesApi.SpanFieldFacets) => void = () => {};
    const oldFacets = new Promise<tracesApi.SpanFieldFacets>((resolve) => { resolveOld = resolve; });
    const newFacets = new Promise<tracesApi.SpanFieldFacets>((resolve) => { resolveNew = resolve; });
    const fetchFacets = vi.spyOn(tracesApi, "fetchSpanFieldFacets")
      .mockReturnValueOnce(oldFacets)
      .mockReturnValueOnce(newFacets);
    const user = userEvent.setup();
    const { rerender } = render(<TraceFilterControls projectId="acme" filters={filters()} actions={actions()} />);
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    const oldSignal = fetchFacets.mock.calls[0]?.[1];
    rerender(<TraceFilterControls projectId="other" filters={filters()} actions={actions()} />);
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => {
      resolveOld({ services: [{ value: "old-project", count: 1 }], operations: [] });
      resolveNew({ services: [{ value: "new-project", count: 1 }], operations: [] });
    });
    await user.click(screen.getByRole("combobox", { name: "Filter by service" }));
    expect(await screen.findByRole("option", { name: "new-project" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "old-project" })).toBeNull();
    fetchFacets.mockRestore();
  });

  it("does not fetch options for a new project while Span Search is collapsed", async () => {
    const fetchFacets = vi.spyOn(tracesApi, "fetchSpanFieldFacets").mockResolvedValue({
      services: [{ value: "svc", count: 1 }],
      operations: [],
    });
    const user = userEvent.setup();
    const { rerender } = render(<TraceFilterControls projectId="acme" filters={filters()} actions={actions()} />);
    await user.click(screen.getByRole("button", { name: "Span Search" }));
    expect(fetchFacets).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Span Search" }));

    rerender(<TraceFilterControls projectId="other" filters={filters()} actions={actions()} />);
    expect(fetchFacets).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Span Search" }));
    expect(fetchFacets).toHaveBeenCalledTimes(2);
    expect(fetchFacets).toHaveBeenLastCalledWith("other", expect.any(AbortSignal));
    fetchFacets.mockRestore();
  });
});
