# Reusable LLM Debugging Methodology

`qaunxi trace` turns vague frustration with an LLM or agent run into repeatable, evidence-backed engineering. Every bad run produces a pinned regression check; every strong run produces a pinned retention check ("keeper").

## The 7-step loop

1. **Discover traces (`scan`)**
   List available sessions across Antigravity, Codex, Claude Code, or generic JSONL directories:
   ```sh
   qaunxi trace scan --provider all --limit 25
   ```
2. **Analyze telemetry and detectors (`analyze`)**
   Inspect health score, peak context, compactions, thinking coverage, prefix-cache hit ratio, duplicate reads, tool errors, failures, and keepers:
   ```sh
   qaunxi trace analyze <session-id>
   qaunxi trace analyze <session-id> --format html --out audit.html
   qaunxi trace analyze <session-id> --format json
   ```
3. **Compare models and effort levels (`compare`)**
   Aggregate metrics across every scanned session by primary model ID to separate model behavior from single-session noise:
   ```sh
   qaunxi trace compare --provider antigravity
   ```
4. **Isolate the root cause across 5 layers**
   Map each detector finding to the lowest layer that fixes it permanently:
   - **Model / Effort layer:** e.g. Neon `Medium` dropping to zero thinking -> switch to `High` / `xhigh` or Orchestrator.
   - **Context / Memory layer:** e.g. >200k context rot or compaction amnesia -> wrap up earlier, isolate reads in subagents.
   - **Instruction / Rule layer:** e.g. negative-constraint inversion -> rewrite rules as positive target shapes.
   - **Tool / Harness layer:** e.g. repeated read thrash or serial streaks -> batch parallel calls, return concise structured output.
   - **Verification / QA layer:** e.g. verification theater -> require exit-0 verification after the final edit before claiming done.
5. **Pin failures and keepers (`pin`)**
   Save recurring failure signatures (so they fail verification if they return) and strong patterns (so drift is caught immediately):
   ```sh
   qaunxi trace pin --id no-compaction --kind failure --detector compaction-amnesia \
     --title "No mid-session compaction" --fix "Wrap up before 180k context tokens"

   qaunxi trace pin --id keep-verified-done --kind keeper --detector verified-before-done \
     --title "Always verify before claiming done"
   ```
   Metric threshold rules are also supported with `--rule`:
   `max_context_tokens<=200000`, `compaction_count==0`, `thinking_coverage>=0.70`, `cache_hit_ratio>=0.85`, `duplicate_reads<=3`, `frustration_turns==0`.
6. **Diff before vs after (`diff`) and verify (`verify`)**
   Compare a baseline bad run against an improved run, then gate future runs with `verify` (exits `0` when clean, `1` when any failure regresses or keeper drifts):
   ```sh
   qaunxi trace diff <bad-session> <improved-session>
   qaunxi trace verify <new-session>
   ```
7. **Run blinded ablations (`experiment score`)**
   Test prompt, rule, or model changes across three arms (`C` minimal, `B` domain, `A` full) using blinded scores. `experiment score` applies leak and build gates and escalates from `C -> B -> A` only when the median gain meets `--min-gain`:
   ```sh
   qaunxi trace experiment score trials.json --min-gain 2.0
   ```

## Active runtime hooks

Antigravity supports `SessionStart` and `Stop` hooks in `~/.gemini/config/hooks.json` [https://antigravity.google/docs/hooks.md, read 2026-12-23, dump fetchedwebpages/llm-debugging/2026-12-23-antigravity-google-docs-hooks-md.txt]. Wire `qaunxi hook antigravity` to enforce lessons automatically:

- **`SessionStart`:** warns when a session starts on a `-low` or `-medium` effort model so complex work switches to Orchestrator or `High`/`xhigh` early.
- **`Stop`:** runs a loop-safe check on the live transcript for active unresolved `verification-theater`, `negative-constraint-violation`, `unbacked-command-handoff`, and `undocumented-behavior-change` (when pinned, skipping `/tmp` and scratch paths; skill doc reads clear it only after edits under `skills/`), keying markers per step so a later turn's new violation still fires. Context-rot guards step at 180k, 260k, and 340k tokens (or after compaction), firing only the highest un-marked crossed threshold so a jump past multiple levels warns once.

Both handlers fail open with valid JSON (exit `0`) and skip subagent stops (`conversationId != rootConversationId`).

## Visual inspection

Start the local all-in-one single-page inspector to explore timelines, click markers straight to steps, filter zero-thinking or error steps, compare models, and pin cases with one click:

```sh
qaunxi trace ui --addr 127.0.0.1:8787
```

## Privacy and safety

- All parsing and storage runs locally with zero network calls and zero third-party dependencies.
- Secret values (`API_KEY=...`, `TOKEN=...`, `PASSWORD=...`, `Bearer ...`, `sk-...`, `AIza...`, `ghp_...`) are redacted automatically during parsing.
- Pass `--redact-paths` to `qaunxi trace analyze` to replace home directory prefixes with `~` before sharing a report.
