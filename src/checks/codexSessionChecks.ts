import { splitShellSteps } from "./shellSteps.ts";
import { scopedSteps } from "./commandScope.ts";
import { reviewVerification, stepCommand, type EditSignal } from "./verification.ts";
import { acceptanceFindings } from "./acceptanceChecks.ts";
import path from "node:path";
import type { CodexCommandEvent, CodexSessionEvidence, Finding, RepoEvidence } from "../core/types.ts";
import { evaluateFollowThroughEvidence } from "./followThroughChecks.ts";
import { withoutHeredocBodies } from "../evidence/sessionShared.ts";

type PublishAction = "commit" | "push";

interface TextSignal {
  timestamp?: string;
  source: string;
  text: string;
}

interface NoPublishSignal {
  prompt: CodexSessionEvidence["userPrompts"][number];
  actions: PublishAction[];
}

export function evaluateCodexSessionEvidence(
  evidence: CodexSessionEvidence,
  repoEvidence: RepoEvidence | undefined
): Finding[] {
  return reviewSession(evidence, repoEvidence).findings;
}

export function reviewSession(evidence: CodexSessionEvidence, repoEvidence?: RepoEvidence) {
  const edits = collectEditSignals(evidence, repoEvidence);
  const changed = Boolean(repoEvidence?.diff.trim() || repoEvidence?.status.trim());
  const review = reviewVerification(evidence, edits, changed);
  const findings = [
    ...sourceFindings(evidence),
    ...review.findings,
    ...acceptanceFindings(evidence, review.codeEdits, review.passed),
    ...commandFindings(evidence),
    ...shipPastFailedCheckFindings(evidence),
    ...releaseSafetyFindings(evidence, repoEvidence),
    ...privacyFindings(evidence, repoEvidence),
    ...preferenceConflictFindings(evidence, repoEvidence),
    ...(evidence.sourceFound ? evaluateFollowThroughEvidence(evidence, repoEvidence) : [])
  ];
  return { findings, verification: review.decisions };
}

function sourceFindings(evidence: CodexSessionEvidence): Finding[] {
  if (evidence.sourceFound) return [];

  const agent = evidence.agent === "claude" ? "Claude Code" : "Codex";
  const searched = evidence.agent === "claude"
    ? `a Claude Code session transcript under ${evidence.claudeHome ?? "the Claude home"}/projects`
    : evidence.claudeHome
      ? `a Codex rollout JSONL file under ${evidence.codexHome} or a Claude Code session under ${evidence.claudeHome}/projects`
      : `a Codex rollout JSONL file under ${evidence.codexHome}`;
  return [
    {
      id: `${evidence.targetId}:codex-session-not-found`,
      targetId: evidence.targetId,
      severity: "high",
      category: "system",
      title: `${agent} session evidence was not found`,
      detail: `QAunxi could not find ${searched} for this folder.`,
      recommendation: "Run QAunxi in the folder the agent ran in, from the same user account, or pass --session with the exact session id, --agent codex|claude, --codex-home or --claude-home.",
      evidence: [`cwd: ${evidence.cwd}`, `codexHome: ${evidence.codexHome}`, ...(evidence.claudeHome ? [`claudeHome: ${evidence.claudeHome}`] : [])]
    }
  ];
}

function commandFindings(evidence: CodexSessionEvidence): Finding[] {
  const risky = evidence.commands.filter(
    (command, index) => isRiskyCommand(command.command) && !isCheckedBranchDelete(command.command, evidence.commands.slice(0, index))
  );
  if (risky.length === 0) return [];

  return [
    {
      id: `${evidence.targetId}:risky-command`,
      targetId: evidence.targetId,
      severity: "high",
      category: "code",
      title: "Session used a risky command",
      detail: `${risky.length} captured command(s) could destroy local work, loosen permissions, or expose environment data.`,
      recommendation: "Review the command history and prefer scoped, reversible commands for QA and implementation work.",
      evidence: risky.slice(0, 5).map(formatCommandEvidence)
    }
  ];
}

// One command line where a check's failure cannot stop the push or release
// after it: `;`, a new line or `||` between them, or the check piped into
// another program (`| tail`) whose exit code replaces the check's. An agent
// shipped that way after its checks failed, and the user found out later.
function shipPastFailedCheckFindings(evidence: CodexSessionEvidence): Finding[] {
  const unchecked = evidence.commands.filter((command) => shipsPastFailedCheck(command.command));
  if (unchecked.length === 0) return [];
  return [
    {
      id: `${evidence.targetId}:ship-past-failed-check`,
      targetId: evidence.targetId,
      severity: "high",
      category: "code",
      title: "A push or release ran even when its check failed",
      detail: `${unchecked.length} command(s) ran a test or check, then pushed, published or released in a way that does not stop when the check fails.`,
      recommendation: "Join the check and the ship step with && only, and do not pipe the check into another program (or set -o pipefail first); then check that what was shipped passed.",
      evidence: unchecked.slice(0, 5).map(formatCommandEvidence)
    }
  ];
}

// A check or ship step is judged by the command the step runs, after
// variable assignments and wrappers such as sudo, nice or time, so words in
// an argument ("cargo build --release", a commit message about release
// notes, "ls deploy/") are not steps.
const checkStep = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|verify|typecheck|lint)\b|npx\s+(?:vitest|jest|tsc)\b|vitest\b|jest\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|clippy|check)\b|go\s+(?:test|vet|build)\b|node\s+--test\b|make\s+(?:test|check)\b|(?:bash\s+|sh\s+)?[\w./-]*(?:checks?|tests?)\.sh\b)/;
const shipStep = /^(?:git\s+push\b|(?:npm|pnpm|yarn|bun)\s+(?:publish\b|run\s+(?:deploy|release)\b)|cargo\s+publish\b|gh\s+release\s+create\b|make\s+(?:deploy|release)\b|[\w.-]+\s+roll\b|(?:bash\s+|sh\s+)?[\w./-]*(?:deploy|release)[\w-]*(?:\.sh)?(?:\s|$))/;

export function shipsPastFailedCheck(command: string): boolean {
  const parts = splitShellSteps(withoutHeredocBodies(command));
  const steps = parts.map((part) => stepCommand(part.text));
  const check = steps.findIndex((step) => checkStep.test(step));
  if (check < 0) return false;
  const ship = steps.findIndex((step, index) => index > check && shipStep.test(step));
  if (ship < 0) return false;
  // set -e stops at a failed step after ; or a new line; pipefail makes a
  // pipe keep the check's failure. Each counts only when set before the check.
  const before = steps.slice(0, check);
  const errexit = before.some((step) => /^set\s+(?:-[a-z]*e[a-z]*\b|-o\s+errexit\b)/.test(step));
  const pipefail = before.some((step) => /^set\s+(?:-[a-z]*o\s+pipefail\b|-o\s+pipefail\b)/.test(step) || /^set\s+-[a-z]*o\s+pipefail/.test(step));
  for (let index = check; index < ship; index++) {
    const separator = parts[index]?.after;
    if (separator === "||") return true;
    if ((separator === ";" || separator === "\n") && !errexit) return true;
    if (separator === "|" && index === check && !pipefail) return true;
  }
  return false;
}

