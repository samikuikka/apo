/**
 * Scene tests: an Inspect mark in the whole test file lands on its check.
 *
 * The checks list is unmounted while the whole file is shown, so the click
 * has to carry its target across the list's remount: the row opens (with
 * its group), and the assertion's drawer when the check recorded one.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

// CodeMirror is out of scope: the stand-in lists each marked line as a button.
vi.mock("@/components/CodeViewer", () => ({
  CodeViewer: ({
    diagnostics = [],
    onDiagnosticClick,
  }: {
    diagnostics?: { line: number }[];
    onDiagnosticClick?: (line: number) => void;
  }) => (
    <div>
      {[...new Set(diagnostics.map((d) => d.line))].map((line) => (
        <button key={line} type="button" onClick={() => onDiagnosticClick?.(line)}>
          Inspect line {line}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => {
    const Comp = () => null;
    Comp.displayName = "DynamicComponent";
    return Comp;
  },
}));
// The real shallow writer runs; readers see the URL it wrote.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => "/",
}));
vi.mock("@/lib/agent-task-api", () => ({
  correctTestResult: vi.fn(),
  readTaskDefinitionSource: vi.fn(),
  readTaskFile: vi.fn(),
}));

import { ChecksList } from "./checks-list";
import { WholeTestFile } from "./whole-test-file";
import type { CheckResult, TaskFileContentResponse } from "@/lib/agent-task-api";

const CONTENT = [
  'import { describe, test } from "@apo-ai/sdk";',
  "",
  'test("greets-the-user", (t) => {',
  '  t.check(t.reply, "hello");',
  "});",
  "",
  'test("stays-brief", (t) => {',
  "  t.check(t.words < 50, true);",
  "});",
  "",
  'describe("tone", () => {',
  '  test("is-polite", (t) => {',
  "    t.check(t.polite, true);",
  "  });",
  "});",
].join("\n");

const SOURCE: TaskFileContentResponse = {
  name: "greeting.eval.ts",
  path: "tasks/greeting.eval.ts",
  content: CONTENT,
  size_bytes: CONTENT.length,
  language: "typescript",
  lines: 15,
};

const CHECKS: CheckResult[] = [
  {
    id: "greets-the-user",
    pass: false,
    reasoning: "The reply never greeted the user.",
    assertions: [
      {
        id: "greeting",
        pass: false,
        reasoning: "expected hello",
        location: { file: "tasks/greeting.eval.ts", line: 4 },
      },
    ],
  },
  { id: "stays-brief", pass: true, reasoning: "Forty words." },
  {
    id: "is-polite",
    pass: false,
    reasoning: "The reply was curt.",
    group_id: "group-tone",
    group_name: "tone",
  },
];

function renderRun() {
  return render(
    <WholeTestFile checks={CHECKS} checksSource={SOURCE} taskId="task-1" projectId="proj-1">
      <ChecksList checks={CHECKS} checksSource={SOURCE} taskId="task-1" projectId="proj-1" />
    </WholeTestFile>,
  );
}

function inspectLine(line: number) {
  fireEvent.click(screen.getByRole("button", { name: "Show Whole Test File" }));
  fireEvent.click(screen.getByRole("button", { name: `Inspect line ${line}` }));
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("Inspect in the whole test file", () => {
  it("opens the assertion drawer of the check behind the clicked line", () => {
    renderRun();
    inspectLine(4);

    expect(screen.getByRole("button", { name: "Show Whole Test File" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close assertion drawer" })).toBeInTheDocument();
  });

  it("opens a check that recorded no assertions", () => {
    renderRun();
    inspectLine(7);

    expect(screen.getByRole("button", { name: /stays-brief/, expanded: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /greets-the-user/, expanded: false })).toBeInTheDocument();
  });

  it("opens a check inside a collapsed group", () => {
    renderRun();
    inspectLine(12);

    expect(screen.getByRole("button", { name: "Collapse tone" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /is-polite/, expanded: true })).toBeInTheDocument();
  });

  it("opens the linked check when the page loads on a shared link", () => {
    window.history.replaceState(null, "", "/?assertion=greets-the-user::greeting");
    renderRun();

    expect(screen.getByRole("button", { name: "Close assertion drawer" })).toBeInTheDocument();
  });
});
