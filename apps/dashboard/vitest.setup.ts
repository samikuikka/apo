import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";

// Pages remember view state (filters, collapsed folders) in localStorage;
// one test's leftovers must not filter the next test's render.
afterEach(() => {
  try {
    localStorage.clear();
  } catch {}
});

globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// jsdom ships no matchMedia, and the sidebar's breakpoint hook reads it on
// mount — without this, rendering the dashboard shell throws.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}
