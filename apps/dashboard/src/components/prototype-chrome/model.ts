// PROTOTYPE (?chrome=): throwaway, remove when the question is answered.
// Small-screen density study: on a ~1280px laptop the actual content (checks,
// trace payload) starts ~430px into the viewport because app chrome and the
// run-header stack take the rest. These variants disagree about where the
// pixels should go. See prototype-chrome-notes.md next to the run detail page.

export const CHROME_VARIANTS = ["A", "B", "C"] as const;

export type ChromeVariant = (typeof CHROME_VARIANTS)[number];

// The switcher's cycle: "0" renders the stock UI while keeping the bar
// visible, so Original sits in the same flip-through as the variants.
export const CHROME_CYCLE = ["0", "A", "B", "C"] as const;

export type ChromeCycleKey = (typeof CHROME_CYCLE)[number];

export const CHROME_VARIANT_INFO: Record<ChromeCycleKey, { name: string }> = {
  "0": { name: "Original" },
  A: { name: "Slim Chrome" },
  B: { name: "Takeover" },
  C: { name: "Context Row" },
};

export function parseChromeParam(
  value: string | string[] | undefined | null,
): ChromeVariant | null {
  // Dev only, same policy as the suite-health prototype route: a crafted
  // ?chrome= link must not render prototype chrome on a production build.
  if (process.env.NODE_ENV === "production") return null;
  const v = Array.isArray(value) ? value[0] : value;
  return v === "A" || v === "B" || v === "C" ? v : null;
}
