"use client";

const DURATION_PRESETS = [
  { label: "Any", min: undefined, max: undefined },
  { label: "< 1s", min: undefined, max: 1000 },
  { label: "1s - 10s", min: 1000, max: 10000 },
  { label: "10s - 60s", min: 10000, max: 60000 },
  { label: "> 60s", min: 60000, max: undefined },
];

/**
 * TraceFilterControls - Advanced filtering UI for the shared trace explorer.
 *
 * Provides controls for:
 * - Time range presets (1h, 24h, 7d, 30d, all)
 * - Environment selection
 * - Tag multi-select
 * - Session ID search
 * - Duration range slider
 */

import { useEffect, useEffectEvent, useState } from "react";
import { X, Search, ChevronUpIcon, ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import {
  TraceFilters,
  FilterActions,
  TimePreset,
  SpanPredicate,
  hasActiveFilters,
  nextPredicateId,
} from "@/hooks/use-filters";
import {
  TraceProjectSelect,
  TraceTaskSelect,
  TraceModelMultiSelect,
  TraceMetricFilter,
  TraceProviderMultiSelect,
} from "./trace-select-filters";
import { fetchSpanFieldFacets, type SpanFieldFacets, type TraceFilterOptions } from "@/lib/traces-api";
import type { RunLabelFacets } from "@/lib/agent-task-api";

// One definition, in the API layer that produces the options — a local twin
// here would drift from the fetcher's shape.
export type { TraceFilterOptions };
type FilterOptions = TraceFilterOptions;

interface FilterControlsProps {
  projectId: string;
  filters: TraceFilters;
  actions: FilterActions;
  /** Run-label options for the Labels section; null hides it. */
  labelFacets?: RunLabelFacets | null;
  availableEnvironments?: string[];
  availableTags?: string[];
  filterOptions?: FilterOptions;
}

type SpanFieldsState =
  | { projectId: string; kind: "loading" | "error" }
  | { projectId: string; kind: "ready"; facets: SpanFieldFacets };

/**
 * Time preset options with labels.
 */
const TIME_PRESETS: { value: TimePreset; label: string }[] = [
  { value: "1h", label: "Last 1 hour" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "all", label: "All time" },
];

/**
 * Format duration for display.
 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

/**
 * Tag input component for multi-select tags.
 */
function TagInput({
  tags,
  availableTags,
  onAddTag,
  onRemoveTag,
  hideLabel = false,
}: {
  tags: string[];
  availableTags?: string[];
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  hideLabel?: boolean;
}) {
  const [input, setInput] = useState("");
  const [showSuggestions, setShowSuggestions] = useState(false);

  const tagSet = new Set(tags);
  // Filter available tags that aren't already selected
  const suggestions = availableTags
    ? availableTags.filter((tag) => !tagSet.has(tag))
    : [];

  const handleAdd = (tag: string) => {
    const trimmed = tag.trim();
    if (trimmed && !tagSet.has(trimmed)) {
      onAddTag(trimmed);
      setInput("");
      setShowSuggestions(false);
    }
  };

  return (
    <div className={hideLabel ? "" : "space-y-2"}>
      {!hideLabel && (
        <Label className="text-xs uppercase tracking-wide text-muted-foreground">
          Tags
        </Label>
      )}
      <div className="flex flex-wrap gap-2">
        {tags.map((tag) => (
          <Badge key={tag} variant="secondary" className="gap-1">
            {tag}
            <button type="button"
              aria-label={`Remove tag ${tag}`}
              onClick={() => onRemoveTag(tag)}
              className="ml-1 hover:text-destructive"
            >
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ))}
      </div>

      <div className="relative">
        <Input
          placeholder="Add tags..."
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            setShowSuggestions(true);
          }}
          onFocus={() => setShowSuggestions(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && input.trim()) {
              e.preventDefault();
              handleAdd(input.trim());
            }
          }}
        />

        {showSuggestions && suggestions.length > 0 && (
          <div className="absolute z-10 mt-1 w-full rounded-md border bg-popover p-1 shadow-md">
            {suggestions.slice(0, 10).map((suggestion) => (
              <button type="button"
                key={suggestion}
                onClick={() => handleAdd(suggestion)}
                className="w-full rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
              >
                {suggestion}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Duration range slider component.
 */
function DurationRange({
  min,
  max,
  onChange,
  hideLabel = false,
}: {
  min: number | undefined;
  max: number | undefined;
  onChange: (min?: number, max?: number) => void;
  hideLabel?: boolean;
}) {
  const activePreset = DURATION_PRESETS.find(
    (p) => p.min === min && p.max === max
  );

  return (
    <div className={hideLabel ? "" : "space-y-2"}>
      {!hideLabel && (
        <Label className="text-xs uppercase tracking-wide text-muted-foreground">
          Duration
        </Label>
      )}
      <div className="flex flex-wrap gap-2">
        {DURATION_PRESETS.map((preset) => (
          <Badge
            key={preset.label}
            variant={
              activePreset?.label === preset.label ? "default" : "outline"
            }
            className="cursor-pointer"
            onClick={() => onChange(preset.min, preset.max)}
          >
            {preset.label}
          </Badge>
        ))}
      </div>

      {(min !== undefined || max !== undefined) && (
        <div className="text-sm text-muted-foreground">
          {min !== undefined && max !== undefined
            ? `${formatDuration(min)} - ${formatDuration(max)}`
            : min !== undefined
            ? `> ${formatDuration(min)}`
            : max !== undefined
            ? `< ${formatDuration(max)}`
            : "Any"}
        </div>
      )}
    </div>
  );
}

function FilterSection({ id, label, expanded, onToggle, children }: {
  id: string;
  label: string;
  expanded: string[];
  onToggle: (value: string) => void;
  children: React.ReactNode;
}) {
  const isOpen = expanded.includes(id);
  return (
    <div className="border-b">
      <button type="button"
        onClick={() => onToggle(id)}
        className="w-full flex items-center justify-between py-2 text-xs font-medium hover:underline"
      >
        <span>{label}</span>
        {isOpen ? <ChevronUpIcon className="h-4 w-4" /> : <ChevronDownIcon className="h-4 w-4" />}
      </button>
      {isOpen && <div className="pb-3">{children}</div>}
    </div>
  );
}

// Debounced search input for filter sidebar
function SearchFilter({
  value,
  onChange,
}: {
  value?: string;
  onChange: (value: string | undefined) => void;
}) {
  const [input, setInput] = useState(value || "");

  // `onChange` (parent's setSearch) changes identity on every parent render.
  // Wrap it in an effect event so the debounce timer only depends on `input`
  // and isn't reset each time the parent redraws.
  const onChangeEvent = useEffectEvent((next: string | undefined) => {
    if (next !== (value || undefined)) onChange(next);
  });

  useEffect(() => {
    const id = setTimeout(() => {
      onChangeEvent(input.trim() || undefined);
    }, 300);
    return () => clearTimeout(id);
  }, [input]);

  return (
    <div className="space-y-2">
      <Label className="text-xs uppercase tracking-wide text-muted-foreground">
        Search
      </Label>
      <div className="relative">
        <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input
          placeholder="Run ID or external ID..."
          value={input}
          onChange={(e) => setInput(e.target.value)}
          className="pl-8"
        />
      </div>
    </div>
  );
}

const ATTRIBUTE_OPS: { value: string; label: string }[] = [
  { value: "eq", label: "=" },
  { value: "neq", label: "≠" },
  { value: "contains", label: "contains" },
  { value: "not_contains", label: "not contains" },
  { value: "starts_with", label: "starts with" },
  { value: "ends_with", label: "ends with" },
  { value: "gt", label: ">" },
  { value: "gte", label: "≥" },
  { value: "lt", label: "<" },
  { value: "lte", label: "≤" },
  { value: "exists", label: "exists" },
  { value: "not_exists", label: "not exists" },
];

/** Attribute predicate rows: free-text key / op select / value. */
function AttributePredicates({
  predicates,
  onChange,
}: {
  predicates: SpanPredicate[];
  onChange: (next: SpanPredicate[]) => void;
}) {
  const update = (index: number, patch: Partial<SpanPredicate>) =>
    onChange(predicates.map((p, i) => (i === index ? { ...p, ...patch } : p)));

  return (
    <div className="space-y-2">
      {predicates.map((predicate, index) => {
        const op = predicate.op || "eq";
        const needsValue = op !== "exists" && op !== "not_exists";
        return (
          <div key={predicate.id} className="flex items-center gap-1">
            <Input
              aria-label={`Attribute key ${index + 1}`}
              placeholder="attribute key"
              className="h-8 flex-1 text-xs"
              value={predicate.field.replace(/^attribute:/, "")}
              onChange={(e) =>
                update(index, { field: `attribute:${e.target.value}` })
              }
            />
            <Select
              value={op}
              onValueChange={(value) => update(index, { op: value })}
            >
              <SelectTrigger className="h-8 w-[110px] text-xs" aria-label={`Operator ${index + 1}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ATTRIBUTE_OPS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {needsValue && (
              <Input
                aria-label={`Attribute value ${index + 1}`}
                placeholder="value"
                className="h-8 w-24 text-xs"
                value={String(predicate.value ?? "")}
                onChange={(e) => {
                  const raw = e.target.value;
                  const numeric = ["gt", "gte", "lt", "lte"].includes(op);
                  update(index, {
                    value: numeric && raw !== "" && !Number.isNaN(Number(raw))
                      ? Number(raw)
                      : raw,
                  });
                }}
              />
            )}
            <button type="button"
              aria-label={`Remove attribute filter ${index + 1}`}
              onClick={() => onChange(predicates.filter((p) => p.id !== predicate.id))}
              className="text-muted-foreground hover:text-destructive"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full text-xs"
        disabled={predicates.length >= 16}
        onClick={() =>
          onChange([
            ...predicates,
            { id: nextPredicateId(), field: "attribute:", op: "eq", value: "" },
          ])
        }
      >
        + Add attribute filter
      </Button>
    </div>
  );
}

export function TraceFilterControls({
  projectId,
  filters,
  actions,
  availableEnvironments = ["default", "dev", "staging", "production"],
  availableTags,
  filterOptions,
  labelFacets = null,
}: FilterControlsProps) {
  const [expanded, setExpanded] = useState<string[]>(["time", "environment"]);
  const spanSearchOpen = expanded.includes("span-search");
  const [spanRequest, setSpanRequest] = useState<{ projectId: string; attempt: number } | null>(null);
  const [spanFields, setSpanFields] = useState<SpanFieldsState | null>(null);
  const currentSpanFields = spanFields?.projectId === projectId ? spanFields : null;
  const activeSpanAttempt =
    spanRequest?.projectId === projectId
      ? spanRequest.attempt
      : spanSearchOpen
        ? 1
        : 0;

  useEffect(() => {
    if (activeSpanAttempt === 0) return;
    const controller = new AbortController();
    setSpanFields({ projectId, kind: "loading" });
    fetchSpanFieldFacets(projectId, controller.signal).then((facets) => {
      if (controller.signal.aborted) return;
      setSpanFields(facets ? { projectId, kind: "ready", facets } : { projectId, kind: "error" });
    });
    return () => controller.abort();
  }, [projectId, activeSpanAttempt]);

  const toggleExpanded = (value: string) => {
    if (value === "span-search" && spanRequest?.projectId !== projectId) {
      setSpanRequest({ projectId, attempt: 1 });
    }
    setExpanded((prev) =>
      prev.includes(value)
        ? prev.filter((v) => v !== value)
        : [...prev, value]
    );
  };

  return (
    <div className="space-y-3">
      <SearchFilter value={filters.search} onChange={actions.setSearch} />

      <RunLabelsSection filters={filters} actions={actions} labelFacets={labelFacets} />

      <FilterSection id="span-search" label="Span Search" expanded={expanded} onToggle={toggleExpanded}>
        <div className="space-y-2">
          <Input
            placeholder="Search span names and attributes..."
            value={filters.span_text || ""}
            onChange={(e) =>
              actions.setSpanSearch({ span_text: e.target.value || undefined })
            }
            aria-label="Search span names and attributes"
          />
          <Select
            value={filters.service || "all"}
            onValueChange={(value) =>
              actions.setSpanSearch({ service: value === "all" ? undefined : value })
            }
          >
            <SelectTrigger aria-label="Filter by service">
              <SelectValue placeholder="Service">{filters.service || undefined}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All services</SelectItem>
              {currentSpanFields?.kind === "ready" && currentSpanFields.facets.services.map(({ value }) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={filters.operation || "all"}
            onValueChange={(value) =>
              actions.setSpanSearch({ operation: value === "all" ? undefined : value })
            }
          >
            <SelectTrigger aria-label="Filter by operation">
              <SelectValue placeholder="Operation">{filters.operation || undefined}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All operations</SelectItem>
              {currentSpanFields?.kind === "ready" && currentSpanFields.facets.operations.map(({ value }) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {(!currentSpanFields || currentSpanFields.kind === "loading") && (
            <p role="status" className="text-xs text-muted-foreground">Loading service and operation options…</p>
          )}
          {currentSpanFields?.kind === "error" && (
            <p className="text-xs text-muted-foreground">
              Could not load service and operation options.{' '}
              <button
                type="button"
                className="underline"
                onClick={() => setSpanRequest({ projectId, attempt: activeSpanAttempt + 1 })}
              >
                Retry
              </button>
            </p>
          )}
        </div>
      </FilterSection>

      <FilterSection id="attributes" label="Attributes" expanded={expanded} onToggle={toggleExpanded}>
        <AttributePredicates
          predicates={filters.span_predicates}
          onChange={actions.setSpanPredicates}
        />
      </FilterSection>

      <div className="space-y-1">
        <FilterSection id="time" label="Time Range" expanded={expanded} onToggle={toggleExpanded}>
          <Select
            value={filters.timePreset}
            onValueChange={(value) =>
              actions.setTimePreset(value as TimePreset)
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TIME_PRESETS.map((preset) => (
                <SelectItem key={preset.value} value={preset.value}>
                  {preset.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterSection>

        <FilterSection id="environment" label="Environment" expanded={expanded} onToggle={toggleExpanded}>
          <Select
            value={filters.environment || "all"}
            onValueChange={(value) =>
              actions.setEnvironment(value === "all" ? undefined : value)
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All environments</SelectItem>
              {availableEnvironments.map((env) => (
                <SelectItem key={env} value={env}>
                  {env}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterSection>

        <FilterSection id="project" label="Project" expanded={expanded} onToggle={toggleExpanded}>
          <TraceProjectSelect
            value={filters.project}
            onChange={actions.setProject}
            hideLabel={true}
            options={filterOptions?.projects}
          />
        </FilterSection>

        <FilterSection id="task" label="Task ID" expanded={expanded} onToggle={toggleExpanded}>
          <TraceTaskSelect
            value={filters.task_id}
            onChange={actions.setTaskId}
            hideLabel={true}
            options={filterOptions?.tasks}
          />
        </FilterSection>

        <FilterSection id="models" label="Models" expanded={expanded} onToggle={toggleExpanded}>
          <TraceModelMultiSelect
            models={filters.models}
            onAddModel={(model) => actions.setModels([...filters.models, model])}
            onRemoveModel={(model) => actions.setModels(filters.models.filter((m) => m !== model))}
            hideLabel={true}
            options={filterOptions?.models}
          />
        </FilterSection>

        <FilterSection id="providers" label="Hosts" expanded={expanded} onToggle={toggleExpanded}>
          <TraceProviderMultiSelect
            providers={filters.providers}
            onAddProvider={(provider) => actions.setProviders([...filters.providers, provider])}
            onRemoveProvider={(provider) =>
              actions.setProviders(filters.providers.filter((p) => p !== provider))
            }
            hideLabel={true}
            project={filters.project}
          />
        </FilterSection>

      <FilterSection id="metrics" label="Metrics" expanded={expanded} onToggle={toggleExpanded}>
          <TraceMetricFilter
            metricName={filters.metric_name}
            minScore={filters.min_score}
            maxScore={filters.max_score}
            onMetricChange={(name) =>
              actions.setMetricFilter(name || undefined, filters.min_score, filters.max_score)
            }
            onScoreRangeChange={(min, max) =>
              actions.setMetricFilter(filters.metric_name, min, max)
            }
            hideLabel={true}
            options={filterOptions?.metrics}
          />
        </FilterSection>

        <FilterSection id="tags" label="Tags" expanded={expanded} onToggle={toggleExpanded}>
          <TagInput
            tags={filters.tags}
            availableTags={availableTags}
            onAddTag={(tag) =>
              actions.setTags([...filters.tags, tag])
            }
            onRemoveTag={(tag) =>
              actions.setTags(filters.tags.filter((t) => t !== tag))
            }
            hideLabel={true}
          />
        </FilterSection>

        <FilterSection id="session" label="Session ID" expanded={expanded} onToggle={toggleExpanded}>
          <Input
            placeholder="Search by session ID..."
            value={filters.session_id || ""}
            onChange={(e) =>
              actions.setSessionId(e.target.value || undefined)
            }
          />
        </FilterSection>

        <FilterSection id="duration" label="Duration" expanded={expanded} onToggle={toggleExpanded}>
          <DurationRange
            min={filters.min_duration_ms}
            max={filters.max_duration_ms}
            onChange={actions.setDurationRange}
            hideLabel={true}
          />
        </FilterSection>
      </div>

      {/* Clear filters button */}
      {hasActiveFilters(filters) && (
        <Button type="button"
          variant="outline"
          size="sm"
          onClick={actions.clearAllFilters}
          className="w-full gap-1"
        >
          <X className="h-4 w-4" />
          Clear all filters
        </Button>
      )}
    </div>
  );
}


/**
 * Run labels on traces: one collapsible "Run labels" group hiding every
 * caller-defined dimension at once, with each dimension inside as a real
 * FilterSection (identical header, chevron, and hide/show behavior as
 * Models and Hosts). Checking a value writes `label=<key>:<id>` URL params
 * (OR within a key, AND across keys); a trace matches through its parent
 * run's batch. The group starts expanded and shows the total selected
 * count when collapsed, so an active filter is never hidden.
 */
function RunLabelsSection({
  filters,
  actions,
  labelFacets,
}: {
  filters: TraceFilters;
  actions: FilterActions;
  labelFacets: RunLabelFacets | null;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [groupOpen, setGroupOpen] = useState(true);
  if (!labelFacets || labelFacets.labels.length === 0) return null;

  const sectionId = (key: string) => `label:${key}`;
  const expandedIds = labelFacets.labels
    .map((facet) => sectionId(facet.key))
    .filter((id) => !collapsed.has(id));
  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleValue = (key: string, id: string) => {
    const current = filters.labels[key] ?? [];
    const next = { ...filters.labels };
    if (current.includes(id)) {
      const without = current.filter((x) => x !== id);
      if (without.length > 0) next[key] = without;
      else delete next[key];
    } else {
      next[key] = [...current, id];
    }
    actions.setLabels(next);
  };

  const totalSelected = Object.values(filters.labels).reduce(
    (sum, ids) => sum + ids.length,
    0,
  );
  const groupLabel =
    totalSelected > 0 ? `Run labels (${totalSelected})` : "Run labels";

  return (
    <FilterSection
      id="run-labels"
      label={groupLabel}
      expanded={groupOpen ? ["run-labels"] : []}
      onToggle={() => setGroupOpen((open) => !open)}
    >
      <div className="space-y-3">
        {labelFacets.labels.map((facet) => {
          const selectedCount = filters.labels[facet.key]?.length ?? 0;
          return (
            <FilterSection
              key={facet.key}
              id={sectionId(facet.key)}
              label={selectedCount > 0 ? `${facet.key} (${selectedCount})` : facet.key}
              expanded={expandedIds}
              onToggle={toggle}
            >
              {facet.values.map((value) => {
                const checked = (filters.labels[facet.key] ?? []).includes(value.id);
                return (
                  <button
                    key={value.id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    aria-label={`${facet.key} ${value.name}`}
                    onClick={() => toggleValue(facet.key, value.id)}
                    className="flex w-full cursor-pointer items-center gap-2 py-1 text-left text-xs hover:bg-accent"
                  >
                    <input type="checkbox" checked={checked} readOnly className="h-3.5 w-3.5" />
                    <span className="truncate">{value.name}</span>
                    <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                      {value.count}
                    </span>
                  </button>
                );
              })}
            </FilterSection>
          );
        })}
      </div>
    </FilterSection>
  );
}

