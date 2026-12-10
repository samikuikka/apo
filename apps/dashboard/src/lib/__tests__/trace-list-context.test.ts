import { describe, expect, it } from "vitest";
import {
  resolveTraceList,
  traceHref,
  traceListHref,
  traceListLabel,
  traceListQuery,
} from "../trace-list-context";

describe("trace list context", () => {
  it("keeps the list's filters and sort and drops paging and panel state", () => {
    const listUrl = new URLSearchParams(
      "page=3&page_size=40&view=list&status=error&sort_by=duration_ms&sort_order=asc&observation=c1",
    );
    expect(traceListQuery(listUrl)).toBe("status=error&sort_by=duration_ms&sort_order=asc");
  });

  it("round-trips a list through a trace link", () => {
    const listQuery = "task_id=chat%2Fcost-inquiry&status=error";
    const href = traceHref("acme", "run-1", listQuery);
    const listParam = new URL(href, "http://x").searchParams.get("list") ?? undefined;
    expect(resolveTraceList(listParam, "another/task")).toBe(listQuery);
    expect(traceListHref("acme", listQuery)).toBe(`/project/acme/traces?${listQuery}`);
  });

  it("tells the unfiltered list apart from no list", () => {
    const href = traceHref("acme", "run-1", "");
    const listParam = new URL(href, "http://x").searchParams.get("list") ?? undefined;
    expect(resolveTraceList(listParam, "chat/cost-inquiry")).toBe("");
    expect(traceListHref("acme", "")).toBe("/project/acme/traces");
  });

  it("walks a task's traces when a task trace is opened from outside the list", () => {
    expect(resolveTraceList(undefined, "chat/cost-inquiry")).toBe("task_id=chat%2Fcost-inquiry");
    expect(resolveTraceList(undefined, null)).toBe("");
  });

  it("ignores params the list does not have", () => {
    expect(resolveTraceList("project=other&status=error", null)).toBe("status=error");
  });

  it("names the list for the back link", () => {
    expect(traceListLabel("")).toBe("Traces");
    expect(traceListLabel("sort_by=duration_ms")).toBe("Traces");
    expect(traceListLabel("task_id=chat%2Fone")).toBe("Task traces");
    expect(traceListLabel("task_id=chat%2Fone&status=error")).toBe("Filtered traces");
  });
});
