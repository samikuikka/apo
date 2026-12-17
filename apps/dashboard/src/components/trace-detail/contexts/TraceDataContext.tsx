"use client";

/**
 * TraceDataContext - Manages trace data for the shared trace detail surface.
 *
 * The run-named exports remain as compatibility aliases while the dashboard
 * shifts toward a trace-first public API.
 */

import { createContext, use, useMemo, useCallback, useRef, useState, ReactNode } from "react";
import { computeCumulativeMetrics, type CumulativeMetrics } from "@/lib/cumulative-metrics";
import type { GenerationRates, ServingIdentity } from "@/lib/serving-types";

export interface TraceMetric {
  metric_name: string;
  metric_type: "quality" | "aggregate";
  score: number;
  reasoning?: string;
  meta?: Record<string, unknown>;
  created_at: string;
}

export interface Trace {
  id: string;
  project: string;
  task_id?: string;
  scopeKey: string | null;
  version?: string;
  user_id?: string;
  session_id?: string | null;
  environment?: string;
  created_at: string;
  completed_at?: string;
  duration_ms?: number;
  call_count: number;
  bookmarked?: boolean;
  task_run_id?: string | null;
  // Run-level preview payloads and scalars the detail response carries.
  external_id?: string | null;
  tags?: string[];
  primary_model?: string | null;
  /** Preview of the trace-level input (mirrors the backend's projection). */
  input?: unknown;
  /** Preview of the trace-level output (mirrors the backend's projection). */
  output?: unknown;
}

export interface LoggedCall {
  id: string;
  step_index: number | null;
  step_name: string | null;
  model: string;
  /** Serving host as the emitter reported it (issue #307); null = not
   * reported. `route` is the finer-grained serving route (apo.llm.route). */
  provider?: string | null;
  route?: string | null;
  created_at: string;
  latency_ms?: number | null;
  cost?: number | null;
  /** Raw recorded payload — any JSON shape the projection captured. Helpers
   * in call-detail-utils / CallDetailTabs normalize it for rendering. */
  input: unknown;
  output: unknown;
  task_id: string | null;
  parent_call_id?: string | null;
  call_type?: string;
  level?: string;

  // Token counts
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;

  // Session and context
  session_id?: string | null;
  environment?: string;
  version?: string | null;
  tags?: string[];

  // Langfuse-inspired enhancements
  completion_start_time?: string | null;
  end_time?: string | null;
  observation_type?: string;
  /** Made by the evaluation harness (`apo.harness`: a simulated user, a
   * turn-done check), not by the agent under test. */
  harness?: boolean;
  status_message?: string | null;
  time_to_first_token_ms?: number | null;
  metadata?: Record<string, unknown> | null;

  // Prompt management
  prompt_id?: string | null;
  prompt_version?: number | null;

  // Cost: micro-USD int totals + per-call frozen storage.
  provided_cost?: number | null;
  cost_breakdown?: Record<string, number> | null;
  raw_usage?: Record<string, number> | null;
  matched_tier_id?: number | null;
  matched_tier_name?: string | null;
  cost_provenance?: "provided" | "computed" | null;

  // Model tracking
  provided_model_name?: string | null;
  internal_model_id?: number | null;

  // Tool details (for TOOL observation type)
  tool_name?: string | null;
  tool_parameters?: Record<string, unknown> | null;
  tool_result?: Record<string, unknown> | null;

  // Corrected output for diff view
  corrected_output?: string | null;

  // Observed serving identity (issue #307), as the observation detail API
  // carries it additively. Flat fields on every response; a nested
  // serving/rates object is the forward contract for when the backend
  // ships precomputed rate evidence on calls. All absent on old backends.
  instrumentation_provider?: string | null;
  api_provider?: string | null;
  serving_host?: string | null;
  requested_service_tier?: string | null;
  service_tier?: string | null;
  request_model?: string | null;
  response_model?: string | null;
  observed_model?: string | null;
  serving_evidence?: Record<string, { source: string; kind: string }> | null;
  /** "request" = one physical API request; "aggregate" = a multi-request
   * wrapper; null/absent = unknown. */
  request_accounting?: "request" | "aggregate" | "unknown" | null;
  /** Token scope for rate math: "text" excludes reasoning, "all_output"
   * includes it; null/absent = unknown. */
  output_token_scope?: "text" | "all_output" | null;
  /** Estimate quality from serving-qualified pricing (issue #307). */
  pricing_quality?: "reported" | "qualified" | "model_only" | "unpriced" | "ambiguous" | null;
  matched_serving?: Record<string, string | null> | null;
  serving?: ServingIdentity | null;
  rates?: GenerationRates | null;
}

