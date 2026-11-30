"use client";

// PROTOTYPE (?chrome=): throwaway, remove with the chrome prototype.

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { useUrlParam } from "@/hooks/use-url-state";
import { TraceHomeLink } from "@/components/trace-detail";
import { DeleteRunButton } from "@/components/runs/DeleteRunButton";
import type { ChromeVariant } from "@/components/prototype-chrome/model";

export interface ChromeRunHeaderProps {
  projectId: string;
  /** Full run id; the delete target is an exact primary-key lookup. */
  runId: string;
  runShortId: string;
  batchShortId: string;
  taskId: string;
  runsHref: string;
  batchHref: string;
  taskHref: string;
  statusLabel: string;
  statusTextClass: string;
  statusDotClass: string;
  isRunning: boolean;
  checksPassed: number;
  checksErrored: number;
  checksTotal: number;
  durationText: string;
  costText: string;
  tokensText: string | null;
  modelText: string | null;
  traceRunId: string | null;
  canDeleteRuns: boolean;
}

export function PrototypeChromeRunHeader({
  variant,
  ...props
}: ChromeRunHeaderProps & { variant: ChromeVariant }) {
  if (variant === "B") return <ChromeHeaderB {...props} />;
  if (variant === "C") return <ChromeHeaderC {...props} />;
  return <ChromeHeaderA {...props} />;
}

function passRate(props: ChromeRunHeaderProps) {
  if (props.checksTotal === 0) return null;
  return Math.round((props.checksPassed / props.checksTotal) * 100);
}

function MiniOutcomeBar({
  passed,
  failed,
  errored,
  total,
  className,
}: {
  passed: number;
  failed: number;
  errored: number;
  total: number;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-1 overflow-hidden rounded-full bg-border",
        className,
      )}
    >
      {passed > 0 && (
        <span className="h-full bg-success" style={{ width: `${(passed / total) * 100}%` }} />
      )}
      {failed > 0 && (
        <span className="h-full bg-destructive" style={{ width: `${(failed / total) * 100}%` }} />
      )}
      {errored > 0 && (
        <span className="h-full bg-warning" style={{ width: `${(errored / total) * 100}%` }} />
      )}
    </span>
  );
}

function StatusPill({
  label,
  textClass,
  dotClass,
  tiny,
}: {
  label: string;
  textClass: string;
  dotClass: string;
  tiny?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border border-border bg-card font-medium uppercase tracking-wide",
        textClass,
        tiny ? "px-1.5 py-px text-[10px]" : "px-2 py-0.5 text-[11px]",
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", dotClass)} />
      {label}
    </span>
  );
}

function InlineFacts({ props }: { props: ChromeRunHeaderProps }) {
  const facts = [props.modelText, props.durationText, props.costText, props.tokensText]
    .filter((f): f is string => Boolean(f))
    .join(" · ");
  if (!facts) return null;
  return (
    <span className="truncate font-mono text-[11px] text-muted-foreground" title={facts}>
      {facts}
    </span>
  );
}

function CompactLinks({ props, className }: { props: ChromeRunHeaderProps; className?: string }) {
  return (
    <div className={cn("flex items-center gap-1.5", className)}>
      <Link
        href={props.taskHref}
        className="inline-flex h-7 items-center border border-border bg-card px-2 text-[11px] text-foreground hover:bg-card/80"
      >
        Task
      </Link>
      <Link
        href={props.batchHref}
        className="inline-flex h-7 items-center border border-border bg-card px-2 text-[11px] text-foreground hover:bg-card/80"
      >
        Run
      </Link>
      {props.traceRunId && (
        <TraceHomeLink
          traceId={props.traceRunId}
          appearance="button"
          buttonSize="sm"
          className="h-7 px-2 text-[11px]"
        />
      )}
    </div>
  );
}

