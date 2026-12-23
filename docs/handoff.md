# QAunxi Handoff

Last updated: 2026-07-12

This file is the editable working handoff for future sessions.

## Current Position

- QAunxi treats local Codex operations as a private extension of the repo, not a separate public product.
- Public docs describe the privacy contract; raw conversations, reset snapshots, generated social drafts, copied social assets, generated share-card visuals, generated dashboard HTML, and social-post status state stay under ignored `.qaunxi/codex/` state by default.
- Reset prediction now stores user-reported reset observations, sanitized authenticated banked-credit snapshots, and bounded public X/OpenAI-status signals under ignored `.qaunxi/codex/reset-prediction/`. Banked credits remain separate from consumed/manual reset events; the interval baseline still requires two observed consumed/manual resets and deliberately does not record speculative employee attribution.
- The supported local Codex-history backup is populated at `.qaunxi/codex/history/`. `history.sqlite3` contains exact checksummed compressed sources plus normalized query tables; `raw/` is the optional plain copy. Codex's internal SQLite databases remain untouched.
- The private findings report is `.qaunxi/codex/history/history-findings.md`. History refreshes correct subagent metadata collapse, mirrored-message duplication, and injected-context contamination before deriving metrics.
- Model recommendations are derived from the local archive at runtime and stay reversible. Tracked docs must not preserve account-specific model defaults or one user's benchmark result.
- Existing user-edited docs were already dirty before this session; do not revert unrelated edits.

## Recent Changes

- Added external PDF deliverable QA doctrine + case (`docs/qa-agent-doctrine.md`, `docs/cases/external-pdf-deliverable-qa.md`) and promoted related global memory standards from a 2026-07-31 client PDF review (whitespace, internal meta, caption verdicts, style, fix-the-class).
- Added example document-QA config: `docs/cases/client-pdf.qaunxi.config.example.json`.
- Added `qaunxi codex resets` to fetch ChatGPT Codex reset-credit expiry data with a bearer token from an environment variable.
- Added `qaunxi codex reset-prediction log`, `collect`, and `predict` for a local reset-event log, Playwright public-signal collection, and a transparent interval/signal baseline.
- Added `qaunxi codex reset-prediction account-check`, a read-only local app-server account check that logs available banked reset credits and sanitized grant/expiry timing without consuming one.
- Added `qaunxi codex history analyze` to scan local Codex rollout logs, group session quality by day/time bucket, score frustration and mistake signals heuristically, copy selected visual evidence into a social-assets catalogue, generate stable post IDs/platform variants, write a browser dashboard, and optionally archive raw logs.
- Made a QAunxi-owned SQLite archive and quantitative findings report default outputs of history analysis; added exact restore and full compressed-payload verification commands.
- Added turn-level model, reasoning-effort, token, duration, correction, child-agent, and rate-limit observations. Shared allowance movement is deduplicated across concurrent threads before reporting.
- Fixed history/memory ingestion so the first rollout metadata block wins, mirrored Codex events are deduplicated, and injected instruction/context blocks cannot become learned user standards.
- Added `qaunxi codex socials list/show/status` to browse generated social drafts, print copy/paste text for a platform, and track per-platform workflow status locally.
- The browser dashboard at `.qaunxi/codex/history/social-dashboard/index.html` is the preferred surface for browsing and testing generated social posts. It filters generic secret/private signals plus configured private terms before rendering and has per-platform Planned/Posted/Skipped/Reset buttons plus status import/export.
- Recent public-safe drafts that do not have screenshot evidence receive generated share-card PNGs under `.qaunxi/codex/history/social-generated-visuals/`.
- Added public README, product-vision, and architecture notes for the local Codex ops privacy boundary.
- Archive refreshes use `qaunxi codex history analyze --archive-raw --no-social --timezone <IANA-timezone>`; SQLite and raw archives are intentionally ignored and local-only.
- Controlled model comparisons belong in private local evidence. Public findings describe the comparison method and caveats without retaining account-specific models, fixtures, timings, or token totals.
- Private state now enforces owner-only POSIX modes (`0700` directories and `0600` files) and migrates existing history/reset state on refresh.

## How To Extend Safely

- Keep bearer tokens env-only and never write them into snapshots, docs, logs, or reports.
- Keep raw transcripts and generated personal/social working material ignored by git.
- Keep account status, rate-limit percentages, session IDs, and other machine/account details out of tracked docs; retain them only in local notes when needed.
- Promote only generalized QA rules from private analysis into tracked docs or learned standards.
- Treat the daily quality score and small model-harness samples as practical local signals, not broad model benchmarks.
- Keep account-wide allowance observations separate from per-thread tokens. Concurrent child agents see the same account status, so naive percentage summation double-counts usage.

## Verification Baseline

```bash
npm test
npm run typecheck
git diff --check
```

## Known Loose Ends

- The history analysis remains heuristic. The corrected deterministic dataset is suitable for trend detection, but controlled model comparisons still need matched representative tasks.
- Model samples can be sparse and task-mismatched. Require representative comparable turns before changing a durable default.
- Reset-credit fetching depends on an authenticated ChatGPT bearer token and a private ChatGPT endpoint that may change.
- Public X scraping depends on the visible page shape and may return only a partial timeline or fail when X requires login; status-history entries are historical correlation signals, not proof of account-specific resets.
- Social catalogue generation copies existing QAunxi screenshots when available and generates fallback share-card PNGs when not; video/GIF capture and direct social-platform publishing are not implemented yet.
