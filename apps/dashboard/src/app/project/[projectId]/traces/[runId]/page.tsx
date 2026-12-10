import { Suspense, cache } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { getTraceDetail, getAdjacentTraces, type TraceDetail } from "@/lib/traces-api";
import { taskName, traceTitle } from "@/lib/page-title";
import {
  resolveTraceList,
  traceHref,
  traceListHref,
  traceListLabel,
} from "@/lib/trace-list-context";
import {
  UrlSelectionProvider,
  TraceWorkspacePage,
} from "@/components/trace-detail";
import { parseChromeParam } from "@/components/prototype-chrome/model";
import { PrototypeChromeSwitcher } from "@/components/prototype-chrome/switcher";

export const dynamic = "force-dynamic";

// Per-request memo so generateMetadata and the page body share one backend
// fetch. The fetch is slim (call metadata + bounded previews): agentic traces
// repeat the accumulated conversation in every generation's input, so the
// full payload grows quadratically with trace length, so the selected call's
// payload is fetched on demand client-side instead.
const getTraceDetailCached = cache((runId: string, projectId?: string) =>
  getTraceDetail(runId, projectId, undefined, { slim: true }),
);

export async function generateMetadata({
  params,
}: {
  params: Promise<{ projectId: string; runId: string }>;
}): Promise<Metadata> {
  const { projectId, runId } = await params;
  try {
    const detail = await getTraceDetailCached(runId, projectId);
    return { title: traceTitle(detail.run) };
  } catch {
    return { title: "Trace" };
  }
}

export default async function TraceDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; runId: string }>;
  searchParams: Promise<{
    list?: string | string[];
    chrome?: string | string[];
  }>;
}) {
  const [{ projectId, runId }, { list, chrome: chromeParam }] =
    await Promise.all([params, searchParams]);
  // PROTOTYPE (?chrome=): small-screen density study; A starts the trace nav
  // on its collapsed rail so the call detail takes the width. Remove with the
  // prototype.
  const chrome = parseChromeParam(chromeParam);
  // The switcher stays up for any chrome value, including "0" (Original).
  const chromeParamPresent = chromeParam != null;
  let error: string | null = null;

  const listParam = Array.isArray(list) ? list[0] : list;
  // A link out of the trace list names the list, so its neighbours can be
  // looked up alongside the detail fetch. Without one the list follows from
  // the trace itself. The lookup never rejects (it returns null ids on
  // failure) and is only awaited below the early-return guards, so the error
  // path doesn't wait on it.
  const namedAdjacentPromise =
    listParam == null
      ? null
      : getAdjacentTraces(runId, projectId, resolveTraceList(listParam, null));
  const trace = await getTraceDetailCached(runId, projectId).catch(
    (e: unknown): TraceDetail | null => {
      error = e instanceof Error ? e.message : "Failed to fetch trace details";
      return null;
    },
  );

  if (!trace) {
    // The catch handler above assigns `error` whenever it returns null.
    return (
      <div className="mx-auto max-w-6xl px-6 py-10">
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-[13px] text-destructive">
          <p className="font-medium">Error</p>
          <p>{error ?? "Failed to fetch trace details"}</p>
        </div>
      </div>
    );
  }

  const listQuery = resolveTraceList(listParam, trace.run.task_id);
  const adjacent = await (namedAdjacentPromise ??
    getAdjacentTraces(runId, projectId, listQuery));
  const neighbourHref = (id: string | null) =>
    id ? traceHref(projectId, id, listQuery) : null;

  return (
    // Fill the shell's <main> exactly instead of recomputing viewport math:
    // a calc that guesses the chrome height over/undershoots and makes main
    // scroll even when the content fits.
    <div className="flex h-full flex-col overflow-hidden">
      {trace.run.task_run_id && (
        <Link
          href={`/project/${projectId}/runs/task/${trace.run.task_run_id}`}
          className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-4 py-1.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Part of agent task run
          <span className="font-mono text-foreground">
            {trace.run.task_id ? taskName(trace.run.task_id) : trace.run.task_run_id.slice(0, 12)}
          </span>
        </Link>
      )}
      <Suspense>
        <UrlSelectionProvider runId={runId} projectId={projectId}>
          <TraceWorkspacePage
            run={trace}
            backHref={traceListHref(projectId, listQuery)}
            backLabel={traceListLabel(listQuery)}
            prevHref={neighbourHref(adjacent.prev_id)}
            nextHref={neighbourHref(adjacent.next_id)}
            prototypeNavCollapsed={chrome === "A"}
          />
        </UrlSelectionProvider>
      </Suspense>
      {chromeParamPresent && (
        <Suspense>
          <PrototypeChromeSwitcher />
        </Suspense>
      )}
    </div>
  );
}
