"use client";

// PROTOTYPE (?chrome=): throwaway, remove with the chrome prototype.

import { useCallback, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useSidebar } from "@/components/ui/sidebar";
import {
  CHROME_CYCLE,
  CHROME_VARIANT_INFO,
  parseChromeParam,
  type ChromeCycleKey,
} from "./model";

const VARIANT_CSS = `
/* A · Slim Chrome: the shell's breadcrumb bar shrinks 56px -> 36px. */
[data-proto-chrome="A"] header.h-14{height:2.25rem}

/* B · Takeover: global chrome hides and the page fills the whole viewport.
   The provider wrapper carries inline top/height, so those need !important;
   the fixed sidebar and the inset's inner column use the calc-height class. */
[data-proto-chrome="B"] nav.sticky.top-0{display:none}
[data-proto-chrome="B"] footer.fixed{display:none}
[data-proto-chrome="B"] header.h-14{display:none}
[data-proto-chrome="B"] [style*="--sidebar-width"]{top:0!important;height:100svh!important}
[data-proto-chrome="B"] .top-14{top:0!important}
[data-proto-chrome="B"] .h-\\[calc\\(100svh_-_3\\.5rem_-_var\\(--status-bar-h\\)\\)\\]{height:100svh!important}

/* Any variant: the tab body's px-6 py-5 densifies to match. */
[data-proto-chrome] .px-6.py-5{padding:0.625rem 1rem}

/* C · Context Row: the sticky row owns the tabs, so the stock strip hides;
   trace chrome (nav toolbar + detail header paddings) compresses too. */
[data-proto-chrome="C"] .overflow-x-auto.border-t{display:none}
[data-proto-chrome="C"] .p-3.space-y-2{padding:0.375rem 0.75rem}
`;

export function PrototypeChromeSwitcher() {
  const searchParams = useSearchParams();
  const router = useRouter();
  // Any chrome param keeps the bar up; "0" (or an unknown value) is the
  // Original position so stock stays one flip away instead of an exit.
  const raw = searchParams.get("chrome");
  const cycleKey: ChromeCycleKey = (CHROME_CYCLE as readonly string[]).includes(raw ?? "")
    ? (raw as ChromeCycleKey)
    : "0";
  const variant = parseChromeParam(raw);
  const { setOpen } = useSidebar();

  useEffect(() => {
    const root = document.documentElement;
    if (variant) root.dataset.protoChrome = variant;
    else delete root.dataset.protoChrome;
    return () => {
      delete root.dataset.protoChrome;
    };
  }, [variant]);

  useEffect(() => {
    const style = document.createElement("style");
    style.id = "prototype-chrome-style";
    style.textContent = VARIANT_CSS;
    document.head.append(style);
    return () => {
      document.getElementById("prototype-chrome-style")?.remove();
    };
  }, []);

  // A and B want the sidebar on its icon rail while active; leaving the
  // prototype (or switching to C) restores the expanded state.
  useEffect(() => {
    if (variant !== "A" && variant !== "B") return;
    setOpen(false);
    return () => setOpen(true);
  }, [variant, setOpen]);

  const setVariant = useCallback((next: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("chrome", next);
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  const exitPrototype = useCallback(() => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("chrome");
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  // Latest-ref so the key handler binds once; the flip itself changes
  // searchParams, which would otherwise re-subscribe it on every variant.
  const keyStateRef = useRef({ raw, cycleKey, setVariant });
  useEffect(() => {
    keyStateRef.current = { raw, cycleKey, setVariant };
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { raw, cycleKey, setVariant } = keyStateRef.current;
      if (raw === null) return;
      const el = event.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.isContentEditable)
      ) {
        return;
      }
      const i = CHROME_CYCLE.indexOf(cycleKey);
      if (event.key === "ArrowRight") {
        setVariant(CHROME_CYCLE[(i + 1) % CHROME_CYCLE.length]);
      } else if (event.key === "ArrowLeft") {
        setVariant(
          CHROME_CYCLE[(i - 1 + CHROME_CYCLE.length) % CHROME_CYCLE.length],
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (process.env.NODE_ENV === "production") return null;
  if (raw === null) return null;

  const i = CHROME_CYCLE.indexOf(cycleKey);
  const prev = CHROME_CYCLE[(i - 1 + CHROME_CYCLE.length) % CHROME_CYCLE.length];
  const next = CHROME_CYCLE[(i + 1) % CHROME_CYCLE.length];

  return (
    <div className="fixed bottom-5 left-1/2 z-[100] flex -translate-x-1/2 items-center gap-0.5 border border-border bg-popover px-1 py-1 shadow-lg">
      <button
        type="button"
        aria-label={`Previous variant (${prev})`}
        onClick={() => setVariant(prev)}
        className="flex size-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronLeft className="size-4" />
      </button>
      <span className="px-2 font-mono text-xs whitespace-nowrap">
        {cycleKey} · {CHROME_VARIANT_INFO[cycleKey].name}
      </span>
      <button
        type="button"
        aria-label={`Next variant (${next})`}
        onClick={() => setVariant(next)}
        className="flex size-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronRight className="size-4" />
      </button>
      <span className="mx-0.5 h-4 w-px bg-border" />
      <button
        type="button"
        aria-label="Exit prototype back to stock UI"
        onClick={exitPrototype}
        className="flex size-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
