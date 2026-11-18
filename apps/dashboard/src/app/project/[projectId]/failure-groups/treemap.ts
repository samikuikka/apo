// Squarified treemap layout and tile-tier label rules, ported from Langfuse's
// Topics treemap (their topic-treemap-layout.ts + TopicTreemap.tsx tiers) so
// tiles stay readable at small sizes instead of collapsing into empty boxes.

export type Tile = { x: number; y: number; w: number; h: number };

/** Squarified treemap (Bruls, Huizing, van Wijk), same shape as d3's treemapSquarify. */
export function squarify(values: number[], x: number, y: number, w: number, h: number): Tile[] {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0 || w <= 0 || h <= 0 || values.length === 0) return [];
  const scale = (w * h) / total;
  const areas = values.map((value) => value * scale);
  const tiles: Tile[] = [];
  let rest = [...areas];
  let cx = x;
  let cy = y;
  let cw = w;
  let ch = h;

  const worstRatio = (row: number[], edge: number) => {
    const thickness = row.reduce((sum, area) => sum + area, 0) / edge;
    return Math.max(
      ...row.map((area) =>
        Math.max((thickness * thickness) / area, area / (thickness * thickness)),
      ),
    );
  };

  while (rest.length > 0) {
    const edge = Math.min(cw, ch);
    let row = [rest[0]];
    let best = worstRatio(row, edge);
    let index = 1;
    while (index < rest.length) {
      const candidate = [...row, rest[index]];
      const worst = worstRatio(candidate, edge);
      if (worst <= best) {
        best = worst;
        row = candidate;
        index += 1;
      } else {
        break;
      }
    }
    rest = rest.slice(row.length);
    const thickness = row.reduce((sum, area) => sum + area, 0) / edge;
    if (cw >= ch) {
      let offset = cy;
      for (const area of row) {
        const itemHeight = area / thickness;
        tiles.push({ x: cx, y: offset, w: thickness, h: itemHeight });
        offset += itemHeight;
      }
      cx += thickness;
      cw -= thickness;
    } else {
      let offset = cx;
      for (const area of row) {
        const itemWidth = area / thickness;
        tiles.push({ x: offset, y: cy, w: itemWidth, h: thickness });
        offset += itemWidth;
      }
      cy += thickness;
      ch -= thickness;
    }
  }
  return tiles;
}

export type TileTier = "large" | "medium" | "small" | "tiny";

const TIER_MIN: Record<Exclude<TileTier, "tiny">, { w: number; h: number }> = {
  large: { w: 240, h: 160 },
  medium: { w: 112, h: 96 },
  small: { w: 40, h: 32 },
};

export function tileTier(width: number, height: number): TileTier {
  if (width >= TIER_MIN.large.w && height >= TIER_MIN.large.h) return "large";
  if (width >= TIER_MIN.medium.w && height >= TIER_MIN.medium.h) return "medium";
  if (width >= TIER_MIN.small.w && height >= TIER_MIN.small.h) return "small";
  return "tiny";
}

export const TIER_NAME_SIZE: Record<TileTier, string> = {
  large: "text-lg",
  medium: "text-sm",
  small: "text-xs",
  tiny: "text-[10px]",
};

export const TIER_COUNT_SIZE: Record<TileTier, string> = {
  large: "text-3xl",
  medium: "text-xl",
  small: "text-sm",
  tiny: "",
};

const PADDING_PX = { large: 24, medium: 24, small: 16, tiny: 4 } as const;
const NAME_LINE_PX = { large: 28, medium: 20, small: 16, tiny: 14 } as const;
const NAME_CHAR_PX = { large: 10, medium: 7.6, small: 6.8, tiny: 6.2 } as const;
const COUNT_PX = { large: 32, medium: 24, small: 18, tiny: 0 } as const;
const SHARE_LINE_PX = 16;
const SHARE_GAP_PX = 2;
/** Large tiles also carry the two-line description at their bottom. */
const DESCRIPTION_PX = 4 + 2 * 16;

/**
 * The name comes first: the count only shows when the full name still fits
 * above it, and the share caption only when it fits under the count
 * (Langfuse's rule, share reservation included). Returns how many lines the
 * name may clamp to, whether count and share render, and whether the
 * description block fits under everything else.
 */
export function tileLabelLayout(
  name: string,
  width: number,
  height: number,
  tier: TileTier,
): { nameLines: number; showCount: boolean; showShare: boolean; showDescription: boolean } {
  const contentWidth = Math.max(1, width - PADDING_PX[tier]);
  const lines = (reserved: number) =>
    Math.max(0, Math.floor((height - PADDING_PX[tier] - reserved) / NAME_LINE_PX[tier]));
  const perLine = Math.max(1, Math.floor(contentWidth / NAME_CHAR_PX[tier]));
  const needed = Math.ceil(name.length / perLine);
  const showShare = tier === "large";
  const showDescription = tier === "large";
  const sharePx = showShare ? SHARE_GAP_PX + SHARE_LINE_PX : 0;
  const footerPx = COUNT_PX[tier] + sharePx + (showDescription ? DESCRIPTION_PX : 0);
  const withCount = lines(footerPx);
  const countFits = tier !== "tiny" && needed <= withCount;
  const available = countFits ? withCount : lines(showDescription ? DESCRIPTION_PX : 0);
  return {
    showCount: countFits,
    showShare: countFits && showShare,
    showDescription:
      showDescription && (countFits ? true : available >= 1),
    nameLines: Math.min(4, Math.max(1, Math.min(needed, available))),
  };
}

/**
 * Category hues for groups, following Langfuse's treemap approach (three
 * low-chroma hues cycling by rank, lighter fill for smaller tiles, matching
 * swatches in the run list). Prototype-local: if this surface graduates,
 * add category tokens to docs/design.md instead of keeping raw hues here.
 */
const CATEGORY_HUES = [
  "oklch(0.62 0.12 285)",
  "oklch(0.62 0.11 175)",
  "oklch(0.68 0.12 70)",
] as const;

export function groupHue(rank: number): string {
  return CATEGORY_HUES[Math.max(0, rank) % CATEGORY_HUES.length];
}

export function tileFill(rank: number, variant: "big" | "small" | "active"): string {
  const pct = variant === "active" ? 38 : variant === "big" ? 22 : 14;
  return `color-mix(in oklab, ${groupHue(rank)} ${pct}%, transparent)`;
}

export function tileBorder(rank: number): string {
  return `color-mix(in oklab, ${groupHue(rank)} 55%, transparent)`;
}
