import "./lib/compile-cache.ts";
import { parseArgs } from "./lib/args.ts";
import { bold, dim } from "./lib/format.ts";
import { isDirectInvocation } from "./lib/entrypoint.ts";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")).version;

type CommandHandler = (argv: string[]) => Promise<number>;

type CommandEntry = {
  handler: CommandHandler;
  help: string;
  args?: [string, string][];
  options?: [string, string][];
  examples?: string[];
  note?: string;
};

const commands: Record<string, CommandEntry> = {
  init: {
    handler: loadCommand("init"),
    help: "Onboard this repo — install the agent skill, launch your agent to write your first task",
    options: [
      ["--agent <id>", "Launch this agent (claude-code, cursor, codex-cli, gemini-cli, opencode); skips the picker"],
      ["--no-launch", "Install the skill only — no agent selection or spawn"],
    ],
    examples: [
      "apo init",
      "apo init --agent claude-code",
      "apo init --no-launch",
    ],
    note: "Detects installed coding agents, installs the apo authoring skill to ~/.agents/skills/apo and ~/.claude/skills/apo for all of them (a hand-installed apo skill is left untouched), then opens the selected agent pointed at writing your first adapter and task. Run it after apo login.",
  },
  login: {
    handler: loadCommand("login"),
    help: "Authenticate with email + password",
    options: [
      ["--force", "Re-authenticate even if already logged in"],
      ["--email <addr>", "Pre-fill email (skip prompt)"],
      ["--password <pw>", "Supply password (skip masked prompt)"],
      ["--project <id>", "Skip project picker (id, name, or prefix)"],
    ],
    examples: [
      "apo login",
      "apo login --force",
      "apo login --email me@corp.com --project my-proj",
    ],
    note: "Sets the context every command uses: backend, project, task root. Logins are remembered per backend — switch back any time with apo login --backend <url>, no password needed. For short names across accounts, see `apo profile`.",
  },
  profile: {
    handler: loadCommand("profile"),
    help: "Named connection contexts — save once, switch with one word",
    args: [
      ["<subcommand>", "list (default) | use | save | remove"],
    ],
    options: [
      ["--force", "(save) Overwrite an existing profile"],
      ["--from-login <url>", "(save) Build the profile from a remembered login instead of the active one"],
    ],
    examples: [
      "apo profile save prod",
      "apo profile use prod",
      "apo profile list",
      "apo profile remove prod",
    ],
    note: "A profile is a saved login (backend, API key, project, task root) under a short name. `use` verifies the key against the backend before switching, and never touches your active credentials on failure. Profiles are keyed by name, so two profiles can share a backend with different accounts.",
  },
  logout: {
    handler: loadCommand("logout"),
    help: "Clear saved credentials (sign out)",
    note: "Deletes ~/.apo/credentials. No backend connection needed.",
  },
  status: {
    handler: loadCommand("status"),
    help: "Show effective configuration (login, backend, project, task root)",
    note: "Prints exactly what commands will use, resolved from flags > environment > ~/.apo/credentials > defaults. No backend auth needed.",
  },
  run: {
    handler: loadCommand("run"),
    help: "Run evals interactively — pick tasks, pick a model, confirm, run",
    examples: [
      "apo run",
    ],
    note: "The human-facing runner: a folder tree of tasks (space checks a subset), a model picker with type-to-filter, and a run manifest before anything executes. Runs record exactly like `apo task run`. Needs a terminal — agents and CI should use `apo task run <id>`.",
  },
  "project list": {
    handler: loadCommand("project-list"),
    help: "List projects you can access",
    note: "Requires backend auth. Active project marked with *.",
  },
  "project create": {
    handler: loadCommand("project-create"),
    help: "Create a project and mint an API key from email + password",
    args: [
      ["<name>", "Project name"],
    ],
    options: [
      ["--email <email>", "Account email (required)"],
      ["--password <password>", "Account password (required)"],
      ["--scope <full|ingest>", "API key scope (default: full)"],
      ["--dir <path>", "Task root recorded for task discovery (default: ./e2e, stored absolute)"],
      ["--backend <url>", "Backend URL (default: http://localhost:8000)"],
      ["--json", "Machine-readable JSON output"],
    ],
    examples: [
      "apo project create my-project --email me@example.com --password secret",
    ],
    note: "Solves the first-run chicken-and-egg: creates the project and performs the whole login (active credentials plus a remembered one) in one call, no dashboard round-trip needed.",
  },
  "project use": {
    handler: loadCommand("project-use"),
    help: "Switch the active project",
    args: [
      ["[id|name]", "Project id, name, or unique prefix (optional)"],
    ],
    options: [
      ["--project <id>", "Alternative to positional argument"],
    ],
    examples: [
      "apo project use",
      "apo project use my-project",
    ],
    note: "Opens interactive picker if no argument given. Requires prior login.",
  },
  "task list": {
    handler: loadCommand("task-list"),
    help: "List runnable tasks (from the task root your login captured)",
    options: [
      ["--catalog", "List the backend's published inventory instead of the local task root"],
    ],
    examples: [
      "apo task list",
      "apo task list --catalog",
      "apo task list --json",
    ],
    note: "Same universe as task run: the task root your login captured. Falls back to the published catalog only when no local task root exists. The last line names the source.",
  },
  "task show": {
    handler: loadCommand("task-show"),
    help: "Show task details",
    args: [
      ["<task-id>", "Task identifier"],
    ],
    options: [
      ["--catalog", "Look the task up in the backend's published inventory"],
    ],
    examples: [
      "apo task show meeting-summary",
      "apo task show meeting-summary --catalog",
    ],
    note: "Same universe as task run (the task root your login captured); --catalog reads the published inventory. Supports --json.",
  },
  "task run": {
    handler: loadCommand("task-run"),
    help: "Run a task. With APO_SECOND_JUDGE_MODEL set, judged checks also get a second judge: ✓✗ marks per check + a split count after the checks. With APO_JUDGE_MODE=cascade, a confident second judge (≥ 0.95) decides without calling the primary judge",
    args: [
      ["<task-id | path>", "Task id or filesystem path"],
    ],
    options: [
      ["--no-record", "Run on this machine WITHOUT recording (skips the backend entirely)"],
      ["--environment <name>", "Environment recorded on the batch (default: $AGENT_TASK_ENVIRONMENT or \"default\")"],
      ["--label <key>:<id>", "Label recorded on the batch for later filtering, e.g. team:platforms (repeatable, one value per key)"],
    ],
    examples: [
      "apo task run meeting-summary",
      "apo task run ./tasks/my-task",
      "apo task run meeting-summary --no-record",
      "apo task run checkout --environment staging --label team:platforms",
    ],
    note: "Always executes on this machine (caller execution). Records the run when backend + project + credential are configured; a configured recording that cannot reach the backend exits 2; use --no-record to skip recording. Results over the server's advertised size limit are recorded as execution errors (inspectable via the printed run id). Exit codes: 0=pass, 1=fail, 2=error or NO VERDICT (only judge errors left non-passing). With a remote backend, traces go through a local buffering collector so they survive network drops and backend outages (APO_COLLECTOR=1/0 overrides).",
  },
  "task publish": {
    handler: loadCommand("task-publish"),
    help: "Publish task metadata to the Apo Task Catalog",
    options: [
      ["--dir <path>", "Task root directory (default: from config)"],
      ["--project <id>", "Project to publish to (default: active project)"],
      ["--dry-run", "Print what would change vs the current catalog (one read-only fetch); --json stays a pure local print"],
      ["--strict-removal", "Exit 1 when a removal takes runs or schedules with it (pair with --dry-run for a CI gate)"],
      ["--allow-empty", "Required to publish zero tasks (clears catalog)"],
      ["--json", "Machine-readable output"],
    ],
    examples: [
      "apo task publish",
      "apo task publish --dry-run --json",
      "apo task publish --dry-run --strict-removal",
      "apo task publish --dir ./tasks --project acme",
    ],
    note: "Scans local tasks and publishes bounded metadata only — no source files, prompts, or credentials leave your machine. Reports removals (retained runs, affected schedules), additions, and probable moves; removed tasks stay findable in the dashboard under Status \u25b8 Archived.",
  },
  connect: {
    handler: loadCommand("connect"),
    help: "Connect as a persistent source-owned executor",
    options: [
      ["--dir <path>", "Task root directory (default: from config)"],
      ["--project <id>", "Project to connect to (default: active project)"],
      ["--name <name>", "Display name for this machine"],
      ["--concurrency <n>", "Max parallel tasks (default: 4)"],
    ],
    examples: [
      "apo connect",
      "apo connect --project acme --concurrency 8",
    ],
    note: "Runs in the foreground. Discovers tasks locally, publishes nothing, and executes only assignments matching your published Task Catalog. Source files and credentials never leave your machine. Results over the assignment's advertised size limit are recorded as execution errors with the run id logged. With a remote backend, task traces go through a local buffering collector so they survive network drops and backend outages (APO_COLLECTOR=1/0 overrides).",
  },
  "runs list": {
    handler: loadCommand("runs-list"),
    help: "List past runs from backend",
    options: [
      ["--task <id>", "Filter by task id"],
      ["--status <s>", "Filter by run status"],
      ["--model <m>", "Filter by adapter-reported model (repeatable; OR within model, AND with --effort)"],
      ["--effort <e>", "Filter by adapter-reported effort (repeatable; OR within effort, AND with --model)"],
      ["--provider <p>", "Filter by observed serving provider/route, e.g. fireworks or openrouter:nitro (repeatable)"],
      ["--observed-model <m>", "Filter by the model the run actually served (repeatable; joins the same-request serving filter)"],
      ["--host <h>", "Filter by observed serving host, e.g. baseten (repeatable)"],
      ["--route <r>", "Filter by observed serving route, e.g. nitro (repeatable)"],
      ["--service-tier <t>", "Filter by served priority class, e.g. priority (repeatable)"],
      ["--serving-unknown <dim>", "Also match calls missing a dimension: model, provider, host, route, or service_tier (repeatable)"],
      ["--serving-mode <m>", "contains: a run needs one matching call; only: every call must match with one identical setup (default: contains)"],
      ["--limit <n>", "Max results to show"],
      ["--environment <name>", "Filter by batch environment (repeatable; OR)"],
      ["--label <key>:<id>", "Filter by batch label, e.g. team:platforms (repeatable; OR within a key, AND across keys)"],
      ["--cost-min <usd>", "Keep runs whose batch cost sum is at least this many dollars"],
      ["--cost-max <usd>", "Keep runs whose batch cost sum is at most this many dollars"],
      ["--duration-min <s>", "Keep runs whose batch ran at least this many seconds"],
      ["--duration-max <s>", "Keep runs whose batch ran at most this many seconds"],
    ],
    examples: [
      "apo runs list",
      "apo runs list --task meeting-summary --limit 5",
      "apo runs list --model gpt-5.6-terra --effort high",
      "apo runs list --provider fireworks",
      "apo runs list --provider openrouter --host baseten --serving-mode contains",
      "apo runs list --label team:platforms",
      "apo runs list --cost-max 0.10 --duration-max 60",
    ],
    note: "Requires backend auth. Supports --json. The Execution column shows the adapter-reported model · effort; the Hosts column shows the serving provider/route each run actually used (empty when the tracer did not report one); the Serving column summarizes the observed setups (provider · host · route · tier, with speed evidence in `runs show`) when the backend reports them. Serving filters apply to one request at a time: repeated values OR within a dimension, dimensions AND on one call.",
  },
  "runs show": {
    handler: loadCommand("runs-show"),
    help: "Show run details (checks, failures, cost, serving, reasoning) from backend. Reasoning totals come with the peak single call; the Serving section lists each observed provider/host/route/tier setup with whole-call and streaming speed medians. Checks judged with a second judge carry ✓✗ marks and a split count (APO_SECOND_JUDGE_MODEL)",
    args: [
      ["[run-id]", "Run ID, unique prefix, or 'last' (default: latest run)"],
    ],
    options: [
      ["--verbose", "Show all assertions (incl. passing) + LLM judge responses"],
      ["--exit-status", "Exit 0 on PASS, 1 on FAIL or a run still in progress, 2 on an error run with no verdict (the judge gave none, or the execution failed; for CI / scripting)"],
      ["--task <id>", "Filter 'last' to the latest run of a specific task"],
    ],
    examples: [
      "apo runs show              # latest run",
      "apo runs show de89cab      # by prefix",
      "apo runs show last --task meeting-summary",
      "apo runs show de89cab --verbose --exit-status",
    ],
    note: "Accepts run-id prefixes. Requires backend auth. Supports --json. Large per-check values (typically the deliverable re-sent per criterion) are shown as a one-line manifest; read full content with `apo runs deliverable <run-id> [name]` (fetches a deliverable once, not per check).",
  },
  "runs deliverable": {
    handler: loadCommand("runs-deliverable"),
    help: "Read a run's deliverables (manifest list, or one deliverable's full content)",
    args: [
      ["<run-id>", "Run ID, unique prefix, or 'last'"],
      ["[name]", "Deliverable name — omit to list all deliverables as a manifest"],
    ],
    options: [
      ["--task <id>", "Filter 'last' to the latest run of a specific task"],
      ["--output <path>", "Write a binary artifact to a file instead of stdout. Use '.' to auto-derive the original filename."],
    ],
    examples: [
      "apo runs deliverable de89cab             # manifest of all deliverables",
      "apo runs deliverable de89cab memorandum   # full content of one JSON deliverable",
      "apo runs deliverable de89cab verifier-log --output verifier.log",
      "apo runs deliverable last --task meeting-summary summary",
    ],
    note: "Accepts run-id prefixes. Requires backend auth. Fetches only the manifest, then exactly one body when a name is given — never the whole run. Binary artifacts require --output on an interactive terminal (use '.' to keep the original filename). Supports --json.",
  },
  "runs rejudge": {
    handler: loadCommand("runs-rejudge"),
    help: "Re-judge a completed run against its stored deliverables — without re-running the agent. Judged checks carry second-judge ✓✗ marks when APO_SECOND_JUDGE_MODEL is set",
    args: [
      ["<run-id>", "Run ID, unique prefix, or 'last'"],
    ],
    options: [
      ["--judge-model <m>", "Judge model for t.judge checks (default: AGENT_TASK_JUDGE_MODEL / OPENROUTER_MODEL / OPENAI_MODEL / ANTHROPIC_MODEL env)"],
      ["--judge-base-url <url>", "Judge base URL (default: OPENROUTER_BASE_URL / OPENAI_BASE_URL env; a bare claude-* model or an Anthropic host switches to the Anthropic Messages wire, which reads ANTHROPIC_BASE_URL itself)"],
      ["--samples <n>", "Judge the same deliverables n times (1-50) for a per-test stability measure"],
      ["--dry-run", "Run the replay but do not record a judgment (LLM judge calls still cost money)"],
      ["--label <text>", "Operator label recorded on the judgment, e.g. 'sonnet-4.5 calibration'"],
      ["--definition-revision <id>", "Score against this revision instead of the run's pinned one (stamped on the judgment)"],
      ["--task-dir <path>", "Local checkout of the task directory (enables relative imports + fixture files)"],
      ["--verbose", "Show all assertions incl. LLM judge responses"],
      ["--exit-status", "Exit 1 if the re-judged verdict fails, 2 if it has no verdict (for CI / scripting)"],
      ["--task <id>", "Filter 'last' to the latest run of a specific task"],
    ],
    examples: [
      "apo runs rejudge last                       # current judge config, replay tests",
      "apo runs rejudge de89cab --judge-model anthropic/claude-sonnet-4.5",
      "apo runs rejudge de89cab --samples 5 --label 'judge variance'",
      "apo runs rejudge de89cab --dry-run",
    ],
    note: "Replays the run's FULL check set against its stored deliverables and records a new judgment — the original verdict is never overwritten. Judge API key comes from OPENROUTER_API_KEY / OPENAI_API_KEY env (Anthropic direct: ANTHROPIC_API_KEY, or ANTHROPIC_AUTH_TOKEN for plan credits). Requires the run's deliverables to be complete. Trajectory assertions need the run's trace projection; without it they are recorded as unsupported.",
  },
  "runs correct": {
    handler: loadCommand("runs-correct"),
    help: "Correct a recorded test result — set effective PASS/FAIL or restore the recorded result",
    args: [
      ["<run-id>", "Run ID, unique prefix, or 'last'"],
      ["<test-id>", "Exact recorded top-level Test id to correct"],
    ],
    options: [
      ["--pass", "Set the test's effective result to PASS"],
      ["--fail", "Set the test's effective result to FAIL"],
      ["--clear", "Restore the recorded result (removes the active correction)"],
      ["--reason <text>", "Why (required for --pass/--fail, 3–1000 chars; recorded on the correction)"],
      ["--task <id>", "Filter 'last' to the latest run of a specific task"],
    ],
    examples: [
      "apo runs correct last \"report-is-complete\" --pass --reason \"Retention is present; judge missed the table\"",
      "apo runs correct de89cab \"no-failed-actions\" --fail --reason \"The trace contains a failed payment call\"",
      "apo runs correct de89cab \"report-is-complete\" --clear",
    ],
    note: "Records a human decision about existing evidence — the Check Report, assertions, judge responses, and judgments stay untouched. Run/Batch verdicts, lists, stats, and runs show --exit-status all use the effective result. Exit 0 on success (including idempotent retry), 2 on usage/API failure. Never prompts — safe for agents and CI.",
  },
  "runs delete": {
    handler: loadCommand("runs-delete"),
    help: "Permanently delete runs whose results are garbage (harness failure, bad environment)",
    args: [
      ["<run-id>...", "Run ID, unique prefix, or 'last' — one or more"],
    ],
    options: [
      ["--yes", "Required — confirms the irreversible delete"],
      ["--task <id>", "Filter 'last' to the latest run of a specific task"],
    ],
    examples: [
      "apo runs delete de89cab --yes",
      "apo runs delete last --yes",
      "apo runs delete run_aa1100 run_bb2200 --yes",
    ],
    note: "Destructive: removes the run's checks, judgments, corrections, deliverables (rows and stored objects), attempt, and trace; the batch's rollups are recomputed and an emptied batch is removed. Terminal or cancelled runs only — cancel a live run first. Requires project admin. Without --yes, prints what would be deleted and exits 2. Exit 0 on success, 2 on usage/API failure. Never prompts — safe for agents and CI.",
  },
  "runs export": {
    handler: loadCommand("runs-export"),
    help: "Export a run as a self-contained JSON bundle (verdict, checks, evidence, trace)",
    args: [
      ["<run-id>", "Run ID, unique prefix, or 'last'"],
    ],
    options: [
      ["--out <file>", "Output path (default: run-<id>-<timestamp>.json in the cwd)"],
      ["--spans", "Include the raw OTel spans (largest section; calls are always included)"],
    ],
    examples: [
      "apo runs export de89cab",
      "apo runs export last --out bad-run.json",
      "apo runs export de89cab --spans",
    ],
    note: "The backup side of evidence retention: everything the run holds is embedded — verdict + projected checks, corrections, judgment evidence, deliverables (inline values and artifact bytes base64), attempt diagnostics, the pinned eval source, and the trace's calls. Export BEFORE evidence expires or the run is deleted; a bundle of an already-expired run carries the verdict but its trace/checks read empty. Requires backend auth. Never prompts — safe for agents and CI.",
  },
  "runs judgments": {
    handler: loadCommand("runs-judgments"),
    help: "List a run's judgments (original + re-judges), or show one judgment's checks",
    args: [
      ["<run-id>", "Run ID, unique prefix, or 'last'"],
      ["[judgment-id]", "Judgment ID — omit to list all judgments as summaries"],
    ],
    options: [
      ["--task <id>", "Filter 'last' to the latest run of a specific task"],
    ],
    examples: [
      "apo runs judgments de89cab",
      "apo runs judgments de89cab jdg_9f2a1c",
      "apo runs judgments last --task meeting-summary",
    ],
    note: "The original verdict is the first row (trigger=original). Re-judge with `apo runs rejudge <run-id>`. Supports --json.",
  },
  "notes list": {
    handler: loadCommand("notes-list"),
    help: "List what the project knows about a task, its tests, or a folder of tasks",
    args: [
      ["[task-id]", "Task id (or a unique bare name): notes on its folders, the task, and its tests"],
    ],
    options: [
      ["--folder <path>", "Notes at or under a folder (e.g. harvey-lab) instead of one task"],
      ["--archived", "Include archived notes"],
    ],
    examples: [
      "apo notes list harvey-lab/assess-legal-risk",
      "apo notes list --folder harvey-lab",
      "apo notes list",
    ],
    note: "Notes are dated, attributed statements — what an investigation established, a judge quirk, a normal score range. They never change a verdict. apo runs show prints the ones that apply to the run. Supports --json.",
  },
  "notes add": {
    handler: loadCommand("notes-add"),
    help: "Record what running a task taught you, on a folder, a task, or one test",
    args: [
      ["<task-id>", "Task id (or a unique bare name); omit with --folder"],
      ["<text...>", "The note; '-' reads it from stdin"],
    ],
    options: [
      ["--test <test-id>", "Attach to one test of the task (the exact test(...) name)"],
      ["--folder <path>", "Attach to every task under a folder instead of one task"],
    ],
    examples: [
      "apo notes add harvey-lab/assess-legal-risk --test \"C-021 — mixed motive\" \"Audited 2026-10-12 against case file and law: sound. Misses are real gaps (run_78226dd5).\"",
      "apo notes add harvey-lab/assess-legal-risk \"Opus 5.5 scores 45-47/48 across 6 runs (Oct 2026).\"",
      "apo notes add --folder harvey-lab \"The DeepSeek judge returns FAIL under reasoning that concludes PASS ~1 draw in 5; rejudge --samples 5 before correcting.\"",
      "cat finding.md | apo notes add harvey-lab/assess-legal-risk -",
    ],
    note: "Write facts with their evidence (run ids, judgment ids, the document that settles it) and a date — not verdicts about models. Task and test notes record the task's current definition, so runs on another definition show 'different task revision'. 3–4000 chars. Never prompts.",
  },
  "notes edit": {
    handler: loadCommand("notes-edit"),
    help: "Replace a note's text (re-anchors it to the task's current definition)",
    args: [
      ["<note-id>", "Note id (note_…), as printed under the note"],
      ["<text...>", "The new text; '-' reads it from stdin"],
    ],
    examples: [
      "apo notes edit note_3f2a9c1d0b8e7a6f \"Re-checked on the 2026-11 revision: still sound.\"",
    ],
  },
  "notes archive": {
    handler: loadCommand("notes-archive"),
    help: "Retire a note that stopped being true (kept, hidden by default)",
    args: [
      ["<note-id>", "Note id (note_…)"],
    ],
    examples: [
      "apo notes archive note_3f2a9c1d0b8e7a6f",
    ],
  },
  "notes restore": {
    handler: loadCommand("notes-restore"),
    help: "Bring an archived note back",
    args: [
      ["<note-id>", "Note id (note_…)"],
    ],
    examples: [
      "apo notes restore note_3f2a9c1d0b8e7a6f",
    ],
  },
  "traces import": {
    handler: loadCommand("traces-import"),
    help: "Import a harness session transcript (Claude Code / Codex JSONL) as a trace",
    args: [
      ["<path…>", "One or more session transcript files"],
    ],
    options: [
      ["--source <s>", "Transcript source: auto (default), claude-code, or codex"],
      ["--name <name>", "Run label shown in the runs list (default: \"<source> session <id>\")"],
      ["--tag <tag>", "Run tag, repeatable"],
    ],
    examples: [
      "apo traces import ~/.claude/projects/-home-me-app/2f9c….jsonl",
      "apo traces import rollout-2026-10-01.jsonl --source codex --tag production",
      "apo traces import session-a.jsonl session-b.jsonl --name \"invoice incident\"",
    ],
    note: "Requires backend auth (apo login or --api-key). The imported run is one step away from becoming a task seed. Supports --json.",
  },
  "traces list": {
    handler: loadCommand("traces-list"),
    help: "List recent traces from backend",
    options: [
      ["--task <id>", "Filter by task id"],
      ["--limit <n>", "Max results (default: 20)"],
      ["--service <name>", "Filter traces by service (resource service.name)"],
      ["--operation <name>", "Filter traces by span name (exact)"],
      ["--span-text <text>", "Free text over span names and attributes"],
      ["--attr <expr>", "Span attribute predicate, repeatable: key=v, key!=v, key>v, key>=v, key<v, key<=v, key~=v (contains), key? (exists), 'key in a,b'"],
      ["--environment <name>", "Filter by trace environment (repeatable; OR)"],
      ["--label <key>:<id>", "Filter by the parent run's batch label, e.g. customer:acme (repeatable; OR within a key, AND across keys)"],
    ],
    examples: [
      "apo traces list --limit 10",
      "apo traces list --service billing-api --attr http.status_code>=500",
      "apo traces list --attr customer.tier in enterprise,pro --span-text timeout",
      "apo traces list --label customer:acme --limit 10",
    ],
    note: "Requires backend auth. Supports --json.",
  },
  "traces show": {
    handler: loadCommand("traces-show"),
    help: "Show trace call details (timing, cost, tokens, throughput, serving host)",
    args: [
      ["<trace-id>", "Trace ID or unique prefix"],
    ],
    options: [
      ["--verbose", "Show per-call type, raw span attributes, input/output/messages"],
      ["--errors-only", "Show only error/warning calls"],
      ["--full", "Show messages/input/output without truncation (implies --verbose)"],
      ["--max-chars <n>", "Cap messages/input/output at n chars (implies --verbose)"],
      ["--call <id>", "Show only this call (id or unique prefix), content untruncated"],
    ],
    examples: [
      "apo traces show abc123",
      "apo traces show abc123 --errors-only",
      "apo traces show abc123 --full",
      "apo traces show abc123 --max-chars 2000",
      "apo traces show abc123 --call c1f2",
    ],
    note: "Accepts trace-id prefixes. Requires backend auth. Each generation line carries tok/s (output tokens over the call's duration) and the serving host when reported (@provider or @route, issue #307); the header summarizes the trace's hosts with call counts. Header shows the projection's evidence capabilities. --verbose adds each call's id, resolved observation_type, raw OTLP span attributes, and content previews (300 chars per message, 500 for input/output). --full lifts those caps, --max-chars resizes them, --call prints one generation with messages/input/output in full. All three imply --verbose; span attributes and tool results stay compact, and --max-chars overrides --call's no-cap default. --json prints the full raw trace, messages and span attributes included, never filtered by --call.",
  },
  "batch list": {
    handler: loadCommand("batch-list"),
    help: "List batch runs from backend",
    options: [
      ["--status <s>", "Filter by batch status"],
      ["--environment <name>", "Filter by batch environment (repeatable; OR)"],
      ["--label <key>:<id>", "Filter by batch label, e.g. team:platforms (repeatable; OR within a key, AND across keys)"],
    ],
    examples: [
      "apo batch list",
      "apo batch list --environment staging --label team:platforms",
    ],
    note: "Requires backend auth. Supports --json.",
  },
  "batch show": {
    handler: loadCommand("batch-show"),
    help: "Show batch run details from backend",
    args: [
      ["<batch-id>", "Batch ID or unique prefix"],
    ],
    options: [
      ["--watch", "Auto-refresh every 3s until complete"],
    ],
    examples: [
      "apo batch show abc123",
      "apo batch show abc123 --watch",
    ],
    note: "Accepts batch-id prefixes. Requires backend auth. Supports --json.",
  },
  "batch delete": {
    handler: loadCommand("batch-delete"),
    help: "Permanently delete a batch run and every task run it owns",
    args: [
      ["<batch-id>", "Batch ID or unique prefix"],
    ],
    options: [
      ["--yes", "Required — confirms the irreversible delete"],
    ],
    examples: [
      "apo batch delete 9a3f2c --yes",
    ],
    note: "Destructive: removes the batch, all its task runs (checks, judgments, corrections, deliverables, attempts, traces), and its task revision bundles. Terminal batches only — cancel a live batch first. Requires project admin. Without --yes, prints what would be deleted and exits 2. Exit 0 on success, 2 on usage/API failure. Never prompts — safe for agents and CI.",
  },
  reprice: {
    handler: loadCommand("reprice"),
    help: "Re-compute stored call costs against current pricing (history rewrite)",
    options: [
      ["--project <id>", "Scope to a project"],
      ["--model-id <int>", "Scope to calls priced against a specific model row id"],
      ["--since <datetime>", "ISO datetime lower bound on call start (inclusive)"],
      ["--until <datetime>", "ISO datetime upper bound on call start (exclusive)"],
      ["--dry-run", "Recompute without overwriting stored costs"],
      ["--admin-key <key>", "Admin API key (or APO_ADMIN_KEY env)"],
    ],
    examples: [
      "apo reprice",
      "apo reprice --project my-proj --since 2026-01-01T00:00:00Z",
      "apo reprice --model-id 3 --dry-run",
    ],
    note:
      "Operator-only history rewrite. Requires --admin-key (ADMIN_API_KEY on the backend). Provided-cost and pre-migration calls are skipped.",
  },
  "automations list": {
    handler: loadCommand("automations-list"),
    help: "List a project's automations (event triggers → actions)",
    options: [
      ["--project <id>", "Project to list (defaults to the saved project)"],
    ],
    examples: [
      "apo automations list",
      "apo automations list --project my-proj",
    ],
    note: "Requires backend auth. Supports --json.",
  },
  "automations create": {
    handler: loadCommand("automations-create"),
    help: "Create an automation (event trigger → webhook, GitHub issue, or Slack)",
    options: [
      ["--name <n>", "Automation name (required)"],
      ["--event <type>", "Event type: batch_run.failed, batch_run.completed, task_run.completed, task_run.error, task_run.started, task_run.trace_claimed (required)"],
      ["--action <type>", "webhook | github_issue | slack (default: webhook)"],
      ["--condition <json>", '{"field","operator","value"} — repeatable, AND-combined'],
      ["--url <url>", "Webhook action: destination URL (required for webhook)"],
      ["--slack-url <url>", "Slack action: incoming-webhook URL (required for slack)"],
      ["--owner <o>", "GitHub action: repository owner (required for github_issue)"],
      ["--repo <r>", "GitHub action: repository name (required for github_issue)"],
      ["--github-token <tok>", "GitHub action: PAT with issues:write (required for github_issue)"],
      ["--labels <a,b>", "GitHub action: comma-separated issue labels"],
      ["--project <id>", "Project to create in (defaults to the saved project)"],
    ],
    examples: [
      'apo automations create --name "Nightly failures" --event batch_run.failed --action webhook --url https://example.com/hook',
      'apo automations create --name "Regression issue" --event batch_run.failed --condition \'{"field":"trigger.source","operator":"eq","value":"schedule"}\' --action github_issue --owner acme --repo agent-harness --github-token ghp_...',
    ],
    note: "Requires backend auth. Supports --json. Webhook actions: the signing secret is printed once. GitHub actions: the server needs AUTOMATION_TOKEN_ENCRYPTION_KEY configured.",
  },
  "failure-groups config": {
    handler: loadCommand("failure-groups-config"),
    help: "Show or configure failure grouping (on/off toggle, API key, models)",
    options: [
      ["--enable", "Turn failure grouping on for this project"],
      ["--disable", "Turn failure grouping off for this project"],
      ["--from-env", "Read the model API key from OPENROUTER_API_KEY (env or .env files)"],
      ["--key-env <var>", "Read the model API key from this env variable (env or .env files)"],
      ["--model-key <key>", "Model provider API key (prefer --from-env so the key stays out of shell history)"],
      ["--base-url <url>", "OpenAI-compatible base URL (default: https://openrouter.ai/api/v1)"],
      ["--summary-model <id>", "Summary and naming model ID"],
      ["--embedding-model <id>", "Embedding model ID, or none to group with the summary model"],
      ["--window-days <n>", "Leave runs older than N days out of the groups (0 keeps every run; default 30)"],
    ],
    examples: [
      "apo failure-groups config",
      "apo failure-groups config --enable --from-env",
      "apo failure-groups config --enable --key-env OPENAI_API_KEY --base-url https://api.openai.com/v1",
      "apo failure-groups config --disable",
    ],
    note: "Nothing calls a model while grouping is off or has no key. Once enabled, new failed runs are grouped automatically; old runs need an explicit 'apo failure-groups refresh' backfill. The model key is write-only and never printed back. Supports --json.",
  },
  "failure-groups refresh": {
    handler: loadCommand("failure-groups-refresh"),
    help: "Cluster failed runs into named failure modes (supports explicit backfill scopes)",
    options: [
      ["--last <n>", "Backfill the last N failed runs (1-1000)"],
      ["--since <when>", "Backfill failed runs since a duration (7d, 24h) or ISO date"],
      ["--batch <id>", "Backfill failed runs from a specific batch ID"],
      ["--runs <id,...>", "Backfill specific failed run IDs (comma-separated or repeatable)"],
      ["--limit <n>", "Safety cap on runs processed (default: 200, max: 1000)"],
      ["--dry-run", "Show matched/cached/new run counts without spending tokens"],
      ["--wait", "Wait for the background refresh to finish and print the groups"],
    ],
    examples: [
      "apo failure-groups refresh --wait",
      "apo failure-groups refresh --last 50 --dry-run",
      "apo failure-groups refresh --since 7d --wait",
      "apo failure-groups refresh --batch batch_123 --wait",
      "apo failure-groups refresh --runs run_a,run_b --wait",
    ],
    note: "Without backfill flags, only failed runs since grouping was enabled are included. Pass --last, --since, --batch, or --runs to explicitly backfill older runs. Cached summaries are never re-billed. Supports --json.",
  },
  "failure-groups show": {
    handler: loadCommand("failure-groups-show"),
    help: "Show the latest failure groups for this project",
    examples: [
      "apo failure-groups show",
      "apo failure-groups show --json",
    ],
    note: "Requires backend auth. Supports --json.",
  },
  "failure-groups resolve": {
    handler: loadCommand("failure-groups-resolve"),
    help: "Resolve a failure group or single runs: they leave the groups until the failure comes back",
    options: [
      ["--runs <id,...>", "Resolve only these run IDs (comma-separated or repeatable). Without a group name, unmatched runs too"],
    ],
    examples: [
      'apo failure-groups resolve "Shared pool seat occupied by another run"',
      "apo failure-groups resolve --runs run_a,run_b",
    ],
    note: "Takes the group's name as 'apo failure-groups show' prints it, or run IDs on their own for single runs, unmatched ones included. A new failure of the same kind brings the group back, marked as failed again. Zero model calls. Supports --json.",
  },
  "failure-groups reopen": {
    handler: loadCommand("failure-groups-reopen"),
    help: "Undo a resolution, putting its runs back in the groups",
    examples: ["apo failure-groups reopen res_0a1b2c3d4e5f"],
    note: "Resolution ids are listed by 'apo failure-groups show'. Supports --json.",
  },
};

