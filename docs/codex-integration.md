# QAunxi Codex Integration

Contents: [What Codex Does With The Skill](#what-codex-does-with-the-skill) · [Local Data Model](#local-data-model) · [Common Commands](#common-commands) · [Product Guardrails](#product-guardrails)

QAunxi has one product loop: a coding agent does the work, then QAunxi reviews what it produced when the user explicitly invokes it. This document covers the Codex plugin, skill, hooks, and watcher. `qaunxi review` also reviews Claude Code sessions (read-only, from `~/.claude/projects/`); it picks whichever agent ran in the folder most recently unless `--agent codex|claude` says otherwise. Hooks and the watcher always review Codex sessions.

The integration still has layers, but they are plumbing around post-run review:

- **QAunxi CLI**: the actual runtime. `qaunxi review` captures evidence, runs checks, prints a concise summary, and writes reports only with `--report` or `--out`.
- **QAunxi plugin**: a local Codex bundle that exposes QAunxi to Codex. It points Codex at the local CLI wrapper and carries the skill instructions.
- **QAunxi skill**: the instruction file Codex reads when the user asks for QAunxi. It tells Codex which QAunxi command to run and how to treat the CLI findings or generated report.

The plugin and skill do not replace the CLI. They are a local adapter so Codex can run QAunxi consistently.

Use `qaunxi status` when you need to distinguish what is installed from what is currently running.

## What Codex Does With The Skill

When the skill is active, Codex should:

1. Prefer `qaunxi review` for post-run QA.
2. Run the local QAunxi command.
3. Read the generated `report.md` when a report was requested.
4. Summarize findings for the user.
5. Make fixes only when the user asked for fixes, then rerun QA or relevant local tests.

QAunxi findings are evidence to inspect. They are not automatic truth and should not be relayed without reading the CLI output or generated report.

## Local Data Model

QAunxi is local by default:

- deterministic checks run on the user's machine
- run reports are opt-in with `--report` or `--out` and default to QAunxi's package-local `.qaunxi/runs/`
- learned standards default to QAunxi's package-local `.qaunxi/memory/`
- raw Codex transcript evidence should stay local unless the user explicitly asks to share it

AI review is the consent boundary. Enabling `--ai`, `--llm`, or `llm.enabled` may send captured evidence to the configured model provider. Depending on the mode, that evidence can include screenshots, DOM summaries, source excerpts, git diffs, prompts, assistant messages, tool calls, command text, and command output samples.

## Common Commands

Review what Codex just did on demand:

```bash
qaunxi review
```

This uses the `quick` profile by default for core verification, privacy, and learned-standard guardrails.

Review repository changes only:

```bash
qaunxi review --code
```

Review a running web UI:

```bash
qaunxi review --url http://localhost:3000 --ai
```

URL review uses the `auto` profile by default so browser/product checks run only when a web target is actually present.

Run fast screenshot-only visual QA for a running web UI:

```bash
qaunxi review --url http://localhost:3000 --visual --ai --report
```

Visual QA scrolls the page and captures ordered screenshots for AI inspection. It skips the heavier interaction crawl, customer-journey exploration, hover checks, and performance measurements.

Review what Codex just did and the actual running web UI in one report:

```bash
qaunxi review --url http://localhost:3000 --after-codex --ai
```

Persist a full report and evidence bundle:

```bash
qaunxi review --report
```

Use profiles to choose review depth:

```bash
qaunxi review --profile release
qaunxi review --url http://localhost:3000 --profile web --ai
qaunxi review --profile deep --report
```

Explain local integration state:

```bash
qaunxi status
```

Automatic Codex hooks are advanced opt-in. Install a user-scoped hook only when QAunxi should run automatically after Codex sessions in any repo:

```bash
qaunxi codex install-hooks --scope user
```

Remove automatic hooks and return to explicit plugin/skill/CLI invocation:

```bash
qaunxi codex uninstall-hooks --scope user
```

Install a user-scoped hook with automatic frontend detection:

```bash
qaunxi codex install-hooks --scope user --auto-web --auto-web-ai
```

This detects recognized frontend packages such as Vite, Next.js, Astro, SvelteKit, Nuxt, Remix, Create React App, Angular, Vue CLI, and Parcel, then probes likely localhost ports. Browser QA is added only when a matching HTML app is already running. `--auto-web-ai` enables AI product judgement only when a frontend is detected and `OPENAI_API_KEY` is set.

Install project-scoped Codex hooks when the behavior should be limited to one repo:

```bash
qaunxi codex install-hooks --scope project
```

Hook install is post-run only. It installs a synchronous `Stop` hook using `--profile auto`, then prints a concise summary after Codex finishes. Add `--report` during hook installation when you want persisted package-local `.qaunxi/runs/<run>/report.md` files. QAunxi keeps this hook synchronous because current Codex builds skip async hooks. Prompt-context injection and live advisory hooks are advanced:

Install automatic post-run QA with browser output evidence:

```bash
qaunxi codex install-hooks --scope project --url http://localhost:3000 --ai
```

The URL and auto-web forms expect the app/dev server to already be running; QAunxi does not start persistent app servers from the Stop hook. They combine Codex-session evidence, repository evidence, browser evidence, visible content surfaces, customer journeys, learned standards, and AI product judgement from the configured or detected URL. Add `--report` to preserve screenshots and JSON/Markdown reports.

Prompt-context injection and live advisory hooks remain opt-in:

```bash
qaunxi codex install-hooks --scope project --prompt-context
qaunxi codex install-hooks --scope project --post-tool-use
```

Run one watcher pass:

```bash
qaunxi codex watch --cwd "$PWD" --once
```

## Product Guardrails

- Do not present QAunxi as a hosted service unless a hosted workflow is explicitly being used.
- Do not imply the plugin published anything. It is a local integration bundle.
- Do not enable AI review without user intent because captured evidence may leave the machine.
- Do not install automatic hooks unless the user explicitly asks for QAunxi to run after Codex sessions.
- Keep installed hooks on `auto` or `quick` unless the user explicitly asks for deeper, slower review.
- Do not leave `codex watch` running at the end of a Codex turn unless the user explicitly asked for a persistent watcher.
- Convert repeated session-specific failures into reusable checks instead of hardcoding one old conversation.
