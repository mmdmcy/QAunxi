---
name: qaunxi
description: Outside QA, trace debugging, playbook regression testing, and hooks for AI coding agents (Antigravity/Gemini, Codex, Claude Code) and AI-built software - covering running web apps, documents and PDFs, repository changes, and agent transcripts with evidence-backed reports and screenshots. Use after a meaningful UI or web change, before telling the user something is done, live, sent or ready, when an agent run went wrong, looped, bloated past 160k–200k tokens (400k near-compaction), or when comparing models/effort levels and preventing repeat failures.
---

# QAunxi

You do the work; QAunxi reviews whether the result is fit for its audience,
with evidence. Run it, read its report, fix whole classes of issues at once,
then run it again.

## Before you judge anything (`qaunxi review` only)

For native `qaunxi trace` commands, skip browser diagnostics and memory lookup.

- `qaunxi doctor` checks Node.js, the browser it drives and the rest. Fix
  what it reports first.
- `qaunxi codex memory list` shows the standards learned from this user's
  earlier QA corrections. Read them before reviewing; they outrank your own
  taste. To add one, write a single short, generic rule
  (`qaunxi codex memory add "Never commit .env files."`); QAunxi refuses
  pasted messages and anything about private life.

## Run a review

`qaunxi review` checks running web apps, documents, repository changes, and
Claude Code or Codex transcripts.
For Antigravity/Gemini, Codex, Claude Code, and generic JSONL transcripts, use
`qaunxi trace` (`health`, `verify`, `analyze`, `compare`).

| What | Command |
|---|---|
| A running web app (desktop and phone sizes) | `qaunxi review --url http://localhost:3000 --out DIR` |
| Only scrolling screenshots, faster | `qaunxi review --url URL --visual --out DIR` |
| A document, PDF or folder | `qaunxi review --documents PATH --out DIR` |
| A repository's changes (run inside it) | `qaunxi review --code --out DIR` |
| What the last agent session in this folder did, plus the repo (Codex or Claude Code, newest wins) | `qaunxi review --out DIR` |
| A specific agent or session | `qaunxi review --agent claude --out DIR`, `--agent codex`, `--session ID` |

- `--out DIR` writes the run into DIR: `report.json`, `report.md` for a
  person, and screenshots and evidence per target and viewport. Without
  `--out` or `--report` nothing is written.
- `--visual` runs no checks, so it always passes: look at the screenshots
  yourself.
- `--ai` adds QAunxi's AI judge. It needs an API key and sends evidence off
  the machine, so use it only when the user agrees.

## Read the result

- `report.json` → `summary.status` is `pass`, `warn` or `fail`, and
  `summary.findingCounts` counts them by severity. The command exits 1 on
  `fail`.
- `targets[].findings[]` hold `severity`, `title`, `detail`,
  `recommendation`, `viewport` and `evidence`; `targets[].browserEvidence[]`
  hold the `screenshotPath`s.
- Fix the most severe findings first, and every similar case in the same
  pass, then run the same review again.
- Open the screenshots and look. A clean report is not proof that the page
  or document reads well.

## Before you say done, live, sent or fixed

`qaunxi review` checks your own session for the common ways a "done" turns
out wrong, and the list below is what it looks for. Do these before the
claim, not after the user asks:

- Visual change: open the result after the last edit, at desktop and phone
  size, and look at the screenshot. A build or a grep is not proof.
- Interactive UI or agent flows: exercise real user interactions (mobile
  virtual-keyboard `visualViewport` shrink/scroll, multi-step tool-calling
  turns, mid-turn reload/reconnect), not only static screenshots or 1-word
  echo prompts.
- "Live": open or fetch the live URL after the last push or deploy. "Pushed":
  nothing left ahead of the upstream. "Sent": the sent item exists.
- "Missing" or "nobody replied": search first and say where you looked.
- Numbers: recompute from the source, compare equal periods, cite the source.
- One bug found: fix every similar case and every part of the request.
- A step failed: retry, then try another route, before handing it back.
- A step your tools and instructions allow: do it instead of asking the user.
- The user says it is still broken: look again with direct evidence first.

