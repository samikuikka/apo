"use client";

import { useSearchParams } from "next/navigation";
import { traceListQuery } from "@/lib/trace-list-context";

/** On the trace list page: the list as its URL has it, for links into a trace. */
export function useTraceListQuery(): string {
  return traceListQuery(useSearchParams());
}