export type TraceObservation = LoggedCall;

export interface TraceDetail {
  run: Trace;
  metrics: TraceMetric[];
  calls: LoggedCall[];
  /** Backend marker for `?slim=true` fetches: per-call input/output/tool
   * payloads were omitted — fetch them per call via
   * `getCallDetail` before rendering a call's payload. */
  slim_calls?: boolean;
}

export const GRAPH_DISABLED_THRESHOLD = 500;
export const SIMPLIFIED_TREE_THRESHOLD = 1000;

interface TraceDataContextValue {
  run: TraceDetail | null;
  isLoading: boolean;
  error: string | null;
  refreshRun?: () => void;
  cumulativeMetrics: Map<string, CumulativeMetrics>;
  prefetchedCalls: Set<string>;
  prefetchObservation: (callId: string) => void;
  isPrefetched: (callId: string) => boolean;
  callCount: number;
  isGraphDisabled: boolean;
  isSimplifiedTree: boolean;
}

const TraceDataContext = createContext<TraceDataContextValue | undefined>(undefined);

export function TraceDataProvider({
  children,
  run,
  isLoading,
  error,
  refreshRun,
}: {
  children: ReactNode;
  run: TraceDetail | null;
  isLoading: boolean;
  error: string | null;
  refreshRun?: () => void;
}) {
  const [prefetchedCalls, setPrefetchedCalls] = useState<Set<string>>(new Set());
  // Lazily populated by the memo below (which runs on first render) — avoids
  // allocating a Map on every render just to seed useRef.
  const callMapRef = useRef<Map<string, LoggedCall> | null>(null);

  const cumulativeMetrics = useMemo(
    () => (run ? computeCumulativeMetrics(run.calls) : new Map<string, CumulativeMetrics>()),
    [run],
  );

  const callCount = run?.calls.length ?? 0;
  const isGraphDisabled = callCount > GRAPH_DISABLED_THRESHOLD;
  const isSimplifiedTree = callCount > SIMPLIFIED_TREE_THRESHOLD;

  useMemo(() => {
    if (!run) {
      // Rebuilding the call lookup map as a memo side-channel when run changes.
      // react-doctor-disable-next-line react-doctor/no-ref-current-in-render
      callMapRef.current = new Map();
      return;
    }
    const map = new Map<string, LoggedCall>();
    for (const call of run.calls) {
      map.set(call.id, call);
    }
    // See above — derived map cache rebuilt only when run changes.
    // react-doctor-disable-next-line react-doctor/no-ref-current-in-render
    callMapRef.current = map;
  }, [run]);

  const prefetchObservation = useCallback((callId: string) => {
    setPrefetchedCalls((prev) => {
      if (prev.has(callId)) return prev;
      const next = new Set(prev);
      next.add(callId);
      return next;
    });
  }, []);

  const isPrefetched = useCallback((callId: string) => {
    return prefetchedCalls.has(callId);
  }, [prefetchedCalls]);

  const contextValue = useMemo(() => ({
    run,
    isLoading,
    error,
    refreshRun,
    cumulativeMetrics,
    prefetchedCalls,
    prefetchObservation,
    isPrefetched,
    callCount,
    isGraphDisabled,
    isSimplifiedTree,
  }), [run, isLoading, error, refreshRun, cumulativeMetrics, prefetchedCalls, prefetchObservation, isPrefetched, callCount, isGraphDisabled, isSimplifiedTree]);

  return (
    <TraceDataContext.Provider value={contextValue}>
      {children}
    </TraceDataContext.Provider>
  );
}

export function useTraceData(): TraceDataContextValue {
  const context = use(TraceDataContext);
  if (!context) {
    throw new Error("useTraceData must be used within TraceDataProvider");
  }
  return context;
}
