import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/main.ts";
import { run as runConfig } from "../src/commands/failure-groups-config.ts";
import { run as runRefresh } from "../src/commands/failure-groups-refresh.ts";
import { run as runShow } from "../src/commands/failure-groups-show.ts";
import { run as runResolve } from "../src/commands/failure-groups-resolve.ts";
import { run as runReopen } from "../src/commands/failure-groups-reopen.ts";
import { parseSinceFlag, readEnvValue } from "../src/lib/failure-groups.ts";
import { stripAnsi } from "../src/lib/format.ts";

function mockResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  return {
    logs,
    errors,
    restore: () => {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

const BASE = [
  "--backend",
  "http://localhost:8000",
  "--api-key",
  "apo_test",
  "--project",
  "proj-a",
];

const SETTINGS_PAYLOAD = {
  project: "proj-a",
  enabled: true,
  base_url: "https://openrouter.ai/api/v1",
  summary_model: "deepseek/deepseek-v4.1-flash",
  embedding_model: "openai/text-embedding-3-small",
  has_key: true,
};

const READY_STATE = {
  project: "proj-a",
  status: "ready",
  error: null,
  refreshed_at: "2026-12-02T12:00:00Z",
  result: {
    model: "deepseek/deepseek-v4.1-flash",
    embedding_model: "openai/text-embedding-3-small",
    threshold: 0.72,
    groups: [
      {
        name: "Skipped content search",
        description: "Agent answered without reading files.",
        size: 5,
        runs: [],
      },
    ],
    outliers: ["run_x"],
  },
};

describe("failure-groups helpers", () => {
  it("parses relative durations and ISO dates while rejecting bare numbers", () => {
    const now = Date.parse("2026-12-03T12:00:00.000Z");
    expect(parseSinceFlag("7d", now)).toBe("2026-11-26T12:00:00.000Z");
    expect(parseSinceFlag("24h", now)).toBe("2026-12-02T12:00:00.000Z");
    expect(parseSinceFlag("2026-12-01", now)).toBe("2026-12-01T00:00:00.000Z");
    expect(parseSinceFlag("2026-12-01T14:00:00+02:00", now)).toBe("2026-12-01T12:00:00.000Z");
    expect(parseSinceFlag("7", now)).toBeNull();
    expect(parseSinceFlag("foo 1", now)).toBeNull();
    expect(parseSinceFlag("0d", now)).toBeNull();
  });

  it("reads export-prefixed, quoted, and inline-commented .env lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "apo-fg-env-"));
    try {
      writeFileSync(
        join(dir, ".env"),
        [
          'export OPENROUTER_API_KEY="sk-quoted-val"',
          "PLAIN_KEY=sk-plain # trailing comment",
        ].join("\n"),
      );
      expect(readEnvValue("OPENROUTER_API_KEY", dir, {})?.value).toBe("sk-quoted-val");
      expect(readEnvValue("PLAIN_KEY", dir, {})?.value).toBe("sk-plain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("failure-groups config", () => {
  const savedKey = process.env.OPENROUTER_API_KEY;

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = savedKey;
    }
  });

  it("reads settings when called with no write flags", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(mockResponse({ ...SETTINGS_PAYLOAD, enabled: false, has_key: false }));
    const cap = captureConsole();
    try {
      const code = await runConfig(BASE);
      expect(code).toBe(0);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/projects/proj-a/failure-grouping/settings"),
        expect.objectContaining({ method: "GET" }),
      );
      const out = stripAnsi(cap.logs.join("\n"));
      expect(out).toContain("Enabled:         no");
      expect(out).toContain("API key:         not set");
    } finally {
      cap.restore();
    }
  });

  it("sends an empty embedding model for --embedding-model none", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(mockResponse({ ...SETTINGS_PAYLOAD, embedding_model: "" }));
    const cap = captureConsole();
    try {
      const code = await runConfig([...BASE, "--embedding-model", "none"]);
      expect(code).toBe(0);
      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(init.body))).toEqual({ embedding_model: "" });
      const out = stripAnsi(cap.logs.join("\n"));
      expect(out).toContain("Embedding model: none (the summary model groups runs)");
    } finally {
      cap.restore();
    }
  });

  it("sends --window-days and rejects a non-number", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(mockResponse({ ...SETTINGS_PAYLOAD, window_days: 14 }));
    const cap = captureConsole();
    try {
      expect(await runConfig([...BASE, "--window-days", "14"])).toBe(0);
      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(init.body))).toEqual({ window_days: 14 });
      expect(stripAnsi(cap.logs.join("\n"))).toContain("Window:          last 14 days");
      expect(await runConfig([...BASE, "--window-days", "two weeks"])).toBe(2);
    } finally {
      cap.restore();
    }
  });

  it("enables grouping using OPENROUTER_API_KEY via --from-env without printing the key", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-secret-value";
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(mockResponse(SETTINGS_PAYLOAD));
    const cap = captureConsole();
    try {
      const code = await runConfig([...BASE, "--enable", "--from-env"]);
      expect(code).toBe(0);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toContain("/v1/projects/proj-a/failure-grouping/settings");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(String(init.body))).toEqual({
        enabled: true,
        api_key: "sk-or-secret-value",
      });
      const out = cap.logs.join("\n");
      expect(out).toContain("Enabled:         yes");
      expect(out).not.toContain("sk-or-secret-value");
    } finally {
      cap.restore();
    }
  });

  it("rejects conflicting flags and missing flag values with exit code 2", async () => {
    const cap = captureConsole();
    try {
      expect(await runConfig([...BASE, "--enable", "--disable"])).toBe(2);
      expect(await runConfig([...BASE, "--model-key", "sk-1", "--from-env"])).toBe(2);
      expect(await runConfig([...BASE, "--key-env"])).toBe(2);
      expect(await runConfig([...BASE, "--base-url", "   "])).toBe(2);
      expect(cap.errors.join("\n")).toContain("Cannot pass both");
      expect(cap.errors.join("\n")).toContain("Cannot combine --model-key");
      expect(cap.errors.join("\n")).toContain("--key-env requires a value");
    } finally {
      cap.restore();
    }
  });

  it("errors cleanly when --key-env points at an unset variable", async () => {
    const cap = captureConsole();
    try {
      const code = await runConfig([
        ...BASE,
        "--enable",
        "--key-env",
        "NONEXISTENT_APO_TEST_KEY_999",
      ]);
      expect(code).toBe(1);
      expect(cap.errors.join("\n")).toContain("NONEXISTENT_APO_TEST_KEY_999");
    } finally {
      cap.restore();
    }
  });
});

