# Operational Security Review Standards

Last updated: 2026-07-02

This document records reusable QA expectations for Codex-built operational tooling. It intentionally avoids private incident transcripts, private hostnames, private IPs, and machine-specific state.

## Review Goal

QAunxi should treat remote-access, tunnel, backup, and service-control work as security-sensitive even when there is no evidence of compromise. A tool can be functionally correct and still be unsafe if it exposes private workflows, lacks a fast pause path, depends on one access method, or leaves the user unable to recover from another device.

## Required Questions

- Is there a private fallback path if the primary remote desktop tool fails?
- Can public exposure be paused or covered quickly without deleting configuration?
- Does the paused state avoid revealing that a sensitive admin or remote-desktop surface exists?
- Are start, stop, pause, cover, and activate operations explicit and reviewable?
- Do mutating or exposure-increasing actions require a clear approval flag?
- Is off-device backup status visible, not assumed?
- Are local-only repositories, local forge data, and runtime state covered by an export or mirror plan?
- Can the user inspect status from a phone or another emergency device?
- Do tracked docs avoid leaking private hostnames, private IPs, tokens, screenshots, transcripts, or personal operational details?

## Findings To Prefer

- Flag single-point-of-failure access setups, especially when RustDesk or another remote desktop path is the only practical route.
- Flag public tunnels that expose recognizable admin, remote desktop, CI, forge, dashboard, or agent-control surfaces.
- Flag action UIs that default to executing sensitive changes instead of planning first.
- Flag backup claims that only prove a local archive exists.
- Flag docs or reports that preserve exact private incident details in GitHub-bound files.
- Flag missing service restart policies for critical access infrastructure.

## Evidence To Capture

- CLI status output for access routes and service state.
- Read-only service manager and container status.
- Backup age, encryption marker, and off-device target reachability.
- Repository remote classification: cloud-backed, local/forge-only, or no remote.
- Whether emergency commands can be run without a graphical session.

## Product Direction

Future QAunxi profiles should include an operational-security module for code-review and Codex-session modes. That module should stay evidence-first and should summarize private details generically unless the user explicitly requests a private local report.
