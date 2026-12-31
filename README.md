# QAunxi

QAunxi is an outside QA layer for AI coding agents (Codex and Claude Code) and AI-built software. The primary workflow is simple: use your agent normally, then run QAunxi after a meaningful chunk of work to review what the agent produced.

QAunxi checks whether the result satisfies the user request, was verified properly, makes sense for the product and audience, and avoids broken UX, bad copy, private leaks, or missing follow-through. It is not another coding agent and it does not replace human judgement; it gives the human an evidence-backed post-run review.

By default, deterministic review stays local and prints a concise summary without writing report files. Use `--report` or `--out` to persist JSON/Markdown reports and evidence under QAunxi's own `.qaunxi/runs/` directory. Captured evidence leaves your machine only when you explicitly enable AI review with `--ai`, `--llm`, or `llm.enabled`.

Supported surfaces include web frontends through Playwright, local document files/folders, repositories, and agent sessions from Codex and Claude Code. The architecture is intentionally split so later agents can inspect native GUIs, terminal apps, screenshots, test logs, and live agent sessions without rewriting the core judgement pipeline.

## Product Shape

One product, one default loop:

1. A coding agent (Codex, Claude Code) does the work.
2. QAunxi reviews the result.
3. The human reads the summary or optional report and decides what to fix.

The CLI is the product runtime. The plugin, skill, hooks, watcher, reports, and memory are integration pieces around that loop, not separate products. By default, QAunxi is explicit on-demand review; automatic hooks and live/watch behavior are advanced opt-in.

## Native local review

Build the standalone CLI with Go 1.24 or newer. It uses only the Go standard
library. Git supplies repository evidence. Session review also works outside
a Git checkout.

```sh
CGO_ENABLED=0 go build -trimpath -o /tmp/qaunxi ./cmd/qaunxi
/tmp/qaunxi review --agent codex --session SESSION_ID --no-learning --profile deep
/tmp/qaunxi review --agent claude --no-learning
/tmp/qaunxi review --code --out /tmp/qa-reports
```

The native CLI reads local standards and never writes learned rules. It matches
session metadata to the current directory and any requested ID. A missing
session or unavailable repository for `--code` exits 2. A high or critical
finding exits 1. Other completed reviews exit 0. Native reports contain
findings, evidence snippets and verification decisions. They omit full
transcripts and raw diffs. Treat them as private.

On Unix, run `scripts/install-native.sh` to install in `~/.local/bin` or
`QAUNXI_BIN_DIR`. Add `--with-extensions` to retain the TypeScript features
from this checkout. This mixed installation runs unconfigured
`review --no-learning` and `review --code` locally in Go. Learning-enabled
session reviews, project configuration files, web, document, AI and other
commands use Node and the original CLI. Browser support loads on web reviews.
Use `qaunxi --engine` to identify the native launcher. Repeat installation
after Go updates. To roll back, restore the backup printed by the installer.

Run `go test ./...` and `go vet ./...`. With the TypeScript development
environment installed, `node scripts/compare-engines.mjs` also compares
finding IDs and severities and verification decisions (kind, suite and
status) on shared synthetic evidence. Parser and CLI tests run separately.

## Trace Debugging, Playbook & Hooks

The native Go CLI also includes a zero-dependency trace debugger, regression
playbook, and fail-open hook handler for **Antigravity (Gemini)**, **Codex**,
**Claude Code**, and generic JSONL transcripts. No Node.js, Playwright, or
network access is needed.

Codex Stop prompts count as hook feedback and keep the current request’s
verification window open. Trace health excludes marked child sessions, even
when they contain a copy of the parent conversation. Missing Codex reasoning
summaries do not establish the model’s effort level. A structured command
exit status counts toward tool errors independently of whether the reviewer
can match that command to a particular test claim.

