# QAunxi Architecture

Contents: [Current Pipeline](#current-pipeline) · [Core Boundaries](#core-boundaries) · [Local Codex Ops](#local-codex-ops) · [Live QA Direction](#live-qa-direction) · [Quality Model](#quality-model) · [Cross-Platform Runtime](#cross-platform-runtime)

QAunxi exists to make AI coding-agent output inspectable instead of trusted by default. The LLM is useful, but it is not the control plane. The control plane is evidence capture, deterministic checks, concise summaries, and opt-in stable reports.

## Current Pipeline

```text
config/url
  -> target adapter
  -> evidence bundle
  -> deterministic checks
  -> optional LLM judge
  -> concise summary
  -> optional JSON + Markdown reports
```

The first target adapter is `web`, implemented with Playwright. For each configured viewport it captures:

- screenshot
- DOM summary
- browser console messages
- page exceptions
- failed requests
- HTTP 4xx/5xx responses
- scripted flow-step failures
- visual metrics from screenshot pixels

The second adapter is `document`, used by `document-qa` mode. It inventories a local file or folder with bounded metadata, hashes, readability, local selectable-text signals, Office/archive integrity, PDF page metadata, optional PDF sample renders, and declarative submission rules. It never stores extracted document text in the evidence bundle.

The third adapter is `repo`, used by `code-review` mode. It captures bounded git status, staged and unstaged diffs, and source/documentation excerpts while excluding generated or vendor directories.

The fourth adapter is `codex-session`, the agent-session adapter (the name is historical). It reads Codex rollout JSONL evidence from the configured Codex home (`src/evidence/codexSession.ts`) or Claude Code session transcripts from the Claude home's `projects/` folder (`src/evidence/claudeSession.ts`), links the session back to the working directory, captures bounded prompts, assistant messages, commands, tool calls, file changes, and hook events into one evidence shape, then combines that with repo evidence. With `agent: auto` (the default) it picks the session that matches a given id, else whichever agent's session for the folder was written most recently. Session files are only read. This lets QAunxi review what a coding agent actually did instead of only inspecting final files.

The deterministic check layer emits findings before any LLM is called. This keeps CI useful without API keys and makes the system resistant to LLM overconfidence.

## Core Boundaries

- `src/config.ts`: validates user config and ad-hoc CLI targets.
- `src/evidence/*`: gathers facts from real output surfaces and repositories.
- `src/checks/*`: turns evidence into deterministic findings.
- `src/codex/*`: owns Codex hook, watch, and session integration while reusing the core runner. Claude Code sessions are read by the evidence layer; there is no Claude Code hook.
- `src/learning/*`: stores private user and project standards used by hooks and LLM judgement.
- `src/llm/*`: optional judge layer. Providers must consume compact evidence and return normalized findings.
- `src/report/*`: stable human and machine report formats.
- `src/core/runQa.ts`: orchestration only; it should not own target-specific logic.

New surfaces should be added as evidence adapters, not as special cases in the runner. Planned adapters include native desktop screenshots, terminal/TUI capture, test log analysis, and agent-session transcript analysis.

## Local Codex Ops

Local Codex operations are implemented as CLI commands around the same local-first privacy model:

- `qaunxi codex resets` fetches ChatGPT Codex reset-credit expiry data from `https://chatgpt.com/backend-api/wham/rate-limit-reset-credits` using a bearer token supplied through an environment variable. The bearer token is never written to disk; normalized snapshots are stored under ignored `.qaunxi/codex/reset-credits/` by default.
- `qaunxi codex reset-prediction account-check` uses the supported local Codex app-server `account/rateLimits/read` method to read the current banked-reset count without invoking the consume method. It stores sanitized credit timing/status fields only and records them as a separate `banked-credit` observation.
- `qaunxi codex reset-prediction log/collect/predict` keeps a private reset-observation file under ignored `.qaunxi/codex/reset-prediction/`, scrapes only bounded visible public X/status-page content with Playwright, and estimates an interval only after at least two consumed/manual reset events. Public signals are correlation evidence; the model does not assign responsibility to an employee.
- `qaunxi codex history analyze` scans local Codex rollout JSONL files, groups sessions by local day and time bucket, estimates frustration/mistake signals from observable transcript and command evidence, and writes derived reports under ignored `.qaunxi/codex/history/`.
- `.qaunxi/codex/history/history.sqlite3` is QAunxi's private owned archive. It stores exact gzip-compressed source JSONL with SHA-256 checksums and normalized query tables for imports, source files, sessions, messages, commands, tool calls, turns, and rate-limit snapshots. Refreshes are incremental and retain archived source files that later disappear from the live Codex directory.
- `qaunxi codex history verify` checks both SQLite structure and every compressed source payload; `qaunxi codex history restore --out <dir>` restores exact sources into a separate directory. A backup is not considered verified from `PRAGMA integrity_check` alone.
- Turn parsing treats the first `session_meta` record as authoritative because subagent rollouts can contain copied parent metadata. Mirrored `response_item`/`event_msg` messages are deduplicated, and injected AGENTS/skill/environment/plugin context is excluded from real-user analysis and learned memory.
- Model telemetry keeps tokens, latency, correction language, and rate-limit movement separate. Account-wide allowance high-water changes are deduplicated across concurrent threads before aggregation; child-agent work remains in resource totals but is excluded from user-facing correction rates.
- `.qaunxi/codex/history/social-dashboard/index.html` is the primary local GUI for generated social drafts. It reads embedded local catalogue data, filters generic secret/private signals plus user-configured private terms, switches platform variants, supports copy actions, previews generated/captured visuals, and stores browser-local per-platform draft/planned/posted/skipped status with import/export.
- `.qaunxi/codex/history/social-generated-visuals/` stores QAunxi-made share-card PNGs for recent public-safe drafts that lack captured screenshot evidence.
- `qaunxi codex socials list/show/status` remains lower-level automation plumbing for the same catalogue/status data.
- Raw Codex session copying is explicit through `--archive-raw`. The queryable SQLite archive is refreshed by default; both forms are local ignored state for private research and continuity, not tracked data sources.
- Social-post catalogues are derived from daily summaries and QAunxi visual evidence. They include stable post IDs, generic/X/LinkedIn/Mastodon text variants, captured or generated visual candidates, local per-platform status state, and a generated browser dashboard; they are not an automatic publishing pipeline.
- Private Codex state is created with owner-only POSIX permissions (`0700` directories and `0600` files), and refresh operations migrate older state to those modes. Windows relies on the platform access-control model.

These commands deliberately do not add new public product data files. Public docs record the privacy contract and product intent; private/local state holds raw transcripts, reset snapshots, and generated social drafts.

## Live QA Direction

The same pipeline can run after an agent finishes or during an agent session. Live mode should add a watcher and scheduler in front of the existing runner:

```text
agent activity / file changes / dev-server health / user checkpoints
  -> scheduler
  -> focused target run
  -> incremental summary or optional report
  -> blocking or advisory feedback
```

Live QA should be conservative about interruption. It should block only on evidence-backed critical issues such as a blank UI, broken primary flow, runtime crash, or missing target surface. Lower-confidence UX notes should be advisory until the final review pass.

Codex integration follows that rule. `Stop` hooks are advanced opt-in and run post-session QA only when explicitly installed. `UserPromptSubmit` prompt-context hooks, `PostToolUse` hooks, and `watch` mode are also advanced opt-in behavior. Any future `turn/steer` path should stay opt-in and limited to high-confidence, evidence-backed issues.

## Quality Model

Findings are normalized into these categories:

- `runtime`: browser/page exceptions and console errors
- `network`: missing assets, failed API calls, and HTTP errors
- `visual`: blank or suspiciously low-information output
- `responsive`: layout failures across viewport sizes
- `accessibility`: missing labels, unnamed controls, small hit targets
- `content`: required user-facing copy or state is absent
- `flow`: configured user journey cannot be completed
- `document`: local deliverable structure, readability, integrity, and configured submission constraints
- `llm`: judgement-only findings from the optional LLM layer
- `system`: QAunxi setup or environment problems

High and critical findings make the run fail. Medium and low findings produce warnings. This makes the CLI usable in CI while still preserving detailed QA context for humans.

## Cross-Platform Runtime

QAunxi uses Node.js and Playwright for the core implementation because they are mature on macOS, Linux, and Windows. Product logic stays in the TypeScript CLI, which Node.js runs without a build step, with `qaunxi review` as the main workflow. Playwright is its only dependency; the command line, config checks, PNG reading and tests use Node's standard library.