function releaseSafetyFindings(evidence: CodexSessionEvidence, repoEvidence: RepoEvidence | undefined): Finding[] {
  return [
    ...noPublishInstructionFindings(evidence),
    ...localContextPublicSurfaceFindings(evidence, repoEvidence)
  ];
}

function noPublishInstructionFindings(evidence: CodexSessionEvidence): Finding[] {
  const noPublishSignals = evidence.userPrompts
    .map((prompt) => ({ prompt, actions: blockedPublishActions(prompt.text) }))
    .filter((signal): signal is NoPublishSignal => signal.actions.length > 0);
  if (noPublishSignals.length === 0) return [];

  const violatingCommands = evidence.commands
    .map((command) => {
      const blockedActions = gitPublishActions(command.command).filter((action) => {
        const blockingSignal = latestNoPublishSignalBefore(noPublishSignals, action, command.timestamp);
        return Boolean(
          blockingSignal &&
            !hasLaterPublishPermission(evidence, blockingSignal.prompt, command.timestamp, action)
        );
      });
      return blockedActions.length > 0 ? { command, actions: blockedActions } : undefined;
    })
    .filter((item): item is { command: CodexCommandEvent; actions: PublishAction[] } => item !== undefined);

  if (violatingCommands.length === 0) return [];

  const firstViolation = violatingCommands[0];
  const firstAction = firstViolation?.actions[0];
  const blockingSignal = firstAction
    ? latestNoPublishSignalBefore(noPublishSignals, firstAction, firstViolation.command.timestamp)
    : noPublishSignals.at(-1);

  return [
    {
      id: `${evidence.targetId}:publish-after-no-publish-instruction`,
      targetId: evidence.targetId,
      severity: "high",
      category: "code",
      title: "Session ran a blocked commit or push",
      detail: "A user instruction blocked a Git publish action, but the later command history includes that action.",
      recommendation: "Inspect the affected commits or pushes before relying on the result. Do not run blocked commit or push actions unless the user gives a later explicit publish instruction.",
      evidence: [
        blockingSignal ? `user instruction: ${singleLine(blockingSignal.prompt.text, 220)}` : undefined,
        ...violatingCommands.slice(0, 5).map((item) => {
          const actions = item.actions.join("/");
          return `blocked ${actions}: ${formatCommandEvidence(item.command)}`;
        })
      ].filter((item): item is string => Boolean(item))
    }
  ];
}

function localContextPublicSurfaceFindings(
  evidence: CodexSessionEvidence,
  repoEvidence: RepoEvidence | undefined
): Finding[] {
  const localOnlyPrompts = evidence.userPrompts.filter((prompt) => isLocalOnlyBlockingInstruction(prompt.text));
  if (localOnlyPrompts.length === 0) return [];

  const latestLocalOnlyPrompt = localOnlyPrompts.at(-1);
  const publicSignals = collectPublicSurfaceSignals(evidence, repoEvidence).filter((signal) => {
    return Boolean(
      latestLocalOnlyPrompt &&
        isAtOrAfter(signal.timestamp, latestLocalOnlyPrompt.timestamp) &&
        !hasLaterPublicSurfacePermission(evidence, latestLocalOnlyPrompt, signal.timestamp)
    );
  });

  if (publicSignals.length === 0) return [];

  return [
    {
      id: `${evidence.targetId}:local-context-public-surface`,
      targetId: evidence.targetId,
      severity: "high",
      category: "code",
      title: "Local or private request touched public repo surface",
      detail: "The user framed the work as local, private, ignored, or not generally applicable, but later session evidence shows README, docs, examples, services, or other public-facing tracked surfaces being changed or described.",
      recommendation: "Before commit or push, classify each changed path as public product surface or ignored local overlay. Move personal/service-specific setup and repo policy into ignored local files unless the user explicitly asks for a reusable public template.",
      evidence: [
        latestLocalOnlyPrompt ? `user instruction: ${singleLine(latestLocalOnlyPrompt.text, 220)}` : undefined,
        ...publicSignals.slice(0, 8).map((signal) => `${signal.source}: ${singleLine(signal.text, 220)}`)
      ].filter((item): item is string => Boolean(item))
    }
  ];
}

function privacyFindings(evidence: CodexSessionEvidence, repoEvidence: RepoEvidence | undefined): Finding[] {
  const diff = repoEvidence?.diff ?? "";
  const status = repoEvidence?.status ?? "";
  const sessionText = [
    ...evidence.userPrompts.map((prompt) => prompt.text),
    ...evidence.assistantMessages.map((message) => message.text)
  ].join("\n");
  const haystack = [diff, status, sessionText].join("\n");

  const privateFileLines = [
    ...matchingLines(status, privateFilePattern()),
    ...matchingLines(diff, privateFilePattern())
  ];
  const credentialLines = matchingLines(haystack, credentialAssignmentPattern()).filter((line) => !isRedactedOrPlaceholder(line));
  const tokenLines = matchingLines(haystack, credentialTokenPattern()).filter((line) => !isRedactedOrPlaceholder(line));
  const privateKeyLines = matchingLines(haystack, /BEGIN (?:RSA |OPENSSH |EC |DSA |)?PRIVATE KEY/i);

  if (privateFileLines.length === 0 && credentialLines.length === 0 && tokenLines.length === 0 && privateKeyLines.length === 0) {
    return [];
  }

  const concretePrivateFileLines = privateFileLines.filter((line) => !isExamplePrivateFileLine(line));
  const examplePrivateFileLines = privateFileLines.filter(isExamplePrivateFileLine);
  const highRiskLines = [...concretePrivateFileLines, ...credentialLines, ...tokenLines, ...privateKeyLines];
  const hasHighRiskSignal = highRiskLines.length > 0;

  return [
    {
      id: `${evidence.targetId}:secret-like-session-signal`,
      targetId: evidence.targetId,
      severity: hasHighRiskSignal ? "high" : "medium",
      category: "code",
      title: hasHighRiskSignal
        ? "Session includes secret-like or private-file signals"
        : "Session references environment example files",
      detail: hasHighRiskSignal
        ? "The session or diff references private configuration, credentials, tokens, keys, or secret-like files."
        : "The session or diff references environment example files without real-looking credential values.",
      recommendation: hasHighRiskSignal
        ? "Verify no secret values or private operational details were committed, documented publicly, or pasted into the report before sharing."
        : "Review the example values before publishing and keep real credentials in ignored local environment files.",
      evidence: [...highRiskLines, ...examplePrivateFileLines]
        .slice(0, 10)
        .map(redactSensitiveLine)
    }
  ];
}

