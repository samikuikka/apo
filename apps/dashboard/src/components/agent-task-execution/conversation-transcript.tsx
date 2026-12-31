"use client";

import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  Brain,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ExpandableJson } from "@/components/ExpandableJson";
import { VIRTUALIZE_THRESHOLD } from "@/components/expandable-json/utils";
import { Markdown } from "@/components/trace-detail/Markdown";
import { parseJsonPayload } from "@/components/trace-detail/message-content-utils";
import {
  FlatKeyValuePreview,
  getFlatKeyValueEntries,
} from "@/components/trace-detail/FlatKeyValuePreview";
import { TraceHomeLink } from "@/components/trace-detail";
import type { ChatMessage } from "@/lib/conversation-from-trace";
import { toTranscriptEntries, type TranscriptEntry } from "@/lib/transcript-entries";

interface ConversationTranscriptProps {
  /** Conversation messages derived from the linked trace. */
  conversation: ChatMessage[];
  /** Trace id, used to link out to the full viewer from the empty state. */
  traceRunId?: string | null;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * One line naming what a call did, `path: /a/b.docx` rather than the raw
 * `{"path":"/a/b.docx"}` — the values are what tell calls apart.
 */
function summarizeArguments(args: string): string {
  const parsed = tryParseJson(args);
  const entries = getFlatKeyValueEntries(parsed);
  let text = entries
    ? entries.map(([key, value]) => `${key}: ${String(value)}`).join("  ")
    : args;

  if (!entries && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const objectEntries = Object.entries(parsed);
    const scalarParts = objectEntries.flatMap(([key, value]) =>
      value === null || ["string", "number", "boolean"].includes(typeof value)
        ? [`${key}: ${String(value)}`]
        : [],
    );
    if (scalarParts.length > 0) {
      const nestedCount = objectEntries.length - scalarParts.length;
      text = `${scalarParts.join("  ")}${nestedCount > 0 ? ` +${nestedCount} more` : ""}`;
    }
  }

  return text.replace(/\s+/g, " ");
}

/**
 * A tool call's arguments the way the trace viewer's Formatted view shows
 * them: a few scalars as labelled rows with their values whole, anything
 * deeper as a fully open tree. Arguments are the call itself, so nothing is
 * elided behind a click.
 */
function ToolArguments({ args }: { args: string }) {
  const parsed = useMemo(() => tryParseJson(args), [args]);
  const entries = getFlatKeyValueEntries(parsed);
  if (entries) return <FlatKeyValuePreview entries={entries} />;
  if (typeof parsed === "string") return <PlainOutput text={parsed} />;
  return (
    <ExpandableJson
      data={parsed}
      initialDetail={fitsFullDetailBudget(parsed) ? "full" : "summary"}
    />
  );
}

/**
 * Full detail disables row virtualization because wrapped rows have variable
 * heights. Keep it below the same node budget the JSON viewer uses before it
 * virtualizes; larger calls still open, but with wide/deep branches collapsed.
 */
function fitsFullDetailBudget(value: unknown): boolean {
  const pending: unknown[] = [value];
  let visited = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    visited += 1;
    if (visited > VIRTUALIZE_THRESHOLD) return false;

    if (Array.isArray(current)) {
      for (const child of current) pending.push(child);
    } else if (current && typeof current === "object") {
      for (const child of Object.values(current)) pending.push(child);
    }
  }

  return true;
}

/** Tool output: a JSON payload as a tree, anything else (stdout, file text) verbatim. */
function ToolOutput({ output }: { output: string }) {
  const payload = useMemo(() => parseJsonPayload(output), [output]);
  if (payload !== null) return <ExpandableJson data={payload} />;
  return <PlainOutput text={output} />;
}

function PlainOutput({ text }: { text: string }) {
  return (
    <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap px-3 py-2.5 font-mono text-xs text-foreground/80 [overflow-wrap:anywhere]">
      {text}
    </pre>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [text]);

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center justify-center h-6 w-6 text-muted-foreground/40 hover:text-muted-foreground cursor-pointer transition-colors hover:bg-muted/50"
      title="Copy to clipboard"
      aria-label="Copy to clipboard"
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
    </button>
  );
}

/** A one-line row for the machinery around the conversation, closed on arrival. */
function Disclosure({
  icon: Icon,
  label,
  mono = false,
  summary,
  children,
}: {
  icon: LucideIcon;
  label: string;
  mono?: boolean;
  summary?: string;
  children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div className="border border-border/40 bg-muted/20">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/40"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
      >
        <ChevronRight
          className={cn("h-3.5 w-3.5 shrink-0 transition-transform", isOpen && "rotate-90")}
        />
        <Icon className="h-3.5 w-3.5 shrink-0" />
        <span className={cn("shrink-0 text-foreground/80", mono && "font-mono")}>{label}</span>
        {summary && !isOpen && (
          <span className={cn("min-w-0 flex-1 truncate", mono && "font-mono")}>{summary}</span>
        )}
      </button>
      {isOpen && <div className="border-t border-border/40 bg-background/30">{children}</div>}
    </div>
  );
}

