# How LLMs Work and Why Agent Runs Fail

This reference describes the mechanical properties of autoregressive transformer language models that explain both strong runs and recurring agent failures. Every failure detector in `qaunxi trace` maps directly to one of these mechanisms.

## 1. Self-attention and context dilution

A transformer decoder predicts the next token by computing weighted attention over every prior token in its context window. As a session grows from 20k tokens to 200k–512k tokens, the softmax denominator absorbs more tool outputs, diffs, logs, and stale intermediate turns. Signal density drops even when total capacity has not been reached.

Empirical evaluations document this decay as **context rot** and **lost-in-the-middle** degradation:

- Performance degrades non-uniformly as input length increases, even on simple retrieval and instruction checks [https://research.trychroma.com/context-rot, read 2026-12-10, dump fetchedwebpages/small-models/2026-12-10-research-trychroma-com-context-rot.txt].
- Information placed in the middle of a long context receives lower effective attention than tokens at the very beginning or very end [https://arxiv.org/abs/2307.03172, read 2026-12-10, dump fetchedwebpages/small-models/2026-12-10-arxiv-org-abs-2307-03172.txt].
- Long agent trajectories fail through four distinct context modes: **poisoning** (treating a wrong tool output as ground truth), **distraction** (irrelevant history stealing attention from the current goal), **confusion** (too many tool schemas or options competing), and **instruction attenuation** (system and user rules losing influence with distance) [https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents, read 2026-12-11, dump fetchedwebpages/small-models/2026-12-11-anthropic-com-engineering-effective-context-engineering-for-ai-agents.txt].

`qaunxi trace` flags peak contexts at `200,000` tokens (`medium`) and `350,000` tokens (`high`) with `context-rot-threshold`, and flags long multi-topic runs with `session-topic-overload`.

## 2. KV caching and prefix stability

During inference, the serving stack stores key and value projection tensors (KV cache) for prompt prefixes that remain byte-identical across turns.

- Append-only conversations with stable system instructions and tool definitions achieve 85–95% prefix-cache hit ratios, cutting prefill latency and billed input tokens.
- Modifying early prompt text, reordering tool schemas, inserting dynamic timestamps at the start of the prompt, or pausing long enough for cache eviction invalidates the prefix and forces full prefill recomputation (`cache-thrash`).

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
| Serial round-trip overhead | `monolithic-serial-execution` | failure |
| SFT prose bias | `wall-of-text-response` | failure |
| Unverified shell handoff | `unbacked-command-handoff` | failure |
| Accumulated misalignment | `user-frustration-escalation` | failure |