Findings such as `visual-change-not-looked-at`, `live-claim-without-check`,
`pushed-claim-but-ahead` or `repeated-correction` in `report.json` mean one
of these was skipped. Fix it and run the review again.

## Documents and PDFs for other people

1. Run the document review.
2. Render every page (`pdftoppm -r 80 FILE.pdf OUT/page`) and look at each:
   whitespace, blank pages, figures that belong together, readable captions,
   page flow.
3. Nothing internal in an external document: no tool or process notes,
   repository paths or draft remarks. Write for the reader: their tone, the
   channel's length and conventions, nothing they cannot know or act on.
4. Fix, render and check again before telling the user it is ready.

## Trace debugging, playbook & hooks

`qaunxi trace` (`health`, `verify`, `analyze`, `compare`, and
`scan`/`diff`/`pin`/`ui`) inspects real session transcripts across
Antigravity/Gemini, Codex, Claude Code, and generic JSONL with deterministic
failure and keeper detectors (whereas `qaunxi review` covers web apps,
documents, repos, and Claude Code/Codex transcripts):

```sh
qaunxi trace scan --provider all --limit 20
qaunxi trace analyze <session-id>
qaunxi trace analyze <session-id> --format html --out /tmp/audit.html --redact-paths
qaunxi trace compare --provider antigravity
qaunxi trace diff <bad-session> <improved-session>
qaunxi trace pin --id no-zero-thinking --kind failure --detector zero-thinking-complex-turn \
  --title "No zero-thinking on complex turns" --fix "Use single-model High/xhigh effort (or bounded Orchestrator <150k)"
qaunxi trace pin --id stay-under-200k --kind failure --rule "max_context_tokens<=200000" \
  --title "Stay under 200k tokens"
qaunxi trace pin --id keep-focused --kind keeper --detector focused-session-hygiene \
  --title "Keep focused session under 150k"
qaunxi trace verify <session-id>   # exit 0 clean, 1 regressed/drifted
qaunxi trace health --format json  # read-only drift check (exit 0, findings[])
qaunxi trace ui --addr 127.0.0.1:8787
```

Wire `qaunxi hook antigravity` for `SessionStart` (subtle user-only notice on
`-low`/`-medium` default models), `PreInvocation` (non-blocking user-only
`metadata.user_markdown` notices at turn start starting at `160k`, with
`180k–200k` advisory and `>=15m` idle `>=200k` resume notices plus `>=400k`
near-compaction; never blocks or sends context/token text to the model), `PostToolUse` (auto-trims
`>16 KB` parent tool outputs while saving the full file to scratch, skipping
`SKILL.md`/`AGENTS.md`/`GEMINI.md`/`CLAUDE.md` and `/skills/*.md`/`/rules/*.md`),
and `Stop` (active-turn gate with per-step marker re-arming on
`verification-theater`, `negative-constraint-violation`,
`unbacked-command-handoff`, and `undocumented-behavior-change` when pinned,
ignoring `/tmp` and scratch paths; never blocks Stop for context, compaction,
or cost).
`qaunxi trace analyze` and `qaunxi trace compare` estimate API-equivalent USD
cost (`EST_USD`), flag repeated model-switch/idle cold prefills
(`cache-invalidation-spike`) and oversized parent tool outputs
(`tool-output-bloat`), and group mixed planner/executor sessions as
`orchestrator(<planner>+<executor>)`. The native
binary stores `playbook.json` and `hook-state/` under `$QAUNXI_STATE_DIR`
(default `~/.qaunxi`). Key rules learned from traces:

- Prefer a single High/xhigh model across multi-turn sessions to preserve
  prefix-cache reuse; use Orchestrator only for bounded one-shot tasks under
  150k tokens.
- Treat `160k` start, `180k–200k` advisory, `>=15m` idle `>=200k` resume, and
  `400k` near-compaction warnings as user-only notices (not hard blockers or
  automatic wrap-up commands); isolate large reads in subagents when sessions
  grow.
- Always run a passing (`exit 0`) verification command after the final file
  edit before claiming done.
- Phrase constraints positively (what to build) rather than repeating negated
  nouns.

## Notes

- Local by default: only `--ai` sends anything out.
- QAunxi does not replace the user's judgement; it keeps known mistakes from
  coming back.