function ToolRow({ entry }: { entry: Extract<TranscriptEntry, { kind: "tool" }> }) {
  const { name, args, output } = entry;
  return (
    <Disclosure
      icon={Wrench}
      label={name}
      mono
      summary={args ? summarizeArguments(args) : (output ?? "").slice(0, 200)}
    >
      {args && <ToolArguments args={args} />}
      {output !== null && (
        <div className={cn(args && "border-t border-border/40")}>
          <p className="px-3 pt-2 text-xs text-muted-foreground">Output</p>
          <ToolOutput output={output} />
        </div>
      )}
    </Disclosure>
  );
}

/**
 * A message's text. An agent answering with structured output sends its JSON
 * as plain text, which markdown flattens into one paragraph and actively
 * corrupts (`snake_case` keys turn to italics), so a payload gets the same
 * tree the tool rows use.
 *
 * Fully expanded, unlike those rows: a tool result is reference material you
 * drill into, but this is the answer itself, and the default policy would hide
 * every finding under `notes` behind a click.
 */
function MessageText({ text }: { text: string }) {
  const payload = useMemo(() => parseJsonPayload(text), [text]);
  if (payload !== null) return <ExpandableJson data={payload} initialDetail="full" />;
  return (
    <div className="min-w-0 max-w-full overflow-x-auto break-words text-sm text-foreground leading-relaxed">
      <Markdown>{text}</Markdown>
    </div>
  );
}

const ROLE_LABELS: Record<string, string> = { user: "User", assistant: "Assistant" };

function MessageBlock({ role, text }: { role: string; text: string }) {
  return (
    <div className={cn("px-3 py-2.5", role === "user" && "bg-muted/50")}>
      <div className="mb-1 flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          {ROLE_LABELS[role] ?? role}
        </span>
        <CopyButton text={text} />
      </div>
      <MessageText text={text} />
    </div>
  );
}

function EntryView({ entry }: { entry: TranscriptEntry }) {
  switch (entry.kind) {
    case "message":
      return <MessageBlock role={entry.role} text={entry.text} />;
    case "tool":
      return <ToolRow entry={entry} />;
    case "system":
      return (
        <Disclosure icon={FileText} label={entry.opening ? "System prompt" : "System message"}>
          <PlainOutput text={entry.text} />
        </Disclosure>
      );
    case "context":
      return (
        <Disclosure icon={FileText} label="Injected context">
          <PlainOutput text={entry.text} />
        </Disclosure>
      );
    case "thinking":
      return (
        <Disclosure icon={Brain} label="Thinking" summary={entry.text.slice(0, 200)}>
          <PlainOutput text={entry.text} />
        </Disclosure>
      );
  }
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function ConversationTranscript({
  conversation,
  traceRunId,
}: ConversationTranscriptProps) {
  const entries = useMemo(() => toTranscriptEntries(conversation), [conversation]);

  if (entries.length === 0) {
    return (
      <div className="border border-border/60 bg-card/70 px-4 py-8 text-center">
        <p className="text-sm text-muted-foreground">
          No conversation messages in this trace.
        </p>
        {traceRunId && (
          <div className="mt-3 flex justify-center">
            <TraceHomeLink
              traceId={traceRunId}
              label="View full trace"
              appearance="button"
              buttonVariant="outline"
              buttonSize="sm"
            />
          </div>
        )}
      </div>
    );
  }

  const messageCount = entries.filter((entry) => entry.kind === "message").length;
  const toolCount = entries.filter((entry) => entry.kind === "tool").length;

  return (
    <div className="border border-border/60 bg-card/70">
      <div className="flex min-h-[52px] items-center border-b border-border/40 px-4 py-2">
        <h2 className="text-sm font-medium text-foreground">Conversation History</h2>
        <span className="ml-2 text-xs text-muted-foreground">
          {countLabel(messageCount, "message")}
          {toolCount > 0 && ` · ${countLabel(toolCount, "tool call")}`}
        </span>
      </div>
      <div className="space-y-2 p-4">
        {entries.map((entry, idx) => (
          // The conversation is loaded once and never reordered.
          // eslint-disable-next-line react/no-array-index-key
          <EntryView key={idx} entry={entry} />
        ))}
      </div>
    </div>
  );
}
