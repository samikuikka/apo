# PROTOTYPE (?chrome=): where do the pixels go on a small screen

Question: on a ~1280x800 laptop, the actual content on apo's reading surfaces
(the checks list, a trace's call payload) starts ~430px into the viewport.
Global chrome plus per-page header stacks take the rest. Three structurally
different answers, switchable via `?chrome=A|B|C` on the task-run detail route
and the trace detail route (composes with `?tab=` and `?observation=`):

- **A · Slim Chrome**: same structure, denser everywhere. Sidebar on its icon
  rail, shell breadcrumb bar 56 -> 36px, no `max-w-6xl` cap, page padding
  px-6 -> px-4, and the run header's ~290px stack compressed to ~100px
  (breadcrumb line, one title+facts+actions row, one-line outcome strip).
  On the trace route the nav tree starts on its collapsed rail.
- **B · Takeover**: the reading surface owns the viewport. Top nav, shell
  breadcrumb bar and status bar hide; the sidebar goes to its rail; the run
  header becomes one 32px context strip. Content gets ~768px of an 800px
  screen instead of ~370px.
- **C · Context Row**: everything above the content collapses into one sticky
  40px row: back, title, status, pass rate + mini bar, facts, and the tabs
  inline (the stock tab strip is hidden by CSS). Trace-internal chrome
  (toolbar + detail header paddings) compresses too.

No `?chrome=` renders exactly today's UI with no bar. The floating bar at the
bottom cycles four positions (arrow buttons, left/right arrow keys):
`0 · Original` (stock UI, bar stays up for comparing), A, B, C. X removes the
param entirely and hides the bar.

## Pixel budget that motivated this (1280x800, measured in code)

- Fixed chrome: 48 top nav + 56 breadcrumb bar + 28 status bar + 8px of
  height-math mismatch between them (TopNav is h-12 but the shell assumes
  3.5rem) = ~140px.
- Run page stack before the first check: ~106px header + ~110px outcome
  summary + 36px tab strip + 20px body padding + fact lines = ~290px.
- Trace page: 256px sidebar, then a 34% nav split (348px of the remaining
  1024px) plus ~100px of detail-pane header above the payload.
- The sidebar writes a `sidebar_state` cookie that nothing reads: it always
  re-expands on load. There is no auto-collapse between 768px and infinity.

## How others do it (verified from their source, not docs)

- **Langfuse** (`web/src/features/traces/components/TraceLayoutDesktop.tsx`):
  content-first sizing. The detail pane gets a comfortable target (560px) and
  the tree gets the *remainder*, clamped to a 340-460px band; their comment
  calls the old fixed split "very wide tree, cramped info". Both panels
  collapse to 40px rails; state persists. When a narrow container cannot fit
  both minimums (260+360), they neither drop a panel nor restack: the group
  keeps its minimum width and the wrapper scrolls horizontally. Traces open
  as a resizable "peek" drawer or a fullscreen page from the same table.
- **Arize Phoenix** (`js/app/src/pages/trace/TracePage.tsx`): trace details
  open as a resizable overlay Drawer with a persisted size and a prev/next
  paginator; the list stays behind it. Inner split is tree + span details
  with an adaptive default layout.
- Common thread: the *content* pane gets a guaranteed comfortable width, nav
  gets a clamped band, everything collapses to rails, and reading surfaces
  can escape their surroundings entirely.

## How to view

The dashboard dev server is already running in this checkout on port 3002
(`pnpm dev` in apps/dashboard; it reuses the existing instance).

- Run page: `http://localhost:3002/project/47dbef032d05/runs/task/run_7bc13bc61336fa5581180f92?tab=checks&chrome=0`
- Trace page: `http://localhost:3002/project/47dbef032d05/traces/bc5baa0e8422b37ef5368f9a58febc53?chrome=0`
  (start at 0 = Original, then flip with the arrows or arrow keys through
  A/B/C; compose with `?observation=`)

## Measured (screenshots at 1280x800, 2026-11-18)

Run page, distance from viewport top to the first check card:

| Variant | Before content |
|---|---|
| stock | ~510px (64% of the viewport) |
| A Slim | ~390px |
| B Takeover | ~245px |
| C Context Row | ~290px (40px row + stock body scaffolding) |

Trace page, width of the call-detail column: stock ~672px; A ~1150px (both
rails collapsed); B ~full viewport with the shell hidden and the nav tree
still open.

Known prototype shortcuts (fine for judging, fix on promotion): B hides the
top nav with a broad `nav.sticky.top-0` selector and re-heights the shell with
an escaped-Tailwind-class CSS override; C hides the stock tab strip with
`.overflow-x-auto.border-t`; variant A's header drops the Details card, the
second-judge fact line and the notice strips above the tabs stay stock.

## Verdict (fill in after flipping through)

- Winner:
- Why:
- Bits to steal from the losers:
- Production follow-ups noticed on the way: the unread `sidebar_state`
  cookie (collapse state does not survive reload), the 8px TopNav/shell
  height mismatch, and `max-w-6xl` capping detail pages above ~1456px.