function ChromeHeaderA(props: ChromeRunHeaderProps) {
  const failed = props.checksTotal - props.checksPassed - props.checksErrored;
  const rate = passRate(props);
  return (
    <div>
      <div className="flex items-center gap-1.5 px-4 pt-1.5 text-[11px] text-muted-foreground">
        <Link href={props.runsHref} className="hover:text-foreground">
          Runs
        </Link>
        <span className="text-muted-foreground/50">›</span>
        <Link href={props.batchHref} className="font-mono hover:text-foreground">
          {props.batchShortId}
        </Link>
        <span className="text-muted-foreground/50">›</span>
        <Link href={props.taskHref} className="truncate hover:text-foreground">
          {props.taskId}
        </Link>
        <span className="text-muted-foreground/50">›</span>
        <span className="font-mono text-foreground">{props.runShortId}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-1.5 pt-1">
        <StatusPill
          label={props.statusLabel}
          textClass={props.statusTextClass}
          dotClass={props.statusDotClass}
        />
        <h1 className="text-[15px] font-semibold tracking-tight">{props.taskId}</h1>
        <InlineFacts props={props} />
        <div className="ml-auto flex items-center gap-1.5">
          <CompactLinks props={props} />
          {!props.isRunning && (
            <DeleteRunButton
              target={{ kind: "task-run", taskRunId: props.runId }}
              canDelete={props.canDeleteRuns}
              redirectTo={props.batchHref}
              appearance="button"
            />
          )}
        </div>
      </div>
      {props.checksTotal > 0 && (
        <div className="flex items-center gap-3 border-t border-border px-4 py-1.5">
          <span className="font-mono text-[15px] leading-none tabular-nums">
            {rate}%
          </span>
          <MiniOutcomeBar
            passed={props.checksPassed}
            failed={failed}
            errored={props.checksErrored}
            total={props.checksTotal}
            className="w-40"
          />
          <span className="text-[11px] text-muted-foreground">
            <span className="font-mono text-foreground">{props.checksPassed}</span> passed
            {failed > 0 && (
              <>
                {" · "}
                <span className="font-mono text-destructive">{failed}</span> failed
              </>
            )}
            {props.checksErrored > 0 && (
              <>
                {" · "}
                <span className="font-mono text-warning">{props.checksErrored}</span> errored
              </>
            )}
            {" · "}
            <span className="font-mono text-foreground">{props.checksTotal}</span> checks
          </span>
        </div>
      )}
    </div>
  );
}

function ChromeHeaderB(props: ChromeRunHeaderProps) {
  const rate = passRate(props);
  return (
    <div className="sticky top-0 z-40 flex h-8 shrink-0 items-center gap-2 bg-background px-3">
      <Link
        href={props.runsHref}
        aria-label="Back to runs"
        className="flex h-6 items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3" />
        Runs
      </Link>
      <span className="font-mono text-[11px] text-muted-foreground">{props.runShortId}</span>
      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", props.statusDotClass)} />
      <span className="truncate text-[12px] font-medium">{props.taskId}</span>
      <InlineFacts props={props} />
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {rate !== null && (
          <span className="font-mono text-[12px] tabular-nums">{rate}%</span>
        )}
        {props.traceRunId && (
          <TraceHomeLink
            traceId={props.traceRunId}
            appearance="button"
            buttonSize="sm"
            className="h-6 px-1.5 text-[11px]"
          />
        )}
      </div>
    </div>
  );
}

function ChromeHeaderC(props: ChromeRunHeaderProps) {
  // The tab state is the same ?tab= param the stock strip drives, so links
  // and the stock body stay in sync with this row.
  const [tabParam, setTabParam] = useUrlParam("tab");
  const tab = tabParam === "transcript" || tabParam === "deliverables" ? tabParam : "checks";
  const failed = props.checksTotal - props.checksPassed - props.checksErrored;
  const rate = passRate(props);

  const tabs: { id: "checks" | "transcript" | "deliverables"; label: string; count?: number }[] = [
    { id: "checks", label: "Checks", count: props.checksTotal },
    { id: "transcript", label: "Conversation" },
    { id: "deliverables", label: "Deliverables" },
  ];

  return (
    <div className="sticky top-0 z-40 bg-background">
      <div className="flex h-10 items-center gap-2 px-3">
        <Link
          href={props.runsHref}
          aria-label="Back to runs"
          className="flex h-7 items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-3" />
          Runs
        </Link>
        <h1 className="shrink-0 text-[13px] font-semibold tracking-tight">{props.taskId}</h1>
        <StatusPill
          label={props.statusLabel}
          textClass={props.statusTextClass}
          dotClass={props.statusDotClass}
          tiny
        />
        {rate !== null && (
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="font-mono text-[12px] tabular-nums">{rate}%</span>
            <MiniOutcomeBar
              passed={props.checksPassed}
              failed={failed}
              errored={props.checksErrored}
              total={props.checksTotal}
              className="w-16"
            />
          </span>
        )}
        <InlineFacts props={props} />
        <div className="ml-auto flex h-full shrink-0 items-stretch">
          {tabs.map((t) => {
            const active = tab === t.id;
            return (
              <button
                type="button"
                key={t.id}
                onClick={() => setTabParam(t.id)}
                className={cn(
                  "relative inline-flex items-center gap-1 px-2.5 text-[12px] font-medium",
                  active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t.label}
                {typeof t.count === "number" && (
                  <span className="bg-foreground/10 px-1 font-mono text-[10px] tabular-nums">
                    {t.count}
                  </span>
                )}
                {active && <span className="absolute inset-x-1.5 bottom-0 h-px bg-foreground" />}
              </button>
            );
          })}
          {props.traceRunId && (
            <TraceHomeLink
              traceId={props.traceRunId}
              label="Trace"
              appearance="tab"
              className="px-2.5 text-[12px]"
            />
          )}
        </div>
      </div>
    </div>
  );
}
