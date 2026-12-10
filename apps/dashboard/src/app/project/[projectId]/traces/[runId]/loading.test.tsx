import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import TraceLoading from "./loading";

describe("Trace page loading state", () => {
  it("is the trace's own, not the trace list's", () => {
    render(<TraceLoading />);
    expect(screen.getByRole("status", { name: "Loading trace" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading traces" })).toBeNull();
  });
});
