# QAunxi Product Vision

This is the public product direction for QAunxi. Keep private commercial strategy, customer-specific research, raw Codex transcripts, and unpublished roadmap assumptions in `private/` or outside the repository.

## Product Direction

QAunxi is an outside QA layer for AI-built software. It should not be positioned as another chatbot, coding agent, model wrapper, plugin bundle, or live-monitoring system. The product value is post-run QA review: evidence capture, deterministic checks, browser/repo/session adapters, learned standards, concise summaries, and optional reports that make AI-generated work inspectable before it ships.

QAunxi's core job is the outside perspective AI coding sessions lack by default. A coding agent can produce strong implementation work and still miss the product intent. QAunxi should ask whether the work is directionally right: does it fit the product, audience, customer journey, and user's actual request, or is it technically valid while missing the mark?

The repository can also serve as a local Codex QA observability and operations lab: exact private history archives, model/effort telemetry, repeated-instruction mining, reset visibility, and experiments that improve the reviewer and its skills. That broader lab role should feed the same evidence-first QA mission without obscuring the public default loop or turning private account/session data into product content.

The model layer should stay provider-agnostic. OpenAI support is the current practical path, but the architecture should allow other hosted or local model providers over time. Bring-your-own-key is the right default for local and privacy-sensitive users.

## Current Product Loop

The first product loop is local and post-run:

- one primary command: `qaunxi review`
- quick default review of the latest Codex session plus repository evidence
- optional `--url` web UI review, optional `--code` repo-only review, and optional `--url ... --after-codex` combined post-run review
- optional Codex `Stop` hook for users who explicitly want automatic post-session review
- private learned standards stored locally by default
- concise default summaries plus stable opt-in JSON/Markdown reports that users can inspect, compare, and share intentionally

The local loop should be useful by itself without cluttering every repository. Team workflows can build on the same opt-in report contract later: shared reports, shared standards, PR comments, CI gates, and dashboards for recurring failure classes.

## Current Product Demands

- Keep QAunxi simple by default. Prefer one obvious setup path over flexible configuration that makes users fill in redundant fields.
- QAunxi should introduce itself as a post-run outside QA reviewer for Codex and AI-built software. First-run docs and CLI help must present `qaunxi review` as the main workflow, while still distinguishing the CLI, Codex plugin, skill instructions, hooks/watch mode, generated reports, and learned memory when users ask what is installed or running.
- The agent should act on clear defaults instead of turning every decision into a question. Ask only when permission, safety, legal exposure, or destructive action requires explicit consent.
- `--llm` or `llm.enabled` is the product's explicit consent point for sending evidence to an external model provider. Do not add extra confirmation prompts unless a future workflow raises a materially new risk.
- `--ai` is the product-facing alias for the same consent point. Prefer `--ai` in user-facing docs and keep `--llm` as the implementation-compatible name.
- LLM review should require only `OPENAI_API_KEY` for the normal path. The model should have a current, cost-conscious API default and remain overrideable for advanced users.
- QAunxi must not depend on model-brand hype for positioning. The LLM judge is a replaceable review component; the product identity is the QA system around it.
- Review should be command-driven first: `qaunxi review` is the default product path, and lower-level modes are advanced scripting details.
- Review depth should be profile-driven. `quick` is the daily default for core verification, privacy, and learned-standard guardrails; `auto` selects modules from prompt/repo/web evidence; `release`, `web`, and `deep` are explicit slower profiles.
- Automatic hooks should stay advanced opt-in. Installed hooks should default to `auto` and concise output only after the user explicitly asks for automatic post-session QA.
- Prompt-context injection should stay opt-in and relevant-only. When enabled, it should inject a small number of prompt-relevant learned standards, not the full memory store.
- Active modes are:
  - `web-ui-ux`: inspect a running web app through screenshots, DOM facts, browser errors, network failures, accessibility signals, and scripted flows.
  - `visual-qa`: inspect a running web app through ordered scroll screenshots for a fast visual pass, without the heavier interaction, journey, hover, or performance probes.
  - `code-review`: inspect the repository like a senior reviewer, including bugs, unnecessary complexity, setup friction, public interfaces, and missing tests.
  - `codex-session`: inspect a Codex CLI session and the repo it worked in, including prompt intent, commands, tool calls, diffs, verification, private-context risks, and learned user standards.