describe("failure-groups refresh", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts a refresh and returns immediately without --wait", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        mockResponse(
          { project: "proj-a", status: "running", error: null, refreshed_at: null, result: null },
          202,
        ),
      );
    const cap = captureConsole();
    try {
      const code = await runRefresh(BASE);
      expect(code).toBe(0);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/projects/proj-a/failure-grouping/refresh"),
        expect.objectContaining({ method: "POST" }),
      );
      expect(cap.logs.join("\n")).toContain("Refresh started");
    } finally {
      cap.restore();
    }
  });

  it("polls until ready when --wait is passed", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        mockResponse(
          { project: "proj-a", status: "running", error: null, refreshed_at: null, result: null },
          202,
        ),
      )
      .mockResolvedValueOnce(mockResponse(READY_STATE));
    const cap = captureConsole();
    try {
      const code = await runRefresh([...BASE, "--wait"], { pollIntervalMs: 1 });
      expect(code).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(stripAnsi(cap.logs.join("\n"))).toContain("Skipped content search");
    } finally {
      cap.restore();
    }
  });

  it("exits 1 when --wait times out while still running", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      mockResponse(
        { project: "proj-a", status: "running", error: null, refreshed_at: null, result: null },
        202,
      ),
    );
    const cap = captureConsole();
    try {
      const code = await runRefresh([...BASE, "--wait"], { pollIntervalMs: 1, maxWaitMs: 0 });
      expect(code).toBe(1);
      expect(cap.errors.join("\n")).toContain("Timed out waiting");
    } finally {
      cap.restore();
    }
  });

  it("calls /preview with scope flags when --dry-run is passed", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      mockResponse({
        project: "proj-a",
        matched_runs: 12,
        cached_runs: 4,
        uncached_runs: 8,
        limit: 50,
        truncated: false,
        scope: "last 50 failed runs (limit 50)",
      }),
    );
    const cap = captureConsole();
    try {
      const code = await runRefresh([
        ...BASE,
        "--last",
        "50",
        "--since",
        "7d",
        "--batch",
        "b-1",
        "--runs",
        "r1,r2",
        "--limit",
        "100",
        "--dry-run",
      ]);
      expect(code).toBe(0);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toContain("/v1/projects/proj-a/failure-grouping/preview");
      const sent = JSON.parse(String(init.body));
      expect(sent.last).toBe(50);
      expect(sent.batch_id).toBe("b-1");
      expect(sent.run_ids).toEqual(["r1", "r2"]);
      expect(sent.limit).toBe(100);
      expect(typeof sent.since).toBe("string");
      const out = stripAnsi(cap.logs.join("\n"));
      expect(out).toContain("Matched:  12 failed runs");
      expect(out).toContain("Dry run: no tokens spent.");
    } finally {
      cap.restore();
    }
  });

  it("forwards repeatable --runs through main() entrypoint", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      mockResponse({
        project: "proj-a",
        matched_runs: 2,
        cached_runs: 0,
        uncached_runs: 2,
        limit: 200,
        truncated: false,
        scope: "2 selected run(s) (limit 200)",
      }),
    );
    const cap = captureConsole();
    try {
      const code = await main([
        "failure-groups",
        "refresh",
        ...BASE,
        "--runs",
        "r1",
        "--runs",
        "r2",
        "--dry-run",
      ]);
      expect(code).toBe(0);
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(JSON.parse(String(init.body)).run_ids).toEqual(["r1", "r2"]);
    } finally {
      cap.restore();
    }
  });

  it("rejects invalid or valueless scope flags", async () => {
    const cap = captureConsole();
    try {
      expect(await runRefresh([...BASE, "--since", "not-a-date"])).toBe(2);
      expect(await runRefresh([...BASE, "--since", "7"])).toBe(2);
      expect(await runRefresh([...BASE, "--last", "0"])).toBe(2);
      expect(await runRefresh([...BASE, "--last"])).toBe(2);
      expect(await runRefresh([...BASE, "--runs"])).toBe(2);
    } finally {
      cap.restore();
    }
  });

  it("returns 2 when backend refuses refresh", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      mockResponse({ detail: "failure grouping is disabled" }, 422),
    );
    const cap = captureConsole();
    try {
      const code = await runRefresh(BASE);
      expect(code).toBe(2);
      expect(cap.errors.join("\n")).toContain("422");
    } finally {
      cap.restore();
    }
  });
});

