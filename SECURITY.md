# Security Policy

QAunxi captures evidence from apps and repositories. Treat reports as potentially sensitive if they include screenshots, DOM text, URLs, source excerpts, or git diffs.

## Reporting Vulnerabilities

Use GitHub private vulnerability reporting when it is enabled for this repository. If private reporting is unavailable, open a GitHub issue with a minimal reproduction and avoid posting secrets, API keys, private source, or customer data.

## Handling Evidence Safely

- Keep LLM review disabled when evidence must remain fully local.
- Enabling `--llm` or `llm.enabled` is the explicit consent point for sending evidence to the configured model provider.
- Do not commit `.qaunxi/` reports from private projects unless the contents have been reviewed.
- Store OpenAI API keys in environment variables or a secret manager, not in config files.
