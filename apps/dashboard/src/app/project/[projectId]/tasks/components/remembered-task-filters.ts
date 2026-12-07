import type { ViewTab } from "./task-list-shared";

/** The Main tab's cohort. Saved tabs keep theirs server-side. */
export type MainCohort = Pick<ViewTab, "model" | "effort" | "since" | "provider">;

/**
 * What the Tasks page remembers per project between visits: exactly the
 * filters the chips row shows and "Clear all" clears, plus the active tab.
 * The archived view is a different list with its own way back, so it is
 * not remembered.
 */
export interface RememberedTaskFilters {
  q: string;
  /** Comma-joined status keys, as in `?status=`; empty = all. */
  status: string;
  /** Active saved tab id; null = Main. */
  view: string | null;
  main: MainCohort;
}

const storageKey = (projectId: string) => `apo:task-filters:${projectId}`;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

export function loadRememberedTaskFilters(
  projectId: string,
): RememberedTaskFilters | null {
  try {
    const raw = localStorage.getItem(storageKey(projectId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const stored = parsed as Record<string, unknown>;
    const main = (
      typeof stored.main === "object" && stored.main !== null ? stored.main : {}
    ) as Record<string, unknown>;
    return {
      q: text(stored.q),
      status: text(stored.status),
      view: textOrNull(stored.view),
      main: {
        model: textOrNull(main.model),
        effort: textOrNull(main.effort),
        since: textOrNull(main.since),
        provider: textOrNull(main.provider),
      },
    };
  } catch {
    // Unavailable storage or a corrupt payload: nothing remembered.
    return null;
  }
}

export function saveRememberedTaskFilters(
  projectId: string,
  filters: RememberedTaskFilters,
): void {
  const { q, status, view, main } = filters;
  const empty =
    !q && !status && !view && !main.model && !main.effort && !main.since && !main.provider;
  try {
    // Nothing set: drop the key, so visiting a page leaves no orphan behind.
    if (empty) localStorage.removeItem(storageKey(projectId));
    else localStorage.setItem(storageKey(projectId), JSON.stringify(filters));
  } catch {
    // Quota exceeded / private mode: the filters live for this visit only.
  }
}