Prebuilt static binaries (Linux amd64/arm64, macOS arm64, Windows
`qaunxi-windows-amd64.exe`) are produced by `scripts/build-release.sh` and
attached to GitHub Releases. On Windows, download `qaunxi-windows-amd64.exe`,
rename it to `qaunxi.exe`, and place it on `PATH`.

```sh
# 1. Discover local sessions across providers
qaunxi trace scan --provider all --limit 20

# 2. Analyze one session (text, json, md, or self-contained html)
qaunxi trace analyze <session-id>
qaunxi trace analyze <session-id> --format html --out /tmp/audit.html --redact-paths

# 3. Compare models & effort levels empirically
qaunxi trace compare --provider antigravity

# 4. Pin a failure (must not recur) and a keeper (must persist)
qaunxi trace pin --id no-context-rot --kind failure --rule "max_context_tokens<=200000" \
  --title "Stay under 200k tokens"
qaunxi trace pin --id keep-thinking --kind keeper --detector disciplined-thinking-depth \
  --title "Keep thinking coverage >=70%"

# 5. Verify sessions against the playbook (exit 0 clean, 1 regressed/drifted)
#    or run a read-only drift health check over recent interactive sessions
qaunxi trace verify <session-id>
qaunxi trace health --format json
qaunxi trace playbook list

# 6. Diff two runs side-by-side or score blinded A/B/C experiments
qaunxi trace diff <baseline-session> <candidate-session>
qaunxi trace experiment score runs.json

# 7. Open the embedded local trace inspector
qaunxi trace ui --addr 127.0.0.1:8787

# 8. Fail-open SessionStart / PreInvocation / PostToolUse / Stop hook handler
#    Stop gate checks active unresolved violations with per-step marker
#    re-arming (verification-theater, negative-constraint-violation,
#    unbacked-command-handoff, undocumented-behavior-change excluding
#    /tmp and scratch paths). Context, compaction, and model-effort notices
#    render strictly to the user via metadata.user_markdown (non-blocking,
#    invisible to the model).
qaunxi hook antigravity
qaunxi hook claude
qaunxi hook codex
```

Technical references:

- [How LLMs Work and Why Agent Runs Fail](docs/how-llms-work.md)
- [Gemini 4 Neon and Gemini Helium Architecture Guide](docs/gemini-neon-helium.md)
- [Reusable Debugging Methodology](docs/debugging-methodology.md)

The native binary uses `$QAUNXI_STATE_DIR` (default `~/.qaunxi`) for
`playbook.json` and `hook-state/`. Override paths explicitly with
`QAUNXI_PLAYBOOK`, `QAUNXI_HOOK_STATE`, `QAUNXI_ANTIGRAVITY_DIR`,
`QAUNXI_CODEX_DIR`, or `QAUNXI_CLAUDE_DIR`.

## Quick Start

From this source checkout:

```bash
npm install
npm run browsers:install
npm run doctor
npm run dev -- review
```

QAunxi requires Node.js 22.18 or newer. Node.js runs its TypeScript as written (type stripping), so there is no build step. The private Codex history archive uses Node's built-in SQLite support, including read-only and timeout options introduced in that runtime line.

Its one dependency is Playwright, which drives the browser. Everything else is Node's standard library: `node:util`'s `parseArgs` for the command line, `node:zlib` for reading screenshots, `node:test` for the tests.

### Install the `qaunxi` command

```bash
npm install
npm run browsers:install
npm run install:cli
```

On a fresh Linux, the browser also needs system libraries once: `sudo npx playwright install-deps chromium` (`qaunxi doctor` says so when they are missing).

QAunxi starts Chromium with its sandbox on (Playwright leaves it off unless asked), because it opens pages it does not control. Run it as a normal user, not root; `qaunxi doctor` explains a sandbox that cannot start. Playwright's Chromium only gets security fixes through a newer Playwright, so update the dependency and run `npm run browsers:install` again when Playwright releases.

