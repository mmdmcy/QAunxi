# How LLMs Work and Why Agent Runs Fail

Contents: [1. Self-attention and context dilution](#1-self-attention-and-context-dilution) · [2. KV caching, prefix order, and token economics](#2-kv-caching-prefix-order-and-token-economics) · [3. Autoregressive decoding and self-conditioning](#3-autoregressive-decoding-and-self-conditioning) · [4. Compaction amnesia](#4-compaction-amnesia) · [5. Post-training effects: RLHF, RLVR, and sycophancy](#5-post-training-effects-rlhf-rlvr-and-sycophancy) · [6. Test-time compute, thinking-stop policy, and hidden tokens](#6-test-time-compute-thinking-stop-policy-and-hidden-tokens) · [7. Multi-agent isolation](#7-multi-agent-isolation) · [Failure detector mapping](#failure-detector-mapping)

This reference describes the mechanical properties of autoregressive transformer language models that explain both strong runs and recurring agent failures. Every failure detector in `qaunxi trace` maps directly to one of these mechanisms.

## 1. Self-attention and context dilution

A transformer decoder predicts the next token by computing weighted attention over every prior token in its context window. As a session grows from 20k tokens to 200k–512k tokens, the softmax denominator absorbs more tool outputs, diffs, logs, and stale intermediate turns. Signal density drops even when total capacity has not been reached.

Empirical evaluations document this decay as **context rot** and **lost-in-the-middle** degradation:

- Performance degrades non-uniformly as input length increases, even on simple retrieval and instruction checks [https://research.trychroma.com/context-rot, read 2026-12-10, dump fetchedwebpages/small-models/2026-12-10-research-trychroma-com-context-rot.txt].
- Information placed in the middle of a long context receives lower effective attention than tokens at the very beginning or very end [https://arxiv.org/abs/2307.03172, read 2026-12-10, dump fetchedwebpages/small-models/2026-12-10-arxiv-org-abs-2307-03172.txt].
- Long agent trajectories fail through four distinct context modes: **poisoning** (treating a wrong tool output as ground truth), **distraction** (irrelevant history stealing attention from the current goal), **confusion** (too many tool schemas or options competing), and **instruction attenuation** (system and user rules losing influence with distance) [https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents, read 2026-12-11, dump fetchedwebpages/small-models/2026-12-11-anthropic-com-engineering-effective-context-engineering-for-ai-agents.txt].

`qaunxi trace` flags peak contexts at `200,000` tokens (`medium`) and `350,000` tokens (`high`) with `context-rot-threshold`, and flags long multi-topic runs with `session-topic-overload`.

## 2. KV caching, prefix order, and token economics

During inference, the serving stack stores key and value projection tensors (KV cache) for prompt prefixes that remain byte-identical across turns.

- Append-only conversations with stable system instructions and tool definitions achieve 85–95% prefix-cache hit ratios, cutting prefill latency and billed input tokens (`cache-thrash` flags ratios under 50%).
- Implicit caching is enabled automatically on Gemini 2.5 and newer models with zero storage fees and a 4,096-token floor on Gemini 4; in-memory RAM cache lasts up to 24 hours best-effort, and Gemini 4 may also serve evicted prefixes from encrypted durable SSD cache for up to 12 hours at the same 95% read discount [https://ai.google.dev/gemini-api/docs/caching.md.txt, read 2026-12-25, dump fetchedwebpages/google-ai/2026-12-25-ai-google-dev-gemini-api-docs-caching-md-txt.txt].

### Gemini 4 four-layer prompt serialization order

Implicit caching matches from token 0 onward; the first changed token invalidates everything below it [https://ai.google.dev/gemini-api/docs/caching.md.txt, read 2026-12-25, dump fetchedwebpages/google-ai/2026-12-25-ai-google-dev-gemini-api-docs-caching-md-txt.txt]:

1. **Model configuration and built-in server tools** (`thinking_level` sits first — changing it invalidates 100% of the prefix).
2. **Tools and function declarations** (serialized **before** `system_instruction`; built-in tools, then `tool_search` and deferred tools sorted by name, then custom functions, then non-deferred MCP tools).
3. **`system_instruction`** (static developer prompt).
4. **Conversation history and latest user `input`** (volatile timestamps, request IDs, JSON schema, and grounding context land here).

The six documented cache invalidators are: changing `thinking_level` mid-session, mutating or reordering non-deferred `tools`, placing volatile IDs/timestamps in `system_instruction`, reordering JSON keys or file arrays, omitting `tools`/`system_instruction`/`generation_config` on follow-ups, and stripping `thought` or tool `signature` fields in stateless replay.

### Standard API pricing and miss-to-hit cost math

Published Standard paid-tier USD rates per 1M tokens as of 2026-12-25 [https://ai.google.dev/gemini-api/docs/pricing.md.txt, read 2026-12-25, dump fetchedwebpages/google-ai/2026-12-25-ai-google-dev-gemini-api-docs-pricing-md-txt.txt]:

| Model | Context tier | Input | Cached read | Output (incl. thinking) | Cache discount |
|---|---|---:|---:|---:|---:|
| `gemini-4-carbon` | flat up to 1M | $4.00 | $0.20 | $20.00 | 95% (`0.05x`) |
| `gemini-4-neon` | flat up to 1M | $3.00 | $0.15 | $15.00 | 95% (`0.05x`) |
| `gemini-helium` | flat up to 1M | $1.50 | $0.075 | $7.50 | 95% (`0.05x`) |
| `gemini-4-hydrogen` | flat up to 1M | $1.50 | $0.075 | $7.50 | 95% (`0.05x`) |
| `gemini-3.1-pro-preview` | `<= 200k` / `> 200k` | $2.00 / $4.00 | $0.20 / $0.40 | $12.00 / $18.00 | 90% (`0.10x`) |

Because cached reads cost `0.05x` of input on Gemini 4, a single cold prefill costs **20× more** than a cache hit on the same prefix. Even in a session with a 93% cache hit rate, the remaining 7% of uncached tokens typically dominates total input spend.

Starting **January 12, 2027**, Gemini 4 cache writes are billed at **`1.25x`** the base input rate (e.g., `$3.75/1M` on Neon, `$1.875/1M` on Helium, `$5.00/1M` on Carbon) in exchange for a guaranteed default minimum **5-minute TTL** for the 95% read discount (`0.05x`), raising the miss-to-hit ratio from **20:1 to 25:1** (`cache_control: {"mode": "off"}` opts out on one-shot requests) [https://ai.google.dev/gemini-api/docs/caching.md.txt, read 2026-12-25, dump fetchedwebpages/google-ai/2026-12-25-ai-google-dev-gemini-api-docs-caching-md-txt.txt].

On subscription plans, rolling 5-hour and weekly quotas correlate with total agent compute/token work, and overage AI credits bill at standard Gemini Enterprise consumption pricing [https://antigravity.google/docs/plans.md, read 2026-12-25, dump fetchedwebpages/antigravity/2026-12-25-antigravity-google-docs-plans-md.txt]. Keeping the active working set lean via targeted reads, `/compact <focus>`, `/btw`, and isolated subagents directly reduces both latency and quota consumption [https://antigravity.google/docs/learn/context-and-tokens.md, read 2026-12-25, dump fetchedwebpages/antigravity/2026-12-25-antigravity-google-docs-learn-context-and-tokens-md.txt].

`qaunxi trace` reports API-equivalent costs per session and model (`EST_USD`), flags repeated cold prefills from model switches or idle eviction (`cache-invalidation-spike`), and flags unbounded tool outputs entering parent context (`tool-output-bloat`).

## 3. Autoregressive decoding and self-conditioning

Each emitted token becomes permanent input for every subsequent step. A model cannot silently revise an earlier wrong hypothesis without explicitly contradicting tokens already in its context.

This creates **self-conditioning**:

- Once an agent edits a file based on a flawed mental model or retries a broken shell command after an error, the context contains multiple reinforcing examples of that wrong direction.
- Tool error loops (`tool-error-cascade`) emerge when the model conditions on its previous failing call and emits minor syntax variations instead of pausing to inspect state read-only.

## 4. Compaction amnesia

Agent harnesses prevent hard context-window overflows by summarizing older history into a checkpoint once token usage approaches the active ceiling (for example, 512k tokens in Antigravity). Summarization is inherently lossy:

- Exact user constraints, verbatim negative requirements, exact error traces, and subtle file offsets are compressed into prose summaries.
- Subsequent turns continue smoothly while quietly violating rules established before the checkpoint.

`qaunxi trace` detects compaction drops when planner context falls by more than 35% between consecutive steps (`>= 50k` baseline) or when an explicit `CHECKPOINT` event appears (`compaction-amnesia`).

## 5. Post-training effects: RLHF, RLVR, and sycophancy

Modern coding models undergo supervised fine-tuning (SFT) followed by reinforcement learning from human feedback (RLHF) and verifiable rewards (RLVR). These stages produce predictable failure biases:

- **Verification theater (optimism bias):** Reward models favor confident, helpful closure text ("Done — fixed and verified"). When no passing verification command is required before replying, models emit completion claims immediately after editing (`verification-theater`).
- **Sycophancy:** Models tend to validate a user's framing or switch approaches abruptly after pushback instead of checking live evidence first.
- **Verbose prose defaults:** SFT corpora over-represent long structured explanations, pushing models toward text walls instead of concise summaries or visual artifacts (`wall-of-text-response`).
- **Negative-constraint inversion:** Attention amplifies concrete nouns even under negation. A prompt saying "do not build a PowerPoint" strongly activates slide/card/deck representations unless replaced by a positive structural target ("single live viewport with inline SVG overlay") and enforced by a deterministic check (`negative-constraint-violation`).

## 6. Test-time compute, thinking-stop policy, and hidden tokens

Reasoning models allocate hidden internal tokens ("thinking") before emitting tool calls or user-facing text. Thinking tokens act as serial scratchpad compute where the model can:

1. Check constraints and negative rules before selecting a tool or output format.
2. Evaluate multiple hypotheses instead of committing to the first high-probability continuation.
3. Reject unverified assumptions before mutating files.

### Logged thought summaries vs hidden reasoning tokens

In agent transcripts, `output_tokens` counts both **hidden reasoning tokens** and **visible output/tool-call tokens**, whereas a `"thinking"` text field often records only a **human-readable summary**. An empty summary field can mean either:

- **Unsummarized compute:** the model still spent substantial hidden reasoning tokens during a mechanical or batched turn (for example, `output_tokens` far exceeds the visible tool-call payload).
- **Collapsed compute:** the model genuinely emitted very few hidden reasoning tokens (for example, `output_tokens - estimated_visible_tokens < 50–170`), jumping almost straight to surface text.

Separating summary omission from true hidden-token collapse avoids misclassifying efficient high-effort executors while still catching shallow reflexes.

### Adaptive thinking-stop policy and the post-tool "false-done" spike

Reasoning models do not allocate a fixed thinking budget per turn. Reinforcement learning trains an adaptive stop policy that emits `</thought>` once internal confidence crosses a threshold balanced against a thinking-length penalty determined by the effort tier (`low`, `medium`, `high`, `xhigh`).

This creates a sharp failure pattern on agentic closing turns:

1. A build, script, or edit tool returns exit code `0`.
2. The stop policy classifies the follow-up turn as low-difficulty ("just summarize the result") and applies an aggressive `low`/`medium` length penalty.
3. Hidden thinking collapses before the model checks the delivered artifact against earlier user constraints, negative rules, or UX expectations.
4. At high context depth (for example, 250k–400k tokens), context rot masks the contradiction, keeping internal confidence artificially high until explicit user pushback forces a sudden 10×–17× rebound in hidden reasoning tokens.

Because internal confidence peaks on the exact turn that requires adversarial self-critique, verification cannot rely on the model deciding to think harder on its own. Deterministic external `Stop` hooks (such as `qaunxi hook antigravity`) move the closing check out of the model's stop policy and force a continuation when a pinned regression (`verification-theater`, `negative-constraint-violation`, `unbacked-command-handoff`) or context ceiling is hit.

When a reasoning model runs at `low` or `medium` effort, many turns collapse to **0 summarized thinking** (and minimal hidden compute) on routine-looking tool follow-ups, even when the turn is complex or follows a user correction (`zero-thinking-complex-turn`, `thinking-budget-mismatch`).

## 7. Multi-agent isolation

Independent subagents run inside fresh, bounded context windows. Isolating repository exploration, per-item audits, or blinded evaluations into separate subagents keeps the parent context lean, preserves attention sharpness, and lets checks execute in parallel (`isolated-subagent-delegation`).

## Failure detector mapping

| Mechanism | Detector ID | Signal type |
|---|---|---|
| Zero test-time compute | `zero-thinking-complex-turn` | failure |
| Effort below task complexity | `thinking-budget-mismatch` | failure |
| Context dilution (>200k / >350k) | `context-rot-threshold` | failure |
| Lossy history compression | `compaction-amnesia` | failure |
| Multi-topic distraction | `session-topic-overload` | failure |
| Negated noun priming | `negative-constraint-violation` | failure |
| RLHF optimism bias | `verification-theater` | failure |
| Self-conditioned error loops | `tool-error-cascade` | failure |
| Memory loss / re-reading | `duplicate-read-thrash` | failure |
| KV prefix invalidation | `cache-thrash` | failure |
| Cold-prefill spikes (switch/idle) | `cache-invalidation-spike` | failure |
| Unbounded tool outputs | `tool-output-bloat` | failure |
| Code change without docs check | `undocumented-behavior-change` | failure |
| Serial round-trip overhead | `monolithic-serial-execution` | failure |
| SFT prose bias | `wall-of-text-response` | failure |
| Unverified shell handoff | `unbacked-command-handoff` | failure |
| Accumulated misalignment | `user-frustration-escalation` | failure |
