"use client";

import { useEffect, useRef, useState } from "react";
import type { FailureGroupingResult } from "@/lib/failure-grouping-api";
import {
  squarify,
  tileBorder,
  tileFill,
  tileLabelLayout,
  tileTier,
  TIER_COUNT_SIZE,
  TIER_NAME_SIZE,
} from "./treemap";
import type { Picked, Selection } from "./types";

const TILE_GAP = 8;
const NAME_CLAMP = ["line-clamp-1", "line-clamp-2", "line-clamp-3", "line-clamp-4"];

interface MapItem {
  key: string;
  label: string;
  description: string;
  count: number;
  share: number;
  rank: number;
  selection: Picked;
  unassigned?: boolean;
}

interface GroupMapProps {
  className: string;
  result: FailureGroupingResult;
  selection: Selection;
  onToggle: (next: Picked) => void;
}

export default function GroupMap({
  className,
  result,
  selection,
  onToggle,
}: GroupMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) setSize({ width: rect.width, height: rect.height });
    });
    observer.observe(element);
    // Occluded webviews starve ResizeObserver callbacks (they ride the
    // rendering loop, which a hidden pane throttles to zero). Seed the size
    // synchronously so the map renders even when the pane is not visible.
    const rect = element.getBoundingClientRect();
    setSize({ width: rect.width, height: rect.height });
    return () => observer.disconnect();
  }, []);

  const assigned = result.groups.reduce((sum, group) => sum + group.size, 0);
  const totalFailed = assigned + result.outliers.length;
  const items: MapItem[] = [
    ...result.groups.map((group, index) => ({
      key: `group-${index}`,
      label: group.name,
      description: group.description,
      count: group.size,
      share: totalFailed > 0 ? group.size / totalFailed : 0,
      rank: index,
      selection: { kind: "group", groupIndex: index } satisfies Picked,
    })),
    {
      key: "__unmatched",
      label: "Unmatched",
      description: "Runs no current mode explains.",
      count: result.outliers.length,
      share: totalFailed > 0 ? result.outliers.length / totalFailed : 0,
      rank: -1,
      selection: { kind: "unmatched" } satisfies Picked,
      unassigned: true,
    },
  ].filter((item) => item.count > 0);

  // Unassigned never takes more than a ninth of the assigned area; the count
  // shown on its tile stays the real one.
  const weights = items.map((item) =>
    item.unassigned ? Math.min(item.count, Math.max(1, assigned / 9)) : item.count,
  );

  const tiles = squarify(
    weights,
    TILE_GAP,
    TILE_GAP,
    Math.max(size.width - TILE_GAP * 2, 0),
    Math.max(size.height - TILE_GAP * 2, 0),
  );

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden ${className}`}
      style={{ height: "min(42vh, 480px)", minHeight: "256px" }}
    >
      {tiles.map((tileRect, index) => {
        const item = items[index];
        const tier = tileTier(tileRect.w, tileRect.h);
        const { nameLines, showCount, showShare, showDescription } = tileLabelLayout(
          item.label,
          tileRect.w,
          tileRect.h,
          tier,
        );
        const selected =
          selection?.kind === item.selection.kind
          && (item.selection.kind !== "group"
            || selection.kind !== "group"
            || selection.groupIndex === item.selection.groupIndex);
        const percent = `${Math.round(item.share * 100)}% of failures`;
        const big = tier === "large" || tier === "medium";
        return (
          <button
            key={item.key}
            type="button"
            aria-pressed={selected}
            aria-label={`${item.label}, ${item.count} ${item.count === 1 ? "run" : "runs"}`}
            title={`${item.label} · ${item.count} ${item.count === 1 ? "run" : "runs"} · ${percent}`}
            onClick={() => onToggle(item.selection)}
            style={{
              left: tileRect.x,
              top: tileRect.y,
              width: tileRect.w,
              height: tileRect.h,
              backgroundColor: item.unassigned
                ? selected
                  ? "color-mix(in oklab, var(--foreground) 25%, transparent)"
                  : "transparent"
                : tileFill(item.rank, selected ? "active" : big ? "big" : "small"),
              borderColor: item.unassigned
                ? undefined
                : selected || big
                  ? tileBorder(item.rank)
                  : undefined,
            }}
            className={`absolute overflow-hidden border text-left ${
              tier === "small" || tier === "tiny" ? "p-2" : "p-3"
            } ${item.unassigned ? "border-dashed border-border" : ""} ${
              selected ? "border-foreground" : !item.unassigned ? "hover:brightness-125" : ""
            }`}
          >
            <span className="flex h-full flex-col items-start gap-0.5">
              <span className={`${NAME_CLAMP[nameLines - 1]} font-semibold ${TIER_NAME_SIZE[tier]}`}>
                {item.label}
              </span>
              {showCount ? (
                <span className={`font-mono font-semibold leading-none tabular-nums ${TIER_COUNT_SIZE[tier]}`}>
                  {item.count}
                </span>
              ) : null}
              {showShare ? (
                <span className="text-xs text-muted-foreground">{percent}</span>
              ) : null}
              {showDescription ? (
                <span className="mt-auto line-clamp-2 text-xs text-muted-foreground">
                  {item.description}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