`install:cli` writes a launcher to `~/.local/bin/qaunxi` (choose another folder with `QAUNXI_BIN_DIR` or `npm run install:cli -- --bin DIR`) that runs this checkout's `src/cli.ts` with the Node.js you ran it with. After updating the checkout the launcher keeps working; run `npm install` again only when Playwright's version changed, then `npm run browsers:install`. On Windows, use `node src/cli.ts` or `npm install --global .`.

### Tests and type checks

`npm test` runs the tests with `node --test`, two files at a time: a document test gives capture a 250 ms budget, which a busy machine running more files at once can miss. Node.js does not check types; `npm run typecheck` installs TypeScript and Node's types for that run only (`npm install --no-save`) and runs `tsc`.

### For AI agents

[`skills/qaunxi/SKILL.md`](skills/qaunxi/SKILL.md) is an [Agent Skill](https://agentskills.io): it tells any coding agent (Codex, Claude Code, OpenCode, Pi, Cursor, ...) when to run QAunxi, which command fits, and how to read `report.json`. Link the folder into your agent's skills folder, for example `ln -s "$PWD/skills/qaunxi" ~/.codex/skills/qaunxi` or `~/.claude/skills/qaunxi`.

Reports are opt-in. Add `--report` to write under QAunxi's package-local `.qaunxi/runs/`, or pass `--out <dir>` to choose a report directory. The native Go trace/hook commands default to `~/.qaunxi` (override with `QAUNXI_STATE_DIR`); the optional TypeScript CLI keeps reports, memory, and Codex history in `.qaunxi/` in the package unless `QAUNXI_STATE_DIR` points elsewhere, as the tests do so they never share the folder the hooks' real runs write into. A report holds:

- `report.json` for machines
- `report.md` for humans
- screenshots and evidence files per target and viewport

Each persisted run writes to its own generated run directory. Existing reports are not reused or overwritten.

For an installed CLI or plugin wrapper, the same run is:

```bash
qaunxi review
```

Review a running web app with:

```bash
qaunxi review --url http://localhost:3000 --ai
```

Run a faster screenshot-only visual QA pass over a running web app:

```bash
qaunxi review --url http://localhost:3000 --visual --ai --report
```

Review what Codex just did and the actual running app, preserving a report:

```bash
qaunxi review --url http://localhost:3000 --after-codex --ai --report
```

Run a local document review without sending document contents to a model:

```bash
qaunxi review --documents ./deliverable --report
```

Document QA inventories a file or folder, records bounded metadata and whole-file SHA-256 hashes when inputs fit the capture budget, checks readable files and archive integrity, extracts selectable text locally when tooling is available, detects common unfinished markers, and can enforce rules such as required/forbidden files or text, extension allow-lists, size limits, PDF page counts, and A4 dimensions. Configure those rules with a `document` target in `qaunxi.config.json`:

```json
{
  "mode": "document-qa",
  "profile": "document",
  "targets": [
    {
      "id": "final-deliverable",
      "kind": "document",
      "path": "./deliverable",
      "requiredFiles": ["final-report.pdf", "reflection.pdf"],
      "forbiddenFiles": ["**/*draft*", "**/*.tmp"],
      "requiredText": ["Final report"],
      "forbiddenText": ["internal only"],
      "allowedExtensions": [".pdf"],
      "maxTotalBytes": 100000000,
      "requireA4": true,
      "render": "samples"
    }
  ]
}
```

Each required/forbidden file, text, or extension list is capped at 100 entries. File/text rule values are capped at 512 characters, and extension values at 32 characters.

Document file globs use `/` separators: `*` matches within one path segment, while `**` spans zero or more segments. Matching is case-sensitive on POSIX and case-insensitive on Windows. QAunxi never traverses protected `.git` or `.qaunxi` directories; generated directories are skipped by default and traversed narrowly only when a configured file glob can match descendants.

PDF metadata/rendering uses Poppler's `pdfinfo`, `pdftotext`, and `pdftoppm` commands when installed; Office/ODF and ZIP inspection uses `unzip`. Missing tools produce explicit incomplete or unverified findings instead of a false clean result.

The default document path is deterministic/local. `--report` writes the richer local evidence bundle, including relative paths, hashes, rule-match metadata, and optional rendered PDF samples, to the chosen report directory (`.qaunxi/` by default); it never stores extracted document text. On POSIX, persisted run directories are owner-only (`0700`) and their files are `0600`; Windows uses the platform access-control model. AI review remains an explicit, separate consent step and receives only aggregate counts plus anonymous per-file structural metadata such as extension, kind, size, readability, extraction length/truncation, and PDF/archive status. Document paths, filenames, hashes, configured rule values, matched values, raw errors, and extracted text are not sent to the model.

## What QAunxi Checks

QAunxi does not trust that a page is good because it compiled. It captures and judges:

- visible UI screenshots across desktop and mobile viewports
- structured product surfaces such as header, hero, main sections, forms, dialogs, footer, copy, links, and CTAs
- browser console errors and page exceptions
- failed and high-risk network requests
- blank, visually low-information, or suspicious screenshots
- text overlaps, muted prominent imagery, unbalanced image layouts, and heavy visual effects
- scroll and click-transition frame timing under CPU throttle
- hover stability for popovers, dropdowns, and compact selectors
- cluttered or duplicated navigation selectors such as repeated locale controls
- mobile customer-journey reachability, including missing or non-opening menu/navigation paths
- horizontal overflow and obvious responsive layout failures
- inaccessible controls such as unnamed buttons and inputs without labels
- missing required text
- automatic safe interaction exploration for same-origin links and controls
- autonomous multi-step customer journey exploration with dead-end and loop detection
- scripted user flows configured as interactions
- document deliverable structure, file readability, hashes, archive integrity, selectable-text availability, placeholder signals, and configured submission constraints
- in agent sessions (Codex, Claude Code): whether each "done" is backed by the evidence it needs, such as verification after the last edit, a screenshot after a visual change, a live check after a deploy, nothing left unpushed after "pushed", a search before "it is missing", a source for figures, no stop right after a failed step, no push or release past a failed check, no command handed to the user untried, no work-destroying commands, and corrections the user had to repeat (see the follow-through baseline in [docs/qa-agent-doctrine.md](docs/qa-agent-doctrine.md))
- in a repository's uncommitted changes (`review --code`): secret-like values, private files such as `.env` or keys, a path under someone's home folder, and merge conflict markers

When `--report` or `--out` is used, the Markdown report includes a dedicated visual review section with screenshot links and inspectable evidence for the visual findings, so a human can verify the agent's calls after the run.

The AI judge is the contextual product-review layer. Deterministic checks always run first so the system remains useful in CI, offline development, and environments without API keys, but product-relevance judgement should use `--ai`/`--llm`.

For a quicker visual pass, use `--visual` with `--url`. Visual QA captures viewport screenshots while scrolling through the page, preserves them in reports, and sends the ordered screenshots to the AI judge when `--ai` is enabled. It skips the heavier interaction crawl, customer-journey exploration, hover checks, and performance measurements.

## Configuration

Create a local config from the example:

```bash
cp qaunxi.config.example.json qaunxi.config.json
```

Then run:

```bash
npm run dev -- review --config qaunxi.config.json
```

To enable AI review, set `llm.enabled` to `true` or pass `--ai`/`--llm`, then set `OPENAI_API_KEY`. QAunxi uses a current cost-conscious OpenAI API model by default and lets advanced users override it with `QAUNXI_OPENAI_MODEL` or `llm.model`.

For web targets, add `productContext` and `audience` when the page alone is not enough context. The AI judge receives that context together with screenshots, structured page surfaces, CTAs, interaction outcomes, customer-journey evidence, and learned standards. This is how QAunxi judges whether footer copy, banners, slogans, CTAs, and practice/product flows actually belong on the surface instead of relying on a hardcoded phrase list.

Web review is intentionally budgeted so post-run QA stays practical on real
apps. Ad-hoc URL reviews default to desktop and mobile viewports, while config
files can add tablet or custom viewport coverage. The default run samples one
safe interaction, one customer-journey entry point, one hover/menu candidate,
and one mobile menu toggle per viewport. Increase these `checks` values in
config when you want a deeper exploratory pass:

- `maxSafeInteractions`
- `maxJourneySeeds`
- `maxJourneySteps`
- `maxHoverCandidates`
- `maxMenuToggles`
- `maxVisualScrollScreenshots`

Enabling AI/LLM review is the consent step for sending captured evidence to the configured model provider. Evidence can include screenshots, DOM summaries, browser/network observations, git diffs, and source excerpts depending on the selected mode. Leave AI review off for fully local deterministic checks.

QAunxi uses the OpenAI API, so it needs an API key for LLM review. ChatGPT/Codex subscriptions are managed separately from API platform billing.

## Local And Private By Default

QAunxi is designed for local review first:

- deterministic checks run on your machine
- reports are opt-in and written to local `.qaunxi/` directories only with `--report` or `--out`
- learned standards are stored locally by default
- `.qaunxi/` reports should be reviewed before sharing or committing
- AI review is opt-in because it can send captured evidence to the configured provider

This is especially important for `codex-session` mode, which can inspect prompts, assistant messages, commands, tool calls, file changes, and repo evidence from a local Codex or Claude Code session. QAunxi only reads session files; it never modifies, moves, or deletes them.

## How session verification works

A session review checks the last answer against the current request. A new
request after an answer starts a new evidence window. A queued instruction
while work is still in progress stays with that work. Read-only claims need
evidence too.

Each recognized claim in the final answer gets a decision in the session
target's `verification` array in the JSON report and a line in Markdown.

- **Verified** means a matching check succeeded after the relevant edits and
  finished before the claim. The zero-based `commandIndex` points into
  `codexSessionEvidence.commands`.
- **Unverified** means the available evidence is insufficient. A different
  checkout, a different suite, a skipped run or an unknown exit cannot prove a pass.
- **Contradicted** means the matching command reported failure.

The reviewer interprets recorded steps locally. It never executes transcript
text. It recognizes common shell forms, test runners, named suites and
empty-run summaries. It cannot infer arbitrary scripts, resolve every
dynamic path or establish that a test asserts the right behavior. Inspect
the underlying result for ambiguous cases. Existing browser, document and
release checks still run independently.

Run `node --test src/__tests__/verification*.test.ts` to replay the synthetic
regressions. Add a passing example and a failing example for each new pattern.
Keep actual transcripts out of fixtures.

## Review Commands

The main command is:

```bash
qaunxi review
```

By default this reviews the latest agent session for the current folder plus repository evidence: the Codex or Claude Code session, whichever was written most recently for this folder. It is the KISS path for "check what the agent just did."

Review a running web UI:

```bash
qaunxi review --url http://localhost:3000 --ai
```

Fast visual QA for a running web UI:

```bash
qaunxi review --url http://localhost:3000 --visual --ai --report
```

Review repository changes only:

```bash
qaunxi review --code
```

Choose the agent instead of auto-detecting it, or point at a non-default home:

```bash
qaunxi review --agent claude
qaunxi review --agent codex --codex-home /path/to/.codex
qaunxi review --agent claude --claude-home /path/to/.claude
```

Target an exact session id (a Codex session/thread id or a Claude Code session id):

```bash
qaunxi review --session 019e9404-7577-7320-a2a7-6ddc7af3555f
```

### Claude Code sessions

Claude Code keeps one JSONL transcript per session under `~/.claude/projects/<folder>/<session-id>.jsonl` (or under `CLAUDE_CONFIG_DIR` when that is set), where `<folder>` is the working directory with every non-alphanumeric character replaced by `-`. QAunxi reads the newest top-level transcript whose recorded working directory is the current folder; subagent transcripts in `<session-id>/subagents/` are skipped. From it QAunxi takes the user's prompts (not injected reminders, slash-command output, or tool results), the assistant's replies, Bash commands with their exit codes, successful Edit/Write/MultiEdit/NotebookEdit file changes, and TodoWrite/plan updates, and runs the same verification, claim, privacy, and release checks it runs on Codex sessions. Session files are opened read-only.

`qaunxi status` shows the newest Claude Code session for the folder. Automatic hooks and `qaunxi codex watch` remain Codex integrations.

The lower-level `qaunxi run --mode ...` command still exists for advanced scripted use.

## Review Profiles

QAunxi profiles keep daily review cheap and make deep review explicit:

- `quick`: default for plain Codex/repo review; runs core verification, privacy, and memory guardrails.
- `auto`: default for web targets and installed Codex hooks; selects modules from prompt text, repo changes, and detected web evidence.
- `release`: focused pre-publish review for commit, push, deploy, open-source, no-leak, and public-surface work.
- `web`: browser/product UX review for running frontends.
- `document`: local document structure and submission-readiness review.
- `deep`: all deterministic modules for an intentional broad pass.

Examples:

```bash
qaunxi review --profile release
qaunxi review --url http://localhost:3000 --profile web --ai
qaunxi review --profile deep --report
```

The summary prints the active profile and selected modules, for example `quick (core, privacy, memory)`.

## Codex CLI Integration

QAunxi should normally run when you explicitly ask for it through `qaunxi review`, the plugin, or the skill.

If QAunxi appears in Codex as a plugin or skill, that layer is only the integration contract. Codex reads the skill, chooses an appropriate QAunxi command, runs the local CLI, and summarizes the findings or generated report. The CLI remains the source of truth for capture, checks, reports, hooks, and memory.

Automatic Codex hooks are advanced opt-in. Install a user-scoped hook only when you want QAunxi to run automatically after Codex sessions in any repo:

```bash
qaunxi codex install-hooks --scope user
```

Remove automatic hooks and return to explicit on-demand usage with:

```bash
qaunxi codex uninstall-hooks --scope user
```

For low-friction frontend QA across repos, install the user hook with auto-web detection:

```bash
qaunxi codex install-hooks --scope user --auto-web --auto-web-ai
```

That hook looks for recognized frontend projects such as Vite, Next.js, Astro, SvelteKit, Nuxt, Remix, Create React App, Angular, Vue CLI, and Parcel. If a matching dev server is already running on its likely localhost port, QAunxi adds browser evidence automatically. `--auto-web-ai` enables AI product judgement only when a frontend is detected and `OPENAI_API_KEY` is set; otherwise it stays deterministic/local.

Install project-scoped hooks when you want the behavior limited to one repo:

```bash
qaunxi codex install-hooks --scope project
```

For local development from this repo, use an explicit command prefix:

```bash
node src/cli.ts codex install-hooks --scope project --command "node /absolute/path/to/QAunxi/src/cli.ts"
```

The hook install adds one synchronous post-run hook:

- `Stop`: runs an `auto` profile post-session QA review and prints a concise summary. Add `--report` when installing hooks if you want package-local `.qaunxi/runs/<run>/report.md` files.

QAunxi intentionally keeps this hook synchronous because current Codex builds skip async hooks. Rerun `qaunxi codex install-hooks` in older installs to replace stale async hook entries.

The user-scoped auto-web hook can run after Codex in any repo, but it does not start long-lived dev servers during shutdown. Keep the app's dev server running if you want browser evidence. For unusual projects or custom ports that cannot be inferred, install a project hook with an explicit URL:

```bash
qaunxi codex install-hooks --scope project --url http://localhost:3000 --ai
```

When a URL is detected or configured, the Stop hook reviews the Codex conversation, repo evidence, rendered browser evidence, content surfaces, customer journeys, learned standards, and AI product judgement. Add `--report` if you also want persisted screenshots and Markdown/JSON reports.

Prompt-context injection and live advisory hooks are advanced and opt-in:

```bash
qaunxi codex install-hooks --scope project --prompt-context
qaunxi codex install-hooks --scope project --post-tool-use
```

Codex hook behavior has changed across recent CLI versions, so QAunxi also provides a hook-independent watcher:

```bash
qaunxi codex watch --cwd /path/to/app --cwd /path/to/another-repo
```

By default, live steering is not automatic and QAunxi should not consume tokens constantly. The current live behavior is advisory: QAunxi can produce focused reports while another Codex session is active, but it does not yet interrupt or steer Codex turns on its own. Steering should stay gated until the user intentionally enables it for high-confidence findings.

Check the local integration state with:

```bash
qaunxi status
```

## Local Codex Ops

QAunxi also has local-only Codex operations commands for private daily QA work. These write under ignored `.qaunxi/codex/` state by default.

Fetch ChatGPT Codex reset-credit expiry dates with a bearer token from the environment:

```bash
CHATGPT_BEARER_TOKEN=... qaunxi codex resets
```

The token is sent only as an Authorization header and is not written to disk. The normalized snapshot records credit status, reset type, grant/expiry dates, and computed time remaining.

When Codex is already authenticated locally, read the account-visible rate-limit snapshot and banked reset count without spending a reset:

```bash
qaunxi codex reset-prediction account-check
```

This uses Codex's supported local app-server read path, records only sanitized rate-limit and credit timing fields under ignored `.qaunxi/codex/`, and keeps banked credits separate from consumed/manual reset events. It does not call the reset-credit consume operation.

Build a local reset-history baseline from user observations and public signals:

```bash
qaunxi codex reset-prediction log --at 2026-07-12T21:07:00+02:00 --note "User-reported reset"
qaunxi codex reset-prediction collect --x-url https://x.com/example-maintainer
qaunxi codex reset-prediction predict
```

The collector uses Playwright against explicitly configured public profile URLs and OpenAI status pages, keeps only bounded local observations under ignored `.qaunxi/codex/reset-prediction/`, and never uses credentials for those pages. Omit `--x-url` to collect status-page signals only. The predictor needs at least two consumed/manual reset events before estimating an interval; banked-credit observations are reported separately, public posts and status incidents remain correlation signals, and it does not infer an employee's responsibility.

Archive and analyze local Codex sessions by day, time of day, model, and reasoning effort. SQLite archival and the private findings report are on by default; plain raw-file copying remains explicit:

```bash
qaunxi codex history analyze --archive-raw --no-social --timezone Etc/UTC
qaunxi codex history verify
```

The ignored `.qaunxi/codex/history/history.sqlite3` database stores exact gzip-compressed Codex JSONL sources with SHA-256 checksums plus normalized sessions, messages, commands, tool calls, turns, model/effort values, token totals, and rate-limit snapshots. `history-findings.md` contains the private quantitative analysis. On POSIX systems, QAunxi creates private state directories with mode `0700` and files with mode `0600`, and tightens existing state when it refreshes that state. The analyzer never writes to Codex's own live SQLite databases.

Restore-test the exact sources into an empty/disposable directory when needed:

```bash
qaunxi codex history restore --out ./qaunxi-codex-history-restore
```

Omit `--no-social` when you also want the social-post catalogue, copied screenshot candidates, and local browser dashboard. Add one or more private terms when project, account, or profile names must never reach those outputs:

```bash
qaunxi codex history analyze --private-term internal-project --private-term account-alias
```

The built-in filter blocks generic secret/private signals; `--private-term` supplies user-specific names without baking them into QAunxi. With `--no-social`, QAunxi skips report scanning, social asset copying, post generation, visual generation, and dashboard output.

```text
.qaunxi/codex/history/social-dashboard/index.html
```

The dashboard is the intended working surface for browsing drafts, switching X/LinkedIn/Mastodon/generic variants, copying text, marking per-platform posted/planned/skipped state, hiding already-posted drafts for the selected platform, exporting/importing status JSON, and previewing visuals. When a recent safe draft has no captured screenshot, QAunxi generates a share-card PNG for it under `.qaunxi/codex/history/social-generated-visuals/`.

The lower-level catalogue commands are still available for automation:

```bash
qaunxi codex socials list --platform x
qaunxi codex socials show 2026-07-05-builder-log --platform x
qaunxi codex socials status 2026-07-05-builder-log --platform x --status planned
```

Each generated post has a stable ID, generic text, an X-sized variant, LinkedIn/Mastodon variants, visual candidates, and local per-platform status tracking. Regenerating the catalogue does not delete posted/planned status state.

Model telemetry is observational rather than a universal benchmark. QAunxi separates ordinary work, controlled harness paths, and child-agent threads; deduplicates account-wide allowance high-water movement across concurrent sessions; and keeps token totals, latency, correction signals, and subscription allowance movement as distinct measurements.

## Learning

QAunxi stores learned standards under its own `.qaunxi/memory/` directory by default:

- global: `.qaunxi/memory/global.json`
- repo-scoped: `.qaunxi/memory/repos/<repo-key>.json`

A standard is one short, generic, imperative rule about QA or engineering, such as "Never commit .env files." When QAunxi learns from a session's prompts it distils such rules out of the user's messages and stores nothing else:

- never the message itself or a fragment of it; the entry records only which session it came from
- nothing about anyone's private life (relationships, health, family, faith, commuting, money)
- no questions, one-off commands ("go push it"), hedged ideas, or first-person remarks
- no home paths, email addresses, or IP addresses
- at most 200 characters

Rules that state a durable preference (privacy, commits, tests, verification, UI, product) become active; others stay candidates. `memory add` applies the same rules and says why it refuses a text. Entries that break them are not used, and `memory list` says how many.

Manage memory manually with:

```bash
qaunxi codex memory list
qaunxi codex memory add "Do not add GitHub Actions or CI unless explicitly requested."
qaunxi codex memory clean
qaunxi codex memory clean --prune
```

`memory clean` rejects entries learned from injected AGENTS, skill, environment, permission, plugin, or agent base-instruction blocks and entries that are not storable standards, and removes prompt text kept as evidence by older versions. `--prune` then removes rejected entries from the file, after copying it to `NAME.bak-YYYY-MM-DD` next to it.

## Design Direction

The long-term shape is still simple:

1. Evidence adapters gather trustworthy observations from the actual output.
2. Deterministic checks catch known failure modes cheaply and repeatably.
3. An LLM judge reviews compressed evidence, screenshots, and check results for user-experience issues.
4. Reports are written in stable JSON and human Markdown.

This keeps the LLM as one component of the system instead of the whole system.

See [docs/architecture.md](docs/architecture.md) for the longer-term adapter and live-QA direction.
See [docs/codex-integration.md](docs/codex-integration.md) for how the CLI, Codex plugin, skill, hooks, watcher, reports, and memory fit together.
See [docs/qa-agent-doctrine.md](docs/qa-agent-doctrine.md) for the default product QA judgement model.
See [docs/product-vision.md](docs/product-vision.md) for the living product demands and roadmap.
See [docs/launch-readiness.md](docs/launch-readiness.md) for public release readiness notes.
See [docs/operational-security-review.md](docs/operational-security-review.md) for operational security review standards.
See [docs/handoff.md](docs/handoff.md) for the editable session handoff notes.

## License And Security

QAunxi is MIT licensed. See [SECURITY.md](SECURITY.md) for vulnerability reporting and evidence-handling guidance.