function loadCommand(name: string): CommandHandler {
  return async (argv: string[]) => {
    const mod = await import(`./commands/${name}.ts`);
    return mod.run(argv);
  };
}

/** Flags every command accepts. */
const GLOBAL_FLAGS = new Set([
  "help", "h", "version", "json",
  "dir", "backend", "project", "actor", "api-key",
]);

function validFlagNames(entry: CommandEntry): Set<string> {
  const names = new Set(GLOBAL_FLAGS);
  for (const [flag] of entry.options ?? []) {
    const name = flag.split(/\s+/)[0];
    if (name.startsWith("--")) {
      names.add(name.slice(2));
    }
  }
  return names;
}

export async function main(argv: string[]): Promise<number> {
  const { positional, flags, multiFlags } = parseArgs(argv);

  if (flags.version) {
    console.log(`apo ${VERSION}`);
    return 0;
  }

  const matched = positional.length > 0 ? findCommand(positional) : null;

  if (flags.help) {
    if (matched) {
      printCommandHelp(matched.key, commands[matched.key]);
    } else {
      printHelp();
    }
    return 0;
  }

  if (!matched) {
    if (positional.length > 0) {
      console.error(`Unknown command: ${positional.join(" ")}`);
      console.error("");
      printHelp();
      return 2;
    }
    for (const key of Object.keys(flags)) {
      if (!GLOBAL_FLAGS.has(key)) {
        console.error(`Unknown option: --${key}`);
        console.error("Run 'apo --help' for the full list.");
        return 2;
      }
    }
    printHelp();
    return 0;
  }

  const command = commands[matched.key];

  // Reject mistyped flags loudly: a silently-dropped --projct or --statu
  // filter is confidently-wrong output, not an error an agent can see.
  const accepted = validFlagNames(command);
  for (const key of Object.keys(flags)) {
    if (!accepted.has(key)) {
      console.error(`Unknown option: --${key} (apo ${matched.key})`);
      console.error(`Run 'apo ${matched.key} --help' for the valid options.`);
      return 2;
    }
  }

  const commandArgs = positional.slice(matched.keyParts.length);
  for (const [key, value] of Object.entries(flags)) {
    if (key === "help" || key === "version") continue;
    if (typeof value === "string") {
      // flags[key] holds only the LAST value of a repeatable flag; re-emit
      // every value or repeats (--model a --model b, --label k:1 --label k:2)
      // are silently dropped between here and the command.
      for (const v of multiFlags[key] ?? [value]) {
        commandArgs.push(`--${key}`, v);
      }
    } else if (value === true) {
      commandArgs.push(`--${key}`);
    }
  }
  return command.handler(commandArgs);
}