- Local Codex operations can live in this repo as ignored private state, but must stay separate from the public QAunxi product surface. Reset-credit snapshots, raw conversation archives, daily performance analysis, and social-post drafts belong under `.qaunxi/codex/` or another ignored private path by default.
- Codex history analysis should estimate agent usefulness from observable local signals: user frustration language, repeated correction signals, failed commands, unresolved failed verification, missing post-edit verification, and assistant correction/apology language. It should group results by day and time of day without pretending to be a scientific benchmark.
- Codex history backup should use a QAunxi-owned ignored SQLite database with exact checksummed source payloads, normalized query tables, a restore path, and full checksum verification. Do not mutate or repurpose Codex's internal live databases.
- History/model analysis must deduplicate mirrored events, exclude injected instruction blocks, distinguish child-agent work from user-facing turns, and deduplicate shared account-rate observations across concurrency before drawing conclusions.
- Social-post drafting should use derived daily summaries and visual evidence candidates, not raw transcript dumps. The primary surface should be a local browser GUI with stable IDs, platform variants, generated fallback visuals when no screenshot exists, copy actions, per-platform posted/planned/skipped tracking, and exportable status state so the user can choose, queue, post, or skip drafts without needing a hosted service.
- Visual QA should be available when the user wants Codex or QAunxi to quickly inspect a `.com` or localhost web surface by sight. It should preserve ordered screenshots with `--report` and use `--ai` as the same consent gate for model inspection.
- Web UI/UX review must actually operate the site, not only load a screenshot. It should automatically try safe, non-destructive links and controls, record whether they changed the URL or visible page state, and reserve scripted flows for deeper product-specific paths.
- Web UI/UX review should infer common customer journeys and traverse more than one safe step when possible. A first click is not enough if the customer then lands in a dead end, loop, or unclear screen.
- Web UI/UX review must find issues from reusable evidence and heuristics instead of being spoonfed one site's known failures. Site-specific findings are examples, not special cases.
- Product-relevance judgement is not hardcodeable. QAunxi should collect structured product surfaces and ask the AI judge whether each public surface, footer, banner, CTA, and flow belongs in the inferred product/audience context. Regex or phrase checks are regression guards only, not the primary judgement engine.
- Implementation details are not automatically product-relevant. Browser storage, local persistence, analytics, framework choices, debug state, and infrastructure details should be flagged on public/customer surfaces only when they affect the visible journey, trust/privacy expectations, product promise, or user task. For example, local browser storage copy is usually not relevant public messaging for a consumer language-learning app.
- Web targets can carry `productContext` and `audience` so the AI judge can evaluate relevance against current product intent without trusting an outdated README.
- Automatic post-run hooks can carry a URL so one report compares what Codex was asked to do, what Codex changed/claimed/verified, and what the actual running app or site shows.
- The UX quality bar includes smooth navigation, fixed-header collisions, muted or greyed-out primary imagery, unbalanced media with excessive empty space, small tap targets, and public copy that sounds internal, technical, or confusing to ordinary customers.
- Web UI/UX review should assume a normal non-technical consumer by default unless the product context says otherwise. This is especially important for B2C products where the reviewer must catch missing navigation, unclear next actions, and confusing public copy without being prompted.
- Click and route transitions should be measured, not guessed. Safe interaction exploration should capture frame timing under CPU throttle so laggy navigation can become a concrete finding.
- Menus, popovers, dropdowns, and locale selectors should be exercised through hover as well as click. Hovering between options must not make surrounding UI jump, resize, or reflow.
- Header and navigation chrome should stay compact and purposeful. Repeated selector labels, bulky text locale controls, or duplicate language bars are QA findings because they waste space and create visual confusion.
- Mobile review must verify the customer journey, not only the landing-page screenshot. If desktop/tablet expose primary destinations, mobile must expose those destinations or an obvious accessible menu path.
- A mobile menu only counts as a journey path if QAunxi can activate it and observe useful destinations becoming visible. A visible icon that does not reveal primary navigation is still a blocked customer journey.
- When users request a persisted audit document, it should include a separate visual review area with screenshots and inspectable evidence, so users can agree or disagree with visual findings after QAunxi has made its own judgement.
- Every persisted audit run must write into a fresh unique output directory. Reports and evidence from earlier runs are historical records and must not be overwritten by accident.
- Code review should flag product-shaping issues directly, not only syntax issues. A valid finding is redundant setup friction, with a concrete recommendation to remove it.
- The product should be credible for open source: clear license, simple onboarding, privacy-aware defaults, reproducible tests, and a crisp explanation of what evidence is collected.
- The plugin and skill should never feel like residue from private conversations. They should explain the local command path, privacy boundary, and QA workflow in general reusable terms.
- Prompt-context injection, `PostToolUse`, watch mode, and live steering are advanced opt-in behaviors. They should not define the default product experience or consume tokens constantly.

## Product Principles

- Evidence first, LLM second. The agent should gather trustworthy facts before asking an LLM to judge them.
- KISS beats configurability unless configurability clearly protects a real use case.
- Consent should be one clear gate, not a maze of questions.
- Deterministic checks should catch cheap, repeatable failures before a model spends tokens.
- Reports should be opt-in, useful to humans and machines, with stable JSON plus readable Markdown.
- New surfaces should be adapters, not special cases in the runner.
- Public docs should contain generalized principles and sanitized examples, not private conversation research.

## Roadmap Notes

- Make `qaunxi review`, post-run hooks, local reports, learning memory, and deterministic web/code/session QA reliable enough for daily use.
- Improve code-review evidence with commit-range selection, file ownership hints, and test-log ingestion.
- Keep [qa-agent-doctrine.md](qa-agent-doctrine.md) aligned with product expectations so repeated user feedback becomes reusable agent behavior.
- Add a status/explain workflow that clearly distinguishes plugin availability, skill instruction use, CLI execution, hooks, watcher state, generated reports, local memory, and AI review state.
- Keep watch/monitor workflows available as advanced use cases for users who explicitly want continuous review and accept the token/runtime cost.
- Keep Codex integration post-run first, advisory second, and steering last. Live steering must be opt-in and reserved for high-confidence failures.
- Keep learned standards private by default in QAunxi's package-local `.qaunxi/memory/` files. Public docs should receive learned rules only when the user explicitly promotes them.
- Reject injected AGENTS, skill, environment, permission, plugin, and base-instruction text before learned-memory extraction; repeated framework text is not a user preference.
- Keep local Codex ops private and explicit: bearer tokens are env-only, reset-credit responses are local snapshots, raw conversation archive refreshes require an explicit command flag, and generated social catalogues remain ignored working material unless the user intentionally publishes selected content.
- Add desktop/full-screen review only after the web and code-review modes have a clear product loop.
- Keep updating this document as user demands become public product decisions.