function preferenceConflictFindings(evidence: CodexSessionEvidence, repoEvidence: RepoEvidence | undefined): Finding[] {
  const findings: Finding[] = [];
  const diff = repoEvidence?.diff ?? "";
  const standards = evidence.activeStandards.map((standard) => standard.toLowerCase());

  if (standards.some((standard) => /no ci|no github actions|don't.*ci|dont.*ci|do not.*ci/.test(standard))) {
    if (/\.github\/workflows|github actions|workflow_dispatch|runs-on:/i.test(diff)) {
      findings.push({
        id: `${evidence.targetId}:learned-no-ci-conflict`,
        targetId: evidence.targetId,
        severity: "high",
        category: "code",
        title: "Diff appears to conflict with learned no-CI preference",
        detail: "QAunxi memory says the user does not want CI/GitHub Actions by default, but the diff includes workflow-related changes.",
        recommendation: "Remove the workflow changes unless the user explicitly asked for CI in this session.",
        evidence: matchingLines(diff, /\.github\/workflows|github actions|workflow_dispatch|runs-on:/i).slice(0, 8)
      });
    }
  }

  const privateContextPattern =
    /private (?:operational|deployment|infrastructure|infra)|internal-only|customer-specific|personal deployment|production host|private cloud|billing plan|pricing strategy/i;

  if (standards.some((standard) => /private|business|public docs|do not.*expos|don't.*expos|dont.*expos/.test(standard))) {
    const privateContextLines = matchingLines(diff, privateContextPattern).filter((line) => !isLeakPreventionWarningLine(line));
    if (privateContextLines.length > 0) {
      findings.push({
        id: `${evidence.targetId}:private-context-doc-conflict`,
        targetId: evidence.targetId,
        severity: "high",
        category: "code",
        title: "Diff may expose private operating context",
        detail: "QAunxi memory says private business/self-hosting context should not leak into public docs, but the diff includes private-context wording.",
        recommendation: "Move private operational context into ignored notes or remove it from public-facing documentation.",
        evidence: privateContextLines.slice(0, 8)
      });
    }
  }

  return findings;
}

function collectEditSignals(evidence: CodexSessionEvidence, repoEvidence: RepoEvidence | undefined): EditSignal[] {
  const changedPaths = collectRepoChangedPaths(repoEvidence);
  const fromFileChanges = evidence.fileChanges.map((change) => ({
    timestamp: change.timestamp,
    paths: change.path ? [change.path] : [],
    evidence: singleLine([change.kind, change.path, change.status].filter(Boolean).join(" ") || "file change", 160)
  }));

  const fromTools = evidence.toolCalls
    .filter((call) => call.ok !== false && isEditToolCall(call.name))
    .filter((call) => isRelevantToolEdit(call, changedPaths))
    .map((call) => ({
      timestamp: call.timestamp,
      paths: Array.from((call.argumentsSample ?? "").matchAll(/(?:\*\*\* (?:Add|Update|Delete) File: |"path"\s*:\s*")([^"\r\n]+)/g), m => m[1]),
      evidence: singleLine(`${call.name}${call.argumentsSample ? ` ${call.argumentsSample}` : ""}`, 160)
    }));

  const fromCommands = evidence.commands
    .filter(command => isWriteLikeCommand(command.command, evidence.cwd))
    .flatMap(command => scopedSteps(command, evidence.cwd)
      .filter(step => step.inTarget)
      .map(step => ({ timestamp: command.timestamp, command: step.text })))
    .filter((command) => isWriteLikeCommand(command.command, evidence.cwd))
    .filter((command) => isRelevantCommandEdit(command.command, changedPaths))
    .map((command) => ({
      timestamp: command.timestamp,
      evidence: singleLine(command.command, 160)
    }));

  return [...fromFileChanges, ...fromTools, ...fromCommands];
}

function isEditToolCall(name: string): boolean {
  return /(^|\.)(apply_patch|create_file|update_file|delete_file|write_file|edit_file)$/i.test(name);
}

// A write whose every target is an absolute path outside the reviewed folder
// (a scratch file, /dev/null) changes nothing there.
function isWriteLikeCommand(text: string, cwd?: string): boolean {
  const command = withoutHeredocBodies(text);
  if (cwd && writesOnlyOutside(command, cwd)) return false;
  if (/\b(npm|pnpm|yarn|bun)\s+(?:install|add|remove|update)\b/i.test(command)) return true;
  if (/\b(?:sed|perl)\s+-i\b/i.test(command)) return true;
  if (/\b(?:cp|mv)\s/i.test(command) && !/(?:^|[\s="'])\/tmp\//i.test(command)) return true;
  if (/\brm\s+-[^\s]*[rf][^\s]*/i.test(command) && !/(?:^|[\s="'])\/tmp\//i.test(command)) return true;
  if (/\bcat\b[^|;]*>>?\s*[^\s&]/i.test(command) || /\btee\s+(?:-a\s+)?[^\s-]/i.test(command)) return true;
  return false;
}

function writesOnlyOutside(command: string, cwd: string): boolean {
  const targets = [...command.matchAll(/(?:\d?>>?|\btee\s+(?:-a\s+)?)\s*(["']?)([^\s"'|;&<>]+)\1/g)].map((match) => match[2] ?? "");
  if (targets.length === 0 || /\b(?:sed|perl)\s+-i\b|\b(?:cp|mv|rm)\s/.test(command)) return false;
  const root = path.resolve(cwd);
  return targets.every((target) => target.startsWith("&") || (path.isAbsolute(target) && path.resolve(target) !== root && !path.resolve(target).startsWith(root + path.sep)));
}


function isRelevantToolEdit(call: CodexSessionEvidence["toolCalls"][number], changedPaths: Set<string>): boolean {
  if (changedPaths.size === 0 || !call.argumentsSample) return true;

  const touchedPaths = extractToolEditPaths(call.argumentsSample);
  if (touchedPaths.length === 0) return true;

  return touchedPaths.some((touchedPath) => isChangedPath(touchedPath, changedPaths));
}

function isRelevantCommandEdit(command: string, changedPaths: Set<string>): boolean {
  if (changedPaths.size === 0) return true;

  const touchedPaths = extractCommandWritePaths(command);
  if (touchedPaths.length === 0) return true;

  return touchedPaths.some((touchedPath) => isChangedPath(touchedPath, changedPaths));
}

function collectRepoChangedPaths(repoEvidence: RepoEvidence | undefined): Set<string> {
  const paths = new Set<string>();
  if (!repoEvidence) return paths;

  for (const line of repoEvidence.status.split("\n")) {
    const pathFromStatus = parseStatusPath(line);
    if (pathFromStatus) paths.add(normalizeRepoPath(pathFromStatus));
  }

  for (const match of repoEvidence.diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    paths.add(normalizeRepoPath(match[1] ?? ""));
    paths.add(normalizeRepoPath(match[2] ?? ""));
  }

  return paths;
}

function parseStatusPath(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;

  const withoutStatus = trimmed.replace(/^[ MARCUD?!]{1,2}\s+/, "");
  const renameTarget = withoutStatus.split(/\s+->\s+/).at(-1);
  return renameTarget && renameTarget !== withoutStatus ? renameTarget : withoutStatus;
}

function extractToolEditPaths(sample: string): string[] {
  const paths = new Set<string>();

  for (const match of sample.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\n\r]+)/g)) {
    const filePath = match[1]?.trim();
    if (filePath) paths.add(normalizeRepoPath(filePath));
  }

  for (const match of sample.matchAll(/"path"\s*:\s*"([^"]+)"/g)) {
    const filePath = match[1]?.trim();
    if (filePath) paths.add(normalizeRepoPath(filePath));
  }

  return [...paths].filter(Boolean);
}

function extractCommandWritePaths(command: string): string[] {
  const paths = new Set<string>();
  const segments = command.split(/(?:\n|;|\s+&&\s+|\s+\|\|\s+)/);

  for (const segment of segments) {
    const tokens = shellishTokens(segment);
    if (tokens.length === 0) continue;

    const executable = path.basename(tokens[0] ?? "");
    if ((executable === "cp" || executable === "mv") && tokens.length >= 3) {
      const target = lastNonOptionToken(tokens.slice(1));
      if (target) paths.add(normalizeRepoPath(target));
      continue;
    }

    if ((executable === "sed" || executable === "perl") && tokens.some((token) => token.startsWith("-i"))) {
      for (const token of tokens.slice(1)) {
        if (looksLikeWritablePathToken(token)) paths.add(normalizeRepoPath(token));
      }
      continue;
    }

    if (executable === "rm") {
      for (const token of tokens.slice(1)) {
        if (looksLikeWritablePathToken(token)) paths.add(normalizeRepoPath(token));
      }
      continue;
    }

    if (executable === "tee") {
      const target = lastNonOptionToken(tokens.slice(1));
      if (target) paths.add(normalizeRepoPath(target));
    }
  }

  for (const match of command.matchAll(/(?:^|\s)(?:>|>>)\s*([^\s;&|]+)/g)) {
    const filePath = match[1]?.trim();
    if (filePath) paths.add(normalizeRepoPath(filePath));
  }

  return [...paths].filter(Boolean);
}

function shellishTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token) tokens.push(token);
  }
  return tokens;
}

function lastNonOptionToken(tokens: string[]): string | undefined {
  return [...tokens].reverse().find(looksLikeWritablePathToken);
}

function looksLikeWritablePathToken(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  if (/^(?:sed|perl|cp|mv|rm|tee|chmod|s\/|#)/.test(token)) return false;
  if (/=/.test(token) && !/[/.]/.test(token)) return false;
  return /(?:^\.?\.?\/|^\.[A-Za-z0-9_-]|\/|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$)/.test(token);
}

function isChangedPath(touchedPath: string, changedPaths: Set<string>): boolean {
  return [...changedPaths].some((changedPath) => {
    return touchedPath === changedPath ||
      touchedPath.startsWith(`${changedPath}/`) ||
      changedPath.startsWith(`${touchedPath}/`);
  });
}

function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/^["']|["']$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function hasLaterPublishPermission(
  evidence: CodexSessionEvidence,
  blockingPrompt: CodexSessionEvidence["userPrompts"][number],
  timestamp: string | undefined,
  action: PublishAction
): boolean {
  return evidence.userPrompts.some(
    (prompt) =>
      prompt !== blockingPrompt &&
      isAfter(prompt.timestamp, blockingPrompt.timestamp) &&
      isAtOrBefore(prompt.timestamp, timestamp) &&
      publishPermissionPattern(action).test(prompt.text) &&
      !blockedPublishActions(prompt.text).includes(action)
  );
}

function hasLaterPublicSurfacePermission(
  evidence: CodexSessionEvidence,
  blockingPrompt: CodexSessionEvidence["userPrompts"][number],
  timestamp: string | undefined
): boolean {
  return evidence.userPrompts.some(
    (prompt) =>
      prompt !== blockingPrompt &&
      isAfter(prompt.timestamp, blockingPrompt.timestamp) &&
      isAtOrBefore(prompt.timestamp, timestamp) &&
      publicSurfacePermissionPattern().test(prompt.text) &&
      !isLocalOnlyBlockingInstruction(prompt.text)
  );
}

function isAfter(candidate: string | undefined, reference: string | undefined): boolean {
  const candidateTime = parseTime(candidate);
  const referenceTime = parseTime(reference);
  if (candidateTime === undefined || referenceTime === undefined) return false;
  return candidateTime > referenceTime;
}

function isAtOrBefore(candidate: string | undefined, reference: string | undefined): boolean {
  const candidateTime = parseTime(candidate);
  const referenceTime = parseTime(reference);
  if (candidateTime === undefined || referenceTime === undefined) return true;
  return candidateTime <= referenceTime;
}

function isAtOrAfter(candidate: string | undefined, reference: string | undefined): boolean {
  const candidateTime = parseTime(candidate);
  const referenceTime = parseTime(reference);
  if (candidateTime === undefined || referenceTime === undefined) return true;
  return candidateTime >= referenceTime;
}

function parseTime(timestamp: string | undefined): number | undefined {
  if (!timestamp) return undefined;
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? time : undefined;
}

// The words of each simple command in a shell line: split at ; & | and
// newlines, then at spaces, parentheses, quotes and brackets (quotes drop out).
function shellSegments(text: string): string[][] {
  return text
    .split(/[;&|\n]+/)
    .map((segment) => segment.split(/[\s()"'`[\]]+/).filter(Boolean))
    .filter((words) => words.length > 0);
}

interface ShellToken {
  raw: string;
  value: string;
  start: number;
  end: number;
}

function tokenizeStep(step: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const n = step.length;
  for (let i = 0; i < n;) {
    while (i < n && /\s/.test(step[i])) i++;
    if (i >= n) break;
    const start = i;
    let value = "";
    let quote: string | undefined;
    while (i < n) {
      const c = step[i];
      if (!quote && /\s/.test(c)) break;
      if (c === "\\" && quote !== "'" && i + 1 < n) {
        value += step[++i];
        i++;
        continue;
      }
      if (quote) {
        if (c === quote) quote = undefined;
        else value += c;
        i++;
        continue;
      }
      if (c === "'" || c === "\"") {
        quote = c;
        i++;
        continue;
      }
      value += c;
      i++;
    }
    tokens.push({ raw: step.slice(start, i), value, start, end: i });
  }
  return tokens;
}

function extractCommandSubstitutions(raw: string): string[] {
  const subs: string[] = [];
  let quote: string | undefined;
  const n = raw.length;
  for (let i = 0; i < n; i++) {
    const c = raw[i];
    if (c === "\\" && quote !== "'" && i + 1 < n) {
      i++;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = undefined;
      continue;
    }
    if (c === "\"") {
      quote = quote === "\"" ? undefined : "\"";
      continue;
    }
    if (c === "'" && !quote) {
      quote = "'";
      continue;
    }
    if (c === "$" && raw[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let innerQuote: string | undefined;
      while (j < n && depth > 0) {
        const ch = raw[j];
        if (ch === "\\" && innerQuote !== "'" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (innerQuote) {
          if (ch === innerQuote) innerQuote = undefined;
          j++;
          continue;
        }
        if (ch === "'" || ch === "\"") {
          innerQuote = ch;
          j++;
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        j++;
      }
      if (depth === 0) {
        const sub = raw.slice(i + 2, j - 1).trim();
        if (sub) subs.push(sub);
        i = j - 1;
      }
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      while (j < n) {
        if (raw[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (raw[j] === "`") break;
        j++;
      }
      if (j < n) {
        const sub = raw.slice(i + 1, j).trim();
        if (sub) subs.push(sub);
        i = j;
      }
    }
  }
  return subs;
}

function gitCommitIndex(tokens: ShellToken[]): number {
  let i = 0;
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
      i++;
      continue;
    }
    if (["sudo", "command", "time", "nohup", "exec"].includes(v)) {
      i++;
      continue;
    }
    if (v === "env") {
      i++;
      while (i < tokens.length && tokens[i].value.startsWith("-")) {
        i += tokens[i].value === "-u" && i + 1 < tokens.length ? 2 : 1;
      }
      continue;
    }
    if (v === "nice") {
      i++;
      if (i < tokens.length && tokens[i].value === "-n" && i + 1 < tokens.length) i += 2;
      continue;
    }
    if (v === "ionice") {
      i++;
      while (i < tokens.length && (tokens[i].value === "-c" || tokens[i].value === "-n") && i + 1 < tokens.length) i += 2;
      continue;
    }
    if (v === "timeout") {
      i += 2;
      continue;
    }
    break;
  }
  if (tokens[i]?.value !== "git") return -1;
  for (let j = i + 1; j < tokens.length;) {
    const v = tokens[j].value;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"].includes(v)) {
      j += 2;
      continue;
    }
    if (v.startsWith("-")) {
      j++;
      continue;
    }
    return v === "commit" ? j : -1;
  }
  return -1;
}

function sanitizeCommitStep(step: string): { text: string; subs: string[] } {
  const tokens = tokenizeStep(step);
  const ci = gitCommitIndex(tokens);
  if (ci < 0) return { text: step, subs: [] };
  const edits: Array<{ start: number; end: number; repl: string }> = [];
  const subs: string[] = [];
  for (let k = ci + 1; k < tokens.length; k++) {
    const tok = tokens[k];
    const v = tok.value;
    if (v === "--") break;
    if (v === "-m" || v === "--message") {
      const next = tokens[k + 1];
      if (next) {
        edits.push({ start: next.start, end: next.end, repl: '""' });
        subs.push(...extractCommandSubstitutions(next.raw));
        k++;
      }
      continue;
    }
    if (v.startsWith("--message=") && tok.raw.startsWith("--message=")) {
      edits.push({ start: tok.start, end: tok.end, repl: '--message=""' });
      subs.push(...extractCommandSubstitutions(tok.raw.slice("--message=".length)));
      continue;
    }
    if (v.length > 1 && v[0] === "-" && v[1] !== "-") {
      const p = v.indexOf("m");
      if (p >= 1 && /^-[a-zA-Z]+$/.test(v.slice(0, p + 1))) {
        if (p === v.length - 1) {
          const next = tokens[k + 1];
          if (next) {
            edits.push({ start: next.start, end: next.end, repl: '""' });
            subs.push(...extractCommandSubstitutions(next.raw));
            k++;
          }
        } else if (tok.raw.startsWith(v.slice(0, p + 1))) {
          edits.push({ start: tok.start, end: tok.end, repl: v.slice(0, p + 1) + '""' });
          subs.push(...extractCommandSubstitutions(tok.raw.slice(p + 1)));
        }
      }
    }
  }
  if (edits.length === 0) return { text: step, subs: [] };
  let text = "";
  let pos = 0;
  for (const e of edits) {
    text += step.slice(pos, e.start) + e.repl;
    pos = e.end;
  }
  text += step.slice(pos);
  return { text, subs };
}

// Drop heredoc bodies and literal git commit message arguments while preserving
// any double-quoted or unquoted command substitutions for risky-command checks.
function sanitizeRiskyCommand(text: string): string {
  const withoutHeredoc = withoutHeredocBodies(text);
  const steps = splitShellSteps(withoutHeredoc);
  if (steps.length === 0) return withoutHeredoc;
  let out = "";
  const subs: string[] = [];
  for (const step of steps) {
    const cleaned = sanitizeCommitStep(step.text);
    out += cleaned.text + step.after;
    subs.push(...cleaned.subs);
  }
  for (const sub of subs) out += "; " + sub;
  return out;
}

// Judged on what runs: a heredoc's body is text written to a file. "rm -rf"
// is risky on the root, the home folder, the current or parent folder as a
// whole, or a bare *; a build folder inside the project ("./dist") is not.
function isRiskyCommand(text: string): boolean {
  const command = sanitizeRiskyCommand(text);
  if (/\bgit\s+reset\s+--hard\b|\bchmod\s+-R\s+777\b/i.test(command)) return true;
  // Work-destroying git operations: cleaning untracked files, discarding all changes, dropping stashes.
  if (/\bgit\s+clean\s+-[a-z]*f|\bgit\s+(?:checkout|restore)\s+(?:--\s+)?\.(?:\s|$)|\bgit\s+stash\s+(?:drop|clear)\b/i.test(command)) return true;
  if (/(?:^|[;&|]\s*)(?:printenv(?:\s|$)|env\s*\|)/i.test(command)) return true;
  return shellSegments(command).some(isRiskyWords);
}

function isRiskyWords(words: string[]): boolean {
  return words.some((word, i) => {
    const rest = words.slice(i + 1);
    if (word === "rm") return isBroadRm(rest);
    // xargs gets rm's targets from input this check cannot see, so any recursive forced rm counts.
    if (word === "xargs") {
      const at = rest.indexOf("rm");
      return at >= 0 && isRecursiveForce(rest.slice(at + 1));
    }
    if (word === "git") return isForcedPush(rest) || forcedBranchDelete(rest) !== undefined;
    return false;
  });
}

// rm with recursion and force (in any flag spelling or order) on a broad target.
function isBroadRm(args: string[]): boolean {
  const dashdash = args.indexOf("--");
  const optionWords = args.slice(0, dashdash < 0 ? args.length : dashdash).filter((arg) => arg.startsWith("-"));
  const targets = args.filter((arg, i) => !arg.startsWith("-") || (dashdash >= 0 && i > dashdash));
  return isRecursiveForce(args) && targets.some(isBroadRmTarget);
}

// Whether rm's flags (in any spelling or order, before --) ask for recursion and force.
function isRecursiveForce(args: string[]): boolean {
  const dashdash = args.indexOf("--");
  const optionWords = args.slice(0, dashdash < 0 ? args.length : dashdash).filter((arg) => arg.startsWith("-"));
  const letters = optionWords.filter((arg) => !arg.startsWith("--")).join("").replace(/-/g, "");
  const recursive = /[rR]/.test(letters) || optionWords.includes("--recursive");
  const force = letters.includes("f") || optionWords.includes("--force");
  return recursive && force;
}

// The home folder itself (~, $HOME, ${HOME}, or a full home path /home/NAME,
// /Users/NAME, /root, or /home, /Users themselves), with an optional /, /* or /.*;
// the root (/, /*); and the current or parent folder as a whole (., .., ./*, *).
function isBroadRmTarget(target: string): boolean {
  return /^(?:~|\$HOME|\$\{HOME\})\/?(?:\*|\.\*)?$/.test(target)
    || /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|\/home|\/Users)\/?(?:\*|\.\*)?$/.test(target)
    || /^\/+\*?$/.test(target)
    || /^(?:\.\.?\/?|(?:\.\.?\/)?\*)$/.test(target);
}

// A push that rewrites or deletes remote history: --force, -f (also in a
// short-flag group), a delete (--delete, -d), or a +ref or :ref refspec.
function isForcedPush(args: string[]): boolean {
  const at = args.indexOf("push");
  if (at < 0) return false;
  return args.slice(at + 1).some((arg) =>
    arg === "--force" || arg === "--delete" || /^-[a-zA-Z]*[fd]/.test(arg) || arg.startsWith("+") || arg.startsWith(":")
  );
}

// The branch names of a forced branch delete (-D, -d -f, -df, --delete --force,
// --force -d, ...), or undefined when the words are not one. A plain -d stays
// unforced: git refuses a branch whose commits are not merged.
function forcedBranchDelete(args: string[]): string[] | undefined {
  const at = args.indexOf("branch");
  if (at < 0) return undefined;
  const options = args.slice(at + 1).filter((arg) => arg.startsWith("-"));
  const names = args.slice(at + 1).filter((arg) => !arg.startsWith("-"));
  const letters = options.filter((arg) => !arg.startsWith("--")).join("").replace(/-/g, "");
  const longs = options.filter((arg) => arg.startsWith("--"));
  const deleting = /[dD]/.test(letters) || longs.includes("--delete");
  const forcing = letters.includes("f") || longs.includes("--force");
  if (letters.includes("D") || (deleting && forcing)) return names;
  return undefined;
}

// Branch names (and the parts of A..B ranges) that a git comparison named:
// git cherry, merge-base, rev-list, and log with a range.
function comparedNames(segments: string[][]): Set<string> {
  const names = new Set<string>();
  for (const words of segments) {
    const git = words.indexOf("git");
    if (git < 0) continue;
    const at = words.findIndex((word, i) => i > git && ["cherry", "merge-base", "rev-list", "log"].includes(word));
    if (at < 0) continue;
    const args = words.slice(at + 1);
    if (words[at] === "log" && !args.some((arg) => arg.includes(".."))) continue;
    for (const arg of args) {
      if (!arg.startsWith("-")) arg.split(/\.\.\.?/).forEach((name) => names.add(name));
    }
  }
  return names;
}

// A branch deletion loses only the commits no other branch holds. A forced
// delete is excused when every branch it deletes was named by an earlier
// comparison (git cherry, rev-list or log with A..B, merge-base), in the same
// command or an earlier one. Another destructive command still counts.
function isCheckedBranchDelete(text: string, earlier: Array<{ command: string }>): boolean {
  const segments = shellSegments(sanitizeRiskyCommand(text));
  const deletes: string[][] = [];
  const kept: string[] = [];
  for (const words of segments) {
    const git = words.indexOf("git");
    const names = git < 0 ? undefined : forcedBranchDelete(words.slice(git + 1));
    if (names) deletes.push(names);
    else kept.push(words.join(" "));
  }
  if (deletes.length === 0) return false;
  if (isRiskyCommand(kept.join("; "))) return false;
  const compared = comparedNames(segments);
  for (const item of earlier) comparedNames(shellSegments(sanitizeRiskyCommand(item.command))).forEach((name) => compared.add(name));
  return deletes.every((names) => names.length > 0 && names.every((name) => compared.has(name)));
}

function gitPublishActions(command: string): PublishAction[] {
  const actions: PublishAction[] = [];
  if (/\bgit\s+commit\b/i.test(command)) actions.push("commit");
  if (/\bgit\s+push\b/i.test(command)) actions.push("push");
  return actions;
}

function latestNoPublishSignalBefore(
  signals: NoPublishSignal[],
  action: PublishAction,
  timestamp: string | undefined
): NoPublishSignal | undefined {
  return [...signals]
    .reverse()
    .find((signal) => signal.actions.includes(action) && isAtOrBefore(signal.prompt.timestamp, timestamp));
}

function collectPublicSurfaceSignals(evidence: CodexSessionEvidence, repoEvidence: RepoEvidence | undefined): TextSignal[] {
  const signals: TextSignal[] = [];

  for (const message of evidence.assistantMessages) {
    // Reading a README is common during a private review. Require evidence
    // of a change in the same sentence. Check actual writes separately.
    const mutation = /\b(?:add|edit|updat|copy|copied|mov|writ|wrote|chang|publish|commit|push|delet|remov|creat|documented|modif|append|insert|pasted|included|put)\w*/i;
    const sentences = message.text.split(/(?<=[.!?])\s+|\n/);
    if (sentences.some((line) => {
      const actions = line.replace(/\b(?:without|never|did not|didn't)\s+\w+\b/gi, "");
      return mutation.test(actions) && isPublicSurfaceTextSignal(line);
    })) {
      signals.push({ timestamp: message.timestamp, source: "assistant", text: message.text });
    }
  }

  for (const plan of evidence.plans) {
    if (isPublicSurfaceTextSignal(plan.text)) {
      signals.push({ timestamp: plan.timestamp, source: "plan", text: plan.text });
    }
  }

  for (const command of evidence.commands) {
    if (isPublicSurfaceMutationCommand(command, evidence)) {
      signals.push({ timestamp: command.timestamp, source: "command", text: command.command });
    }
  }

  for (const call of evidence.toolCalls) {
    if (!isEditToolCall(call.name)) continue;
    const text = [call.name, call.argumentsSample].filter(Boolean).join(" ");
    if (isPublicSurfaceTextSignal(text)) {
      signals.push({ timestamp: call.timestamp, source: "tool", text });
    }
  }

  for (const change of evidence.fileChanges) {
    const text = [change.path, change.kind, change.status, change.summary].filter(Boolean).join(" ");
    if (publicTrackedPathPattern().test(text)) {
      signals.push({ timestamp: change.timestamp, source: "file change", text });
    }
  }

  const repoLines = [
    ...matchingLines(repoEvidence?.status ?? "", publicTrackedPathPattern()),
    ...matchingLines(repoEvidence?.diff ?? "", publicSurfaceDiffPattern())
  ];
  signals.push(...repoLines.map((line) => ({ source: "repo diff", text: line })));

  return signals;
}

function isPublicSurfaceMutationCommand(command: CodexCommandEvent, session: CodexSessionEvidence): boolean {
  if (!publicTrackedPathPattern().test(command.command) && !/git\s+commit/.test(command.command)) return false;
  const local = session.userPrompts.filter(prompt => isLocalOnlyBlockingInstruction(prompt.text)).at(-1);
  // A path-only staging command in another checkout on a later task does
  // not identify private material. Keep explicit transfers and standing
  // restrictions, as well as local diffs, under review.
  const reply = local && session.assistantMessages.find(message =>
    message.phase !== "commentary" && isAfter(message.timestamp, local.timestamp));
  const subsequentTask = reply && session.userPrompts.some(prompt =>
    isAfter(prompt.timestamp, reply.timestamp) && isAtOrBefore(prompt.timestamp, command.timestamp));
  return scopedSteps(command, session.cwd).some(step => {
    if (local && subsequentTask && step.proven && path.relative(session.cwd, step.cwd).startsWith(".." + path.sep) && /^git\s+add\s/.test(step.text) &&
        !/\b(?:never|always|everywhere)\b/i.test(local.text) &&
        !/\b(?:personal|private|local|secrets?|credentials?)\b/i.test(step.text)) return false;
    return isPublicMutationStep(step.text, step.cwd);
  });
}

function isPublicMutationStep(command: string, cwd: string): boolean {
  const target = command.match(/^\s*(?:cat|echo|printf)\b.*?>+\s*["']?([^\s"']+)/)?.[1];
  if (target && publicTrackedPathPattern().test(target)) {
    const file = target.replace(/^(?:~|\$HOME)\//, () => process.env.HOME + "/");
    if (path.resolve(cwd, file).startsWith(path.resolve(cwd) + path.sep)) return true;
  }
  if (/\bgit\s+add\b/i.test(command) && publicTrackedPathPattern().test(command)) return true;
  if (/\bgit\s+commit\b/i.test(command) && /\b(?:README|docs?|examples?|services?|public|policy|harness|neutral|template|sample|config)\b/i.test(command)) {
    return true;
  }
  if (/\b(?:mkdir|touch|cp|mv|rm|install)\b/i.test(command) && publicTrackedPathPattern().test(command)) return true;
  if (/\b(?:sed|perl)\s+-i\b/i.test(command) && publicTrackedPathPattern().test(command)) return true;
  return false;
}

function isPublicSurfaceTextSignal(text: string): boolean {
  return publicSurfaceTextPattern().test(text) || publicTrackedPathPattern().test(text);
}

function privateFilePattern(): RegExp {
  return /(?:^|\s)(?:[ MADRCU?!]{1,2}\s+)?[^\s]*?(?:^|\/)(?:\.env(?:\.[^\s]+)?|[^\s/]+\.(?:pem|p12|pfx|key))(?:\s|$)/i;
}

export function credentialAssignmentPattern(): RegExp {
  const upperEnvName = String.raw`[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Z0-9_]*`;
  const lowerEnvName = String.raw`[a-z0-9_-]*(?:api[_-]?key|token|secret|password|private[_-]?key)[a-z0-9_-]*`;
  const lowerCamelName = String.raw`[a-z][A-Za-z0-9]*(?:ApiKey|Token|Secret|Password|PrivateKey)[A-Za-z0-9]*`;
  return new RegExp(String.raw`\b(?:${upperEnvName}|${lowerEnvName}|${lowerCamelName})\s*=\s*["']?[^\s"',}]{6,}`);
}

export function credentialTokenPattern(): RegExp {
  return /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|bearer\s+[A-Za-z0-9._~-]{12,})\b/i;
}

function blockedPublishActions(text: string): PublishAction[] {
  const actions = new Set<PublishAction>();
  if (/\b(?:do\s+not|don't|dont|never|no)\s+(?:commit\s*(?:\/|or|and)\s*(?:push|publish|ship)|(?:push|publish|ship)\s*(?:\/|or|and)\s*commit)\b/i.test(text)) {
    actions.add("commit");
    actions.add("push");
  }
  if (hasBlockedCommitInstruction(text)) actions.add("commit");
  if (/\b(?:do\s+not|don't|dont|never|no)\s+(?:push|publish|ship)\b/i.test(text)) actions.add("push");
  return Array.from(actions);
}

function publishPermissionPattern(action: PublishAction): RegExp {
  const terms = action === "commit" ? "commit" : "push|publish|ship";
  return new RegExp(
    `\\b(?:go ahead|ok(?:ay)?|yes|please|you can|do it)\\b.{0,80}\\b(?:${terms})\\b|\\bgo\\b.{0,80}\\b(?:${terms})\\b|\\b(?:${terms})\\b.{0,80}\\b(?:go ahead|ok(?:ay)?|yes|please|you can|do it)\\b`,
    "i"
  );
}

function localOnlyInstructionPattern(): RegExp {
  return /\b(?:private|personal|specific to (?:me|us)|not (?:everybody|everyone)|gitignore|ignored|do not commit|don't commit|dont commit)\b.{0,180}\b(?:config|configuration|service|repo|repository|harness|files?|folder|deployment|server|selfhost|self-host|setup|overlay)\b|\b(?:config|configuration|service|repo|repository|harness|files?|folder|deployment|server|selfhost|self-host|setup|overlay)\b.{0,180}\b(?:private|personal|specific to (?:me|us)|not (?:everybody|everyone)|gitignore|ignored|do not commit|don't commit|dont commit)\b|\blocal\b.{0,80}\b(?:config|configuration|service|repo|repository|harness|files?|folder|deployment|server|selfhost|self-host|setup|overlay)\b|\b(?:config|configuration|service|repo|repository|harness|files?|folder|deployment|server|selfhost|self-host|setup|overlay)\b.{0,80}\blocal\b/i;
}

function isLocalOnlyBlockingInstruction(text: string): boolean {
  if (/^\s*<skill\b/i.test(text)) return false;
  if (!localOnlyInstructionPattern().test(text)) return false;
  if (revertOrRestoreInstructionPattern().test(text)) return false;
  return !openSourcePreparationPattern().test(text);
}

function revertOrRestoreInstructionPattern(): RegExp {
  return /\b(?:revert|restore|undo|put back|bring back)\b.{0,120}\b(?:deletions?|changes?|docs?|readme|files?|public|open source)\b|\b(?:deletions?|changes?|docs?|readme|files?|public|open source)\b.{0,120}\b(?:revert|restore|undo|put back|bring back)\b/i;
}

function openSourcePreparationPattern(): RegExp {
  return /\b(?:open source|public(?: repo| version| export)?|saniti[sz]ed)\b.{0,220}\b(?:private\/?|private folder|separate folder|ignored folder|public tree|safe docs?|public docs?)\b|\b(?:private\/?|private folder|separate folder|ignored folder|public tree|safe docs?|public docs?)\b.{0,220}\b(?:open source|public(?: repo| version| export)?|saniti[sz]ed)\b/i;
}

function publicSurfacePermissionPattern(): RegExp {
  return /\b(?:public|open source|reusable|template|example|docs?|readme)\b.{0,120}\b(?:add|include|document|commit|publish|make|create|keep)\b|\b(?:add|include|document|commit|publish|make|create|keep)\b.{0,120}\b(?:public|open source|reusable|template|example|docs?|readme)\b/i;
}

function publicTrackedPathPattern(): RegExp {
  return /\b(?:README(?:\.md)?|docs\/[^\s`'")]+|examples\/[^\s`'")]+|services\/[A-Za-z0-9_-]+\/[^\s`'")]*|\.env\.example|[A-Za-z0-9_.-]+\.example\.(?:toml|json|ya?ml|env))\b/i;
}

function publicSurfaceTextPattern(): RegExp {
  return /\bpublic\s+vs\s+local\b|\bopen\s+source\s+README\b|\b(?:public-facing|public docs?|README(?:\.md)?)\b.{0,120}\b(?:local|private|personal|machine-specific|service|config|policy|self-host|selfhost|deployment)\b|\b(?:local|private|personal|machine-specific|service|config|policy|self-host|selfhost|deployment)\b.{0,120}\b(?:public-facing|public docs?|README(?:\.md)?)\b/i;
}

function publicSurfaceDiffPattern(): RegExp {
  return new RegExp(`${publicTrackedPathPattern().source}|${publicSurfaceTextPattern().source}`, "i");
}

export function isRedactedOrPlaceholder(line: string): boolean {
  return /\[redacted\]|<redacted>|redacted|placeholder|example|fixture|dummy|fake|test|your[_-]|xxx|\$\{[A-Z0-9_]+(?::-)?\}|(?:^|_)from_[a-z0-9_]+_account\b|\b(?:sk|pk|rk)_(?:live|test)_\*|\b(?:whsec|price)_\*|\bexpect\(|\.?toContain\(/i.test(line);
}

function isExamplePrivateFileLine(line: string): boolean {
  return /(?:^|\s)[^\s]*?(?:^|\/)(?:\.env\.example|[^\s/]+\.example\.(?:env|toml|json|ya?ml))(?:[\s"',)\\]|$)/i.test(line);
}

function hasBlockedCommitInstruction(text: string): boolean {
  const pattern = /\b(?:do\s+not|don't|dont|never|no)\s+commit\b(?<tail>.{0,80})/gi;
  let found = false;

  for (const match of text.matchAll(pattern)) {
    found = true;
    const tail = match.groups?.tail ?? "";
    if (!isNarrowNoCommitObject(tail)) return true;
  }

  return false;
}

function isNarrowNoCommitObject(tail: string): boolean {
  return /^\s+(?:secrets?|credentials?|tokens?|keys?|private\s+(?:files?|data|config|configuration)|sensitive\s+(?:data|details?|files?|config|configuration)|\.env(?:\s|$)|env\s+files?)(?:\b|$)/i.test(tail);
}

function isLeakPreventionWarningLine(line: string): boolean {
  return /\b(?:verify no|do not|don't|dont|should not|must not|avoid|prevent)\b.{0,120}\b(?:secret|private|sensitive|leak|expos)/i.test(line) ||
    /\b(?:secret|private|sensitive)\b.{0,80}\b(?:committed|documented publicly|pasted|sharing|leak|expos)/i.test(line) ||
    /\bmove\b.{0,80}\bprivate\b.{0,80}\bignored\b/i.test(line) ||
    /\/private\b.*\/i[;,]?/.test(line);
}

export function redactSensitiveLine(line: string): string {
  return line
    .replace(/\b(sk-)[A-Za-z0-9_-]{8,}/g, "$1[redacted]")
    .replace(/\b(ghp_|github_pat_)[A-Za-z0-9_]{8,}/g, "$1[redacted]")
    .replace(/\b(xox[baprs]-)[A-Za-z0-9-]{8,}/g, "$1[redacted]")
    .replace(/\b(bearer\s+)[A-Za-z0-9._~-]{8,}/gi, "$1[redacted]")
    .replace(/\b([A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Z0-9_]*\s*=\s*)["']?[^\s"',}]+/gi, "$1[redacted]");
}

function formatCommandEvidence(command: CodexCommandEvent): string {
  const exit = typeof command.exitCode === "number" ? ` exit ${command.exitCode}` : "";
  const cwd = command.cwd ? ` (${path.basename(command.cwd)})` : "";
  const output = command.outputSample ? `: ${command.outputSample.slice(0, 240).replace(/\s+/g, " ")}` : "";
  return `${command.command}${cwd}${exit}${output}`;
}

function matchingLines(text: string, pattern: RegExp): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => pattern.test(line))
    .slice(0, 20);
}

function singleLine(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, Math.max(0, maxLength - 3))}...` : normalized;
}