function findCommand(positional: string[]): { key: string; keyParts: string[] } | null {
  const entries = Object.keys(commands)
    .map((key) => ({ key, keyParts: key.split(" ") }))
    .sort((left, right) => right.keyParts.length - left.keyParts.length);

  for (const entry of entries) {
    if (entry.keyParts.length > positional.length) {
      continue;
    }
    if (entry.keyParts.every((part, index) => positional[index] === part)) {
      return entry;
    }
  }

  return null;
}

function pad(label: string, width: number): string {
  return label.padEnd(width + 2);
}

function printCommandHelp(key: string, entry: CommandEntry): void {
  const head = `apo ${key}`;
  console.log(bold(head));
  console.log(`  ${entry.help}`);
  console.log("");

  console.log(bold("Usage:"));
  const argSummary = entry.args?.map((a) => a[0]).join(" ") ?? "";
  const optSummary = entry.options?.length ? " [options]" : "";
  console.log(`  apo ${key}${argSummary ? ` ${argSummary}` : ""}${optSummary}`);
  console.log("");

  if (entry.args?.length) {
    console.log(bold("Arguments:"));
    const w = Math.max(...entry.args.map((a) => a[0].length));
    for (const [name, desc] of entry.args) {
      console.log(`  ${pad(name, w)} ${desc}`);
    }
    console.log("");
  }

  if (entry.options?.length) {
    console.log(bold("Options:"));
    const w = Math.max(...entry.options.map((o) => o[0].length));
    for (const [flag, desc] of entry.options) {
      console.log(`  ${pad(flag, w)} ${desc}`);
    }
    console.log("");
  }

  if (entry.examples?.length) {
    console.log(bold("Examples:"));
    for (const ex of entry.examples) {
      console.log(`  ${ex}`);
    }
    console.log("");
  }

  if (entry.note) {
    console.log(dim(entry.note));
    console.log("");
  }

  console.log(dim("Global flags: --backend, --project, --json, --dir, --actor, --api-key"));
  console.log(dim("Run 'apo --help' for the full list."));
}

