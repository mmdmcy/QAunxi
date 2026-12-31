# Gemini 4 Neon and Gemini Helium Architecture Guide

Contents: [Lineup overview](#lineup-overview) · [Gemini 4 Neon (`gemini-4-neon`)](#gemini-4-neon-gemini-4-neon) · [Gemini Helium (`gemini-helium`)](#gemini-helium-gemini-helium) · [Orchestrator (planner + executor pairing)](#orchestrator-planner--executor-pairing) · [Token economics and Orchestrator cache tradeoff](#token-economics-and-orchestrator-cache-tradeoff) · [Recommended model and effort routing matrix](#recommended-model-and-effort-routing-matrix)

This document summarizes the published specifications, reasoning defaults, benchmark positioning, and harness behaviors of the Gemini 4 / Gemini Helium model lineup inside Google Antigravity, based on official documentation read on 2026-12-22 and re-synced on 2026-12-24 (23:57 UTC).

## Lineup overview

| Model | Release date | Primary role | Thinking levels | Default in Antigravity | Context window (Antigravity) |
|---|---|---|---|---|---|
| Gemini 4 Carbon | Nov 2026 | Deepest long-horizon planning | `low`, `medium`, `high` | `medium` (or planner default) | Up to 512k |
| Gemini 4 Neon | 2026-11-18 | Frontier daily coding & reasoning | `low`, `medium`, `high`, `xhigh` (`Extra`) | **`high`** (formerly `medium` in earlier CLI builds) | Up to 512k |
| Gemini 4 Hydrogen | 2026-11-12 | Fast execution & everyday edits | `low`, `medium`, `high`, `xhigh` (`Extra`) | `medium` / `high` | Up to 512k |
| Gemini Helium | 2026-12-18 | High-efficiency execution & parallel subagents | `low`, `medium`, `high`, `xhigh` (`Extra`) | **`high`** | Up to 512k |

Sources:
- Choose a model [https://antigravity.google/docs/models.md, read 2026-12-22, dump fetchedwebpages/llm-debugging/2026-12-22-antigravity-google-docs-models-md.txt; re-read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-docs-models-md.txt]
- CLI reference [https://antigravity.google/docs/cli/reference.md, read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-docs-cli-reference-md.txt]
- Effort command [https://antigravity.google/docs/cli/commands/effort.md, read 2026-12-22, dump fetchedwebpages/llm-debugging/2026-12-22-antigravity-google-docs-cli-commands-effort-md.txt]
- Releases JSON [https://antigravity.google/api/releases.json, read 2026-12-22, dump fetchedwebpages/llm-debugging/2026-12-22-antigravity-google-api-releases-json.txt; re-read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-api-releases-json.txt]

## Gemini 4 Neon (`gemini-4-neon`)

Gemini 4 Neon is positioned between Gemini 4 Carbon (deepest long-horizon work) and Gemini 4 Hydrogen (fast everyday execution) [https://antigravity.google/blog/gemini-4-neon-in-google-antigravity, read 2026-12-22, dump fetchedwebpages/llm-debugging/2026-12-22-antigravity-google-blog-gemini-4-neon-in-google-antigravity.txt].

Published benchmark and efficiency figures:

- **Artificial Analysis Intelligence Index:** 61 (#3 overall) at Extra High (`xhigh`).
- **Artificial Analysis Coding Agent Index:** 58.6 (#1 overall).
- **Zapier AutomationBench:** 56.3% (#1 overall).
- **Cost per task:** 32% lower than Carbon at its `High` thinking level.

### The Antigravity default-effort trap

Current Antigravity documentation sets **Gemini Neon's default thinking level to `High`** (alongside Gemini Helium's `High` default) [https://antigravity.google/docs/models.md, read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-docs-models-md.txt]. However, **earlier CLI builds defaulted Gemini Neon to `Medium`**, which affected historical traces and sessions explicitly switched to `Medium`. In multi-step debugging and UI sessions, `gemini-4-neon-medium` frequently skips summarized thinking and collapses hidden reasoning tokens on follow-up and closing turns, leading to:

- Post-tool "false-done" delivery turns that emit confident summaries straight from surface priors right after exit code `0`, skipping constraint checks until user pushback triggers a sudden spike in reasoning depth.
- Missed negative constraints after user pushback.
- Unexamined assumptions about what is running locally.
- Redundant file reads as contexts expand past 200k tokens.

Observed effort behavior across Neon and Helium tiers:

| Model & effort tier | Thinking allocation behavior | Summary-field quirk |
|---|---|---|
| `gemini-4-neon-medium` | Aggressive RL length penalty; frequently collapses hidden reasoning on post-tool delivery turns and emits unthinking replies | Empty summaries often reflect genuinely shallow hidden compute (dozens to low hundreds of tokens) |
| `gemini-4-neon-high` | Sustains deep reasoning across planning, architecture, and review turns before handing off or concluding | Nearly all planning/review turns populate both hidden compute and thought summaries |
| `gemini-helium-high` / `xhigh` | Adapts compute sharply: spends minimal tokens on mechanical pagination/reads, and deep hidden reasoning on hard judgment or batched execution | High-effort batched file writes may leave `"thinking"` empty while still consuming substantial hidden reasoning tokens in `output_tokens` |

## Gemini Helium (`gemini-helium`)

Gemini Helium launched on 2026-12-18 as the high-efficiency evolution for high-frequency workflows, parallel subagents, and Orchestrator execution [https://antigravity.google/blog/gemini-helium-in-google-antigravity, read 2026-12-22, dump fetchedwebpages/llm-debugging/2026-12-22-antigravity-google-blog-gemini-helium-in-google-antigravity.txt].

Published benchmark and efficiency figures:

- **Artificial Analysis Intelligence Index (v5.1):** 55 at Extra High (`xhigh`).
- **Output token reduction:** Matches Hydrogen's top intelligence score at `High` while consuming **over 40% fewer output tokens**.
- **Coding turn speed:** Up to **2x faster** at `xhigh` in internal coding tests.
- **SWE-sweep (Antigravity CLI parallel subagents):** 18.9% at `xhigh` (up from Hydrogen's 13.5%).
- **Repository discipline:** **54% fewer repeat file reads** in live internal coding tests, and improved flagging of unverified assumptions before editing.
- **Default effort in Antigravity:** **`High`**, preventing the zero-thinking drop seen with earlier CLI builds' Neon `Medium` default.

## Orchestrator (planner + executor pairing)

Antigravity's **Orchestrator** mode coordinates two models inside a single conversation [https://antigravity.google/docs/models.md, read 2026-12-22, dump fetchedwebpages/llm-debugging/2026-12-22-antigravity-google-docs-models-md.txt]:

- **Planner (`Gemini Neon High` or `Gemini Carbon High`):** Explores read-only, writes an explicit plan with re-planning triggers, reviews friction, and repairs the plan when checks fail twice.
- **Executor (`Gemini Helium High`, falling back to `Gemini Hydrogen`):** Runs searches, edits files, executes builds and tests, and verifies results against the plan.

Orchestrator avoids both extremes: spending heavy planner tokens on mechanical edits, and executing ambiguous multi-file design on a light/medium effort budget.

### Empirical thinking-depth profile in Orchestrator traces

Trace audits of live Orchestrator sessions show a sharp split between planner and executor step telemetry:

- **Planner (`gemini-4-neon-high`):** Emits visible summarized thinking on roughly **87%** of steps.
- **Executor (`gemini-helium-high`):** Emits zero visible thinking on roughly **77%** of steps and roughly **92%** of final replies, often with shallow hidden compute on closing turns. Because executor turns outnumber planner turns, naive primary-model attribution blames `gemini-helium-high` alone.

To keep attribution and gating accurate:

- `qaunxi trace analyze` and `qaunxi trace compare` bucket multi-switch planner+executor runs (`ModelSwitches >= 2`) as `orchestrator(<planner>+<executor>)`.
- `zero-thinking-complex-turn` treats high-effort mechanical tool turns with substantive hidden reasoning (`>= 150` estimated hidden tokens) as reasoned, while still flagging genuinely shallow tool turns and final replies (`< 100` estimated hidden tokens).

### Stepped Stop and user-only context notices

- **Active-turn Stop gating:** `qaunxi hook antigravity` evaluates `DetectActiveStopViolations` against the most recent edit/code-edit rather than stale resolved turn-1 edits, and ignores scratch/temp paths (`/tmp/`, `/var/tmp/`, `/scratch/`, `*.tmp`) for documentation checks. Project docs (`docs/`, `README`, `CHANGELOG`, `LICENSE`, `OPEN.md`, `notes.md`, `decisions/`) count on reads or edits; `AGENTS.md` and `SKILL.md`/skill docs count on edits, and skill doc reads count only after edits under `skills/`.
- **Per-step loop-safe markers:** Blocking Stop markers are keyed by session, detector ID, and step index (`<session>__<detector>__step<N>`), so a retried step never loops while a later turn's new violation is still caught. Context, compaction, and cost notices are never enforced on `Stop` because Antigravity `Stop` has no user-only non-blocking channel.
- **User-only `PreInvocation` and `SessionStart` notices (parent conversations only):** Never block a turn (`no terminationBehavior`, `no errorMessage`) and never send context/token/model text to the model (`systemMessage: ""` with `metadata.user_markdown`). At turn start (`invocationNum == 0`), shows one subtle inline note per trigger: idle cold-prefill resume (`>= 200k` after `>= 15m` idle, once per step), nearing auto-compaction (`>= 400k`, once per session), and approaching/past `180k` (`160k–399k`, once per session). `SessionStart` shows a user-only note when started on a `-low` or `-medium` effort model.
- **Automated `PostToolUse` output trimmer (parent conversations only):** When a tool output exceeds `16 KB` (`QAUNXI_TRIM_BYTES` overrides), writes the full raw output to `<artifactDirectoryPath>/scratch/tool-step-<stepIdx>.txt` (fallback `<stateDir>/trimmed/`) and returns a UTF-8-safe head (`6 KB`) + tail (`4 KB`) with a pointer notice so exit codes and trailing errors stay visible without flooding parent context. Instruction files (`SKILL.md`, `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `/skills/*.md`, `/rules/*.md`, `/agents/*.md`, plus comma-separated matches in `QAUNXI_TRIM_EXEMPT`) are never trimmed.

### CLI controls and async verification updates

- **Custom Orchestrator overrides (`settings.json` `orchestrator`):** On Antigravity CLI `v1.5.28+` (and App `v2.40.0+`), custom `planner` and `executor` overrides persist under the `orchestrator` object in `~/.gemini/antigravity-cli/settings.json` and can be chosen via `/model` [https://antigravity.google/docs/cli/reference.md, read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-docs-cli-reference-md.txt; https://antigravity.google/docs/models.md, read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-docs-models-md.txt].
- **`Usage Indicators` and `/thinking`:** `/config` exposes opt-in `Usage Indicators` (`usageIndicators`: `"context"` showing rounded `ctx %` aligned to the auto-compaction ceiling, `"quota"` for active model quota, and `"reset"` for reset time), previewed live on toggle in CLI `v1.5.30` [https://antigravity.google/api/releases.json, read 2026-12-24 23:57 UTC, dump fetchedwebpages/antigravity/2026-12-24-antigravity-google-api-releases-json.txt]. `/thinking [on|off]` persists `showThinking` in `settings.json` to keep streamed reasoning expanded in the transcript.
- **Async background verification tracking:** Both offline trace analysis (`scanVerification`) and live Stop gating (`DetectActiveStopViolations`) track verification commands that move into background tasks (`Tool is running as a background task with task id: <id>`). A later `system` (`SYSTEM_MESSAGE`) completion (`Task id "<id>" finished with result:` or `sender=<id>`) clears `verification-theater` only when it contains `Command exited with code 0` (case-insensitive), contains no `was canceled`, `exit status`, or non-zero exit marker, and matches the **current** latest edit rather than a stale earlier edit.

## Token economics and Orchestrator cache tradeoff

Standard paid-tier API rates per 1M tokens (as of 2026-12-25) price `gemini-helium` and `gemini-4-hydrogen` at exactly half of `gemini-4-neon` (`$1.50` vs `$3.00` input, `$0.075` vs `$0.15` cached read, `$7.50` vs `$15.00` output incl. thinking), with flat rates up to 1M tokens and a **95% cache read discount (`0.05x`)** [https://ai.google.dev/gemini-api/docs/pricing.md.txt, read 2026-12-25, dump fetchedwebpages/google-ai/2026-12-25-ai-google-dev-gemini-api-docs-pricing-md-txt.txt]. Starting January 12, 2027, cache writes on all Gemini 4 models cost `1.25x` base input in exchange for a guaranteed default 5-minute TTL, shifting the miss-to-hit ratio from **20:1 to 25:1** [https://ai.google.dev/gemini-api/docs/caching.md.txt, read 2026-12-25, dump fetchedwebpages/google-ai/2026-12-25-ai-google-dev-gemini-api-docs-caching-md-txt.txt].

Because each model maintains separate KV tensors, every Orchestrator handoff between planner (`Neon`) and executor (`Helium`) incurs an uncached cold prefill for intermediate steps the receiving model has not yet seen:

- Below **180k tokens**, Orchestrator saves cost because Helium executes mechanical loops at half the token price and fewer output tokens.
- Past **200k tokens**, frequent follow-up ping-pong (`Neon -> Helium` and `Helium -> Neon`) or resuming after an idle eviction triggers large cold prefills at full uncached rates (`20x`–`25x` cached reads). Wrapping up before 180k and delegating heavy reads to subagents prevents these spikes.

`qaunxi trace analyze` and `qaunxi trace compare` report API-equivalent costs (`EST_USD`) and flag cold-prefill spikes (`cache-invalidation-spike`) and oversized parent tool outputs (`tool-output-bloat`).

## Recommended model and effort routing matrix

| Task type | Recommended selection | Rationale |
|---|---|---|
| Multi-turn iterative coding, architecture, debugging, strict constraints | `gemini-4-neon-high` (or `gemini-4-neon-xhigh`) | Preserves single-model 95% prefix cache across follow-ups without cross-model cold prefills |
| Bounded one-shot plan-once/execute-once task (<150k total) | `Orchestrator` (Neon `High` + Helium `High`) | Saves output cost on a single execution pass; avoid long multi-turn ping-pong past 180k |
| Parallel subagents, repository mapping, code reviews, edits from a clear spec | `gemini-helium-high` or `gemini-helium-xhigh` | 40%+ fewer output tokens, 54% fewer repeat reads, 2x faster turns at `xhigh` |
| Long session approaching 180k–200k tokens | Start fresh session (any model) | Prevents context rot and compaction amnesia at 512k |
