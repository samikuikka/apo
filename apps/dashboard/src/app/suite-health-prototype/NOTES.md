# Suite health · UI prototype (round 3: the linked experience)

**Question**: rounds 1 and 2 settled the shape of the list (one metric, one
table, advisory; see the research section below). Round 3 makes the whole
experience clickable so the linkage can be judged: where each surface lives,
how they point at each other, what acting in one place changes in another,
and what the trend adds that the list cannot.

**Route**: `/suite-health-prototype?project=<id>` (`&data=demo` for the
deterministic suite-scale fixture; the Data toggle bottom-right flips it).
Top-level on purpose: the project layout's auth guard sends every
`/project/...` page to /login, and this prototype opens in any browser with
zero login. Demo mode computes everything locally.

## The experience (one shared in-memory state, nothing persists)

- **Tasks view** (ambient layer): the Tasks list with ONE new column, Last
  Failed ("never" in warning, "failing since <date>" in destructive, plain
  dates muted, "too new" under 5 runs). One chip above carries the aggregate
  ("4 of 18 tests never failed in the last 40 days · Review ›") plus live
  savings once calls are made. Clicking a row opens the evidence view.
- **Suite Health view** (decision layer): round 2's list unchanged in shape:
  Never Failed (Test / Last Failed / Runs / Cost per Mo / Run less / Keep,
  expandable detail with per-model counts), Always Failing below with no
  actions, too-new as a footnote. New: a "Your calls" line (N running less,
  saves ≈$X/mo, M kept) so the page also records the user's judgment.
- **Task detail view** (evidence layer): the verdict line ("last failed
  never · 60/60 passed over 39 days"), per-model agreement (with the honest
  caveat when only one model ever ran the test), a 40-run outcome strip
  (hover for date/outcome/model), and the Run less action with its cost
  consequence. In the real surface this is the existing task detail page with
  the verdict line and strip added, linking into runs, checks, traces,
  rejudge.
- **Trends view** (trend layer): two pinned 0..1 lines with model-change
  markers. Pass Rate (harness getting better) and Tests That Can Still Fail
  (share of tests with at least one failure so far; suite going blind). The
  demo arc tells the intended story: pass rate climbs 47% → 94% while the
  alive share flattens around 70%, i.e. success looks like partial
  saturation, and the 30% that can no longer fail are the Suite Health list.
- **Linkage**: Run less on any surface marks the task everywhere (Tasks row
  tag "runs less", dimmed health row with Undo, detail button flips to Undo),
  the chip and the Your calls line recompute, and the header shows "N
  running less". That cross-surface reflection is what round 3 exists to
  feel.

Walkthrough for a reader: open Tasks → read the chip → Review → expand a
never-failing row → Run less → back to Tasks (see the tag and savings) →
open the task (verdict + strip) → Trends (see the two lines) → back to
Suite Health → Undo.

## What the field does (research 2026-11-24, unchanged)

Products: GitHub Actions (+ internal flaky tooling), CircleCI, Buildkite,
Datadog, Develocity, TeamCity, Cypress, Launchable. Orgs: Google, Meta,
Uber, Slack, Microsoft. Patterns that shaped all rounds: inline label at
the point of results; one ranked table, hard cap, fixed short window;
advisory beats stateful for never-failing (Launchable is the only explicit
list; advice: judge run cost, run it less, or remove); a middle tier that
keeps running but blocks nothing; never auto-delete; one metric per row
with detail behind a click. Round 1 (7 classifier states in 5 grouped
tables) was rejected 2026-11-24 as overloaded; round 2 rebuilt from this
research; round 3 links it.

Round 3 additions grounded in the org research: the trend line answers
Meta/Google's "degree, not binary" point (saturation is a share over time,
not a per-test alarm), and the detail view's run strip is the per-test
history timeline every org dashboard converges on.

## Demo dataset (?data=demo)

60 suite-scale runs over 40 days ending 2026-11-18, three model phases
(deepseek 1-24, glm 25-38, gemini-flash-lite 39-60), 18 real task paths,
deterministic. Roles: 4 never failing (`data-extraction-replay`,
`t-agent-demo`, `t-describe-groups`, `t-jekyll-split` gemini-only), 1 always
failing (`web-research-summaries`, fails since run 30), 1 erroring
(`t-summarize-thread`; errors are never verdicts, so it only shows as
warning squares in strips), 1 too new (`steering-correction`), the rest
carry signal. Real-data honesty: `started_at` nullable (batch date
fallback), model from `run_configuration.model` with fallbacks, cost/mo
from priced runs in the last 30 days scaled for unpriced ones; real mode
needs a session, otherwise the empty state.

## Verdict

_(pending · walk the flow above; the open questions are (a) does Run less
map to the adaptive scheduler's back-off directly, (b) does the chip live
on Tasks or Runs, (c) is the trend line's home the trends prototype's page.
Then this directory is deleted and the pieces fold into the real surfaces.)_

> Throwaway prototype directory. Remove once the question is answered.