describe("failure-groups show", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints a table of groups when ready", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse(READY_STATE));
    const cap = captureConsole();
    try {
      const code = await runShow(BASE);
      expect(code).toBe(0);
      const out = stripAnsi(cap.logs.join("\n"));
      expect(out).toContain("Skipped content search");
      expect(out).toContain("6 failed runs, 1 mode, 1 unmatched");
    } finally {
      cap.restore();
    }
  });

  it("exits 1 when state is error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      mockResponse({
        project: "proj-a",
        status: "error",
        error: "bad key",
        refreshed_at: null,
        result: null,
      }),
    );
    const cap = captureConsole();
    try {
      const code = await runShow(BASE);
      expect(code).toBe(1);
      expect(cap.errors.join("\n")).toContain("bad key");
    } finally {
      cap.restore();
    }
  });
});

describe("failure-groups resolve and reopen", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const RESOLVED_STATE = {
    ...READY_STATE,
    resolutions: [
      { id: "res_abc", name: "Seat occupied", run_count: 26, resolved_at: "2026-12-03T10:00:00Z" },
    ],
  };

  it("resolves a group by its name and lists the resolution", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse(RESOLVED_STATE));
    const cap = captureConsole();
    try {
      expect(await runResolve([...BASE, "Seat", "occupied"])).toBe(0);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/projects/proj-a/failure-grouping/resolutions"),
        expect.objectContaining({ method: "POST" }),
      );
      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(init.body))).toEqual({ group_name: "Seat occupied" });
      const out = stripAnsi(cap.logs.join("\n"));
      expect(out).toContain('Resolved "Seat occupied".');
      expect(out).toContain("res_abc");
      expect(await runResolve(BASE)).toBe(2);
    } finally {
      cap.restore();
    }
  });

  it("resolves single runs by id, with or without a group name", async () => {
    // A Response body can be read once, so every call gets its own.
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => mockResponse(RESOLVED_STATE));
    const cap = captureConsole();
    try {
      expect(await runResolve([...BASE, "--runs", "run_a", "--runs", "run_b,run_c"])).toBe(0);
      const idsOnly = fetchMock.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(idsOnly.body))).toEqual({ run_ids: ["run_a", "run_b", "run_c"] });
      expect(stripAnsi(cap.logs.join("\n"))).toContain("Resolved 3 runs.");

      expect(await runResolve([...BASE, "Seat", "occupied", "--runs", "run_a"])).toBe(0);
      const named = fetchMock.mock.calls[1]?.[1] as RequestInit;
      expect(JSON.parse(String(named.body))).toEqual({
        group_name: "Seat occupied",
        run_ids: ["run_a"],
      });
      expect(stripAnsi(cap.logs.join("\n"))).toContain('Resolved 1 run of "Seat occupied".');

      expect(await runResolve([...BASE, "--runs"])).toBe(2);
    } finally {
      cap.restore();
    }
  });

  it("reopens a resolution by id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse(READY_STATE));
    const cap = captureConsole();
    try {
      expect(await runReopen([...BASE, "res_abc"])).toBe(0);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/projects/proj-a/failure-grouping/resolutions/res_abc"),
        expect.objectContaining({ method: "DELETE" }),
      );
      expect(await runReopen(BASE)).toBe(2);
    } finally {
      cap.restore();
    }
  });
});