function printHelp(): void {
  console.log(bold("apo: Agent Task Runner"));
  console.log("");
  console.log(bold("Quick start:"));
  console.log("  apo login                Authenticate");
  console.log("  apo init                 Onboard this repo: agent skill + your first task");
  console.log("  apo profile use prod     Switch backend + project in one word");
  console.log("  apo project use          Pick a project");
  console.log("  apo task list            See available tasks");
  console.log("  apo task run <task-id>   Run a task");
  console.log("  apo runs show <run-id>   Inspect results + failures");
  console.log("");
  console.log(bold("Commands:"));
  console.log("");

  const entries = Object.entries(commands);
  const maxWidth = Math.max(...entries.map(([k]) => k.length));

  for (const [name, entry] of entries) {
    console.log(`  ${name.padEnd(maxWidth + 2)} ${entry.help}`);
  }

  console.log("");
  console.log(bold("Global Flags:"));
  console.log("  --dir <path>       Task root directory (default: ./e2e)");
  console.log("  --backend <url>    Backend URL (default: http://localhost:8000)");
  console.log("  --project <id>     Project ID");
  console.log("  --actor <name>     Actor name recorded in run metadata");
  console.log("  --api-key <key>    API key (default: read from $APO_API_KEY or ~/.apo/credentials)");
  console.log("  --json             Machine-readable JSON output");
  console.log("  --help             Show help (use 'apo <command> --help' for per-command details)");
  console.log("  --version          Show version");
  console.log("");
  console.log(bold("Environment variables:"));
  console.log("  APO_TASK_ROOT      Default task root directory");
  console.log("  APO_BACKEND_URL    Default backend URL");
  console.log("  APO_PROJECT_ID     Default project ID");
  console.log("  APO_ACTOR          Default actor name");
  console.log("  APO_API_KEY        API key for backend auth");
}

// Flush piped stdout/stderr before the forced exit (#155): writes to a pipe
// are asynchronous on Linux, so process.exit can truncate the final lines —
// including the Run:/Inspect: handover after a FAIL verdict. An
// empty write's callback fires once previously queued writes have drained.
async function flushAndExit(code: number): Promise<never> {
  await new Promise<void>((resolve) =>
    process.stdout.write("", () => resolve()),
  );
  await new Promise<void>((resolve) =>
    process.stderr.write("", () => resolve()),
  );
  process.exit(code);
}

// Only run when invoked directly as the entry point (not when imported, e.g.
// by tests). Without this guard the side-effect below would fire on import.
if (isDirectInvocation(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2))
    .then((code) => {
      // Force exit (after flushing): Node's global fetch (undici) keeps its
      // connection pool alive, which would otherwise hold the event loop
      // open and hang the CLI after any network command.
      flushAndExit(code);
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      flushAndExit(2);
    });
}
