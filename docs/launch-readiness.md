# Public Release Readiness

This is a practical checklist for preparing QAunxi for a public or open-source release. It is not legal advice.

## Current Positioning

QAunxi is an evidence-first outside QA layer for AI coding-agent output. It captures real evidence from a web UI, local document deliverable, repository, or Codex session, runs deterministic checks, and optionally asks an LLM judge to review the same bounded evidence.

The core pitch is simple: do not trust generated software because it compiled; inspect what was actually produced and whether it makes sense for the product and user.

## Release Checklist

- License is present and intentional.
- `README.md` explains installation, modes, reports, local defaults, and LLM consent.
- `docs/codex-integration.md` explains the difference between the CLI, Codex plugin, skill, hooks/watch mode, reports, and learned memory.
- `SECURITY.md` explains how to handle sensitive evidence and report vulnerabilities.
- `.gitignore` excludes generated reports, build output, dependencies, coverage, local Codex files, and logs.
- Example config files use placeholders, not real customer or deployment data.
- Tests and the type check (`npm run typecheck`) pass before publishing.
- Document QA remains deterministic/local by default and does not persist extracted document text.
- Secret scanning runs before publishing.

## Public-Export Checklist

Before creating a public copy:

- Exclude `private/`.
- Exclude `.qaunxi/`, `.codex/`, `dist/`, `node_modules/`, coverage output, logs, and local config files.
- Check for absolute local paths, customer names, private infrastructure names, raw transcript text, secrets, API keys, and access tokens.
- Replace private strategy with public product principles.
- Verify the CLI help and README do not imply QAunxi is running when only the plugin or skill is available.

## Privacy And Consent

- Deterministic review is local.
- LLM review sends captured evidence to the configured provider.
- `--ai`, `--llm`, or `llm.enabled` is the consent gate for external model review.
- Opt-in generated reports can include screenshots, DOM text, URLs, source excerpts, git diffs, Codex prompts, commands, and command output samples depending on mode.
- Users should review `.qaunxi/` reports before committing or sharing them when they choose to persist reports.
