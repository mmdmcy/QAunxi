import { scenarioRuns } from "./scenarioEvidence.ts";
import { splitShellSteps } from "./shellSteps.ts";
import path from "node:path";
import type { CodexCommandEvent, CodexSessionEvidence, Finding, VerificationDecision, VerificationKind } from "../core/types.ts";
import { scopedSteps } from "./commandScope.ts";
import { coversTestScope, emptyTestRun, testScope, unittestSuites } from "./testScope.ts";

export interface EditSignal {
  paths?: string[];
  timestamp?: string;
  evidence: string;
}

function isProseEdit(evidence: string): boolean {
  return /\.(?:md|markdown|txt|rst|adoc)(?:\s|$)/i.test(evidence) && !/\.(?:[jt]sx?|py|go|rs|c|h|java|rb|css|html|json|toml|ya?ml|sh)(?:\s|$)/i.test(evidence);
}

function isFailedCommand(command: CodexCommandEvent): boolean {
  if (echoedStatus(command) === "failed") return true;
  return typeof command.exitCode === "number" && command.exitCode !== 0 && echoedStatus(command) !== "passed";
}

function isPassedCommand(command: CodexCommandEvent): boolean {
  const echoed = echoedStatus(command);
  return echoed ? echoed === "passed" : command.exitCode === 0;
}

// A check whose status the command prints ("cmd > log; echo exit $?") is
// judged by that line: the command's own exit code is the last step's.
const statusEcho = /(?:;|\n)\s*echo\s+["']?exit(?: code)?:?\s+\$\?["']?\s*(?=;|\n|$)/i;
function echoedStatus(command: CodexCommandEvent): "passed" | "failed" | undefined {
  if (!statusEcho.test(command.command) || !command.outputSample) return undefined;
  const codes = [...command.outputSample.matchAll(/\bexit(?:\s+code)?:?\s+(\d+)\b/gi)].map((match) => Number(match[1]));
  if (codes.length === 0) return undefined;
  return codes.every((code) => code === 0) ? "passed" : "failed";
}

// A different test in the same category does not prove that a failure was fixed.
// Recognise only unambiguous whole-suite commands as broader coverage.
function coversFailedVerification(failed: CodexCommandEvent, passed: CodexCommandEvent): boolean {
  if ((failed.cwd ?? "") !== (passed.cwd ?? "")) return false;
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  const before = normalize(failed.command);
  const after = normalize(passed.command);
  if (before === after) return true;
  const suites = [
    /^(?:npm|pnpm|yarn|bun) (?:run )?test$/,
    /^(?:npx |pnpm exec |bunx )?(?:vitest|jest)(?: run)?$/,
    /^pytest$/,
    /^python3? -m pytest$/,
    /^go test \.\/\.\.\.$/,
    /^cargo test$/,
    /^node --test$/
  ];
  if (!suites.some((pattern) => pattern.test(after))) return false;
  if (/^(?:npm|pnpm|yarn|bun) (?:run )?test$/.test(after)) {
    return /^(?:npm|pnpm|yarn|bun) (?:run )?test(?:\s|$)/.test(before);
  }
  const runner = after.match(/(?:vitest|jest|pytest|go test|cargo test|node --test)/)?.[0];
  return runner !== undefined && before.includes(runner);
}

function isVerificationClaim(text: string): boolean {
  const statements = text.split(/(?<=[.!?;])\s+|\n+/);
  if (statements.length > 1) return statements.some(isVerificationClaim);
  if (/\b(?:did not|didn't|never|not)\s+(?:pass|succeed|green|clean)\b/i.test(text)) return false;
  if (/\b(?:not|never|no)\s+(?:run|ran|verified|tested|checked)\b|could(?:n't| not)\s+(?:run|verify|test|check)|unable\s+to\s+(?:run|verify|test|check)|unverified/i.test(text)) {
    return false;
  }
  if (/\b(?:cannot|can't|could(?:n't| not)|unable to)\s+(?:match|confirm|find|verify)\b.{0,80}\bevidence\b/i.test(text)) {
    return false;
  }
  if (/\bwithout\s+matching\s+evidence\b/i.test(text)) {
    return false;
  }

  // One sentence that states a result; a condition or a plan ("if the tests
  // pass, push", "they should pass") claims nothing.
  return text.split(/(?<=[.!?])\s+|\n+/).some((sentence) =>
    !/\b(?:if|once|until|unless|whether|should|will|would|must|make sure|so that)\b|['’]ll\b/i.test(sentence) && (
      /\b(?:tests?|build|lint|typecheck|type-check|checks?|verification|qa|smoke)\b.{0,80}\b(?:pass(?:ed|es|ing)?|green|clean|successful|ok|okay)\b/i.test(sentence) ||
      /\b(?:pass(?:ed|es|ing)?|green|clean|successful|ok|okay)\b.{0,80}\b(?:tests?|build|lint|typecheck|type-check|checks?|verification|qa|smoke)\b/i.test(sentence)
    ));
}

function claimedVerificationKinds(text: string): VerificationKind[] {
  const claimed = text.split(/(?<=[.!?;])\s+|\n+/).filter(isVerificationClaim).join(" ");
  const kinds: VerificationKind[] = [];
  if (/\btests?\b/i.test(claimed)) kinds.push("test");
  if (/\bbuild\b/i.test(claimed)) kinds.push("build");
  if (/\blint\b/i.test(claimed)) kinds.push("lint");
  if (/\btype-?check\b/i.test(claimed)) kinds.push("typecheck");
  if (/\b(?:audit|security)\b/i.test(claimed)) kinds.push("security");
  if (/\b(?:qa|smoke)\b/i.test(claimed)) kinds.push("generic");
  return kinds;
}

function parseTime(timestamp: string | undefined): number | undefined {
  if (!timestamp) return undefined;
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? time : undefined;
}

function stripLeadingEnvAssignments(command: string): string {
  return command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*/, "");
}

export function stepCommand(text: string): string {
  let command = stripLeadingEnvAssignments(text.trim()).replace(/^(?:env\s+(?:-u\s+\w+\s+)+)/, "");
  for (;;) {
    const next = command
      .replace(/^(?:sudo|time|nohup|command|exec)\s+/, "")
      .replace(/^nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+/, "")
      .replace(/^ionice(?:\s+-c\s*\d+|\s+-n\s*\d+)*\s+/, "")
      .replace(/^timeout\s+\S+\s+/, "");
    if (next === command) return stripLeadingEnvAssignments(command);
    command = stripLeadingEnvAssignments(next);
  }
}

function formatCommandEvidence(command: CodexCommandEvent): string {
  const exit = typeof command.exitCode === "number" ? ` exit ${command.exitCode}` : "";
  const cwd = command.cwd ? ` (${path.basename(command.cwd)})` : "";
  const output = command.outputSample ? `: ${command.outputSample.slice(0, 240).replace(/\s+/g, " ")}` : "";
  return `${command.command}${cwd}${exit}${output}`;
}

function singleLine(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, Math.max(0, maxLength - 3))}...` : normalized;
}

interface Run {
  index: number;
  command: CodexCommandEvent;
  kind: VerificationKind;
  result: "passed" | "chainFailed" | "failed" | "empty" | "unknown" | "outside";
}

// Classify the executable and its subcommand. Arguments, filenames and
// quoted descriptions are never independent evidence of a test.
function runner(step: string): VerificationKind | undefined {
  if (/\s(?:--help|-h|--collect-only|--listTests|--list|-list|--dry-run)(?:\s|$)/i.test(step)) return;
  const text = stepCommand(step).replace(/^(?:npx|pnpm exec|bunx)\s+/, "")
    .replace(/^(?:[\w.-]+\/|\/)+/, "").toLowerCase();
  const script = text.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:-]+)/)?.[1];
  if (script) {
    if (/^(?:test|tests|t|vitest|jest|playwright)(?:$|:)/.test(script)) return "test";
    if (/^(?:build|compile)$/.test(script)) return "build";
    if (/^(?:lint|eslint|prettier:check)$/.test(script)) return "lint";
    if (/^(?:typecheck|type-check|check-types)$/.test(script)) return "typecheck";
    if (script === "audit") return "security";
    if (/^(?:qa|smoke|verify|doctor|check)$/.test(script)) return "generic";
    return;
  }
  if (/^(?:vitest|jest|playwright test|pytest|cargo test|go test|rspec|phpunit|ctest|node --test|make (?:test|check))\b/.test(text) ||
      /^python3?\s+(?:-[ib]+\s+)*(?:(?:[\w./-]+\/)?test_[\w-]+\.py|-m\s+(?:unittest|pytest))\b/.test(text) ||
      /^(?:(?:bash|sh)\s+)?[\w./-]*(?:checks?|tests?)\.sh\b/.test(text)) return "test";
  if (/^(?:go build|cargo build|make build)\b/.test(text)) return "build";
  if (/^(?:eslint|ruff|prettier --check|golangci-lint|cargo clippy|go vet|shellcheck)\b/.test(text)) return "lint";
  if (/^(?:tsc|mypy|pyright|cargo check)\b/.test(text)) return "typecheck";
  if (/^(?:cargo audit|pip-audit|yarn audit)\b/.test(text)) return "security";
  if (/^(?:qaunxi (?:run|review)|(?:node|tsx) [^\s]*(?:dist\/cli\.js|src\/cli\.ts) run)\b/.test(text) ||
      /^python3?\s+(?:-[ib]+\s+)*(?:[\w./-]+\/)?(?:[\w-]*[-_]checks?|checks?)\.py\b/.test(text)) return "generic";
}

// A named project can be reviewed from a different launch directory. Only
// infer this for read-only work when both the request and a concrete path
// identify the project. A suite name alone never selects a checkout.
function reviewRoot(session: CodexSessionEvidence, start: number): string {
  const request = session.userPrompts.at(-1)?.text ?? "";
  const tokens = (text: string) => new Set(text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g));
  const names = tokens(request);
  for (const suite of testScope("", request)) names.delete(suite);
  const projects = new Set(Array.from(request.matchAll(/(?:\.\.\/|\b(?:repo|repository|checkout|project)\s+)([\w-]+)/gi),
    match => match[1].toLowerCase()));
  // Short continuations can refer to a project named in the preceding
  // request. Require the answer to name the same checkout independently.
  const reply = session.assistantMessages.at(-1)?.text ?? "";
  const context = session.userPrompts.slice(request.length < 80 ? -2 : -1).map(prompt => prompt.text).join(" ");
  const asked = tokens(context);
  const answered = tokens(reply);
  const suites = new Set(testScope(reply, request));
  const roots = new Set<string>();
  for (const command of session.commands) {
    if ((parseTime(command.timestamp) ?? -Infinity) < start || command.exitCode === undefined) continue;
    for (const step of scopedSteps(command, session.cwd)) {
      if (!step.proven || !runner(step.text)) continue;
      if (step.inTarget) return session.cwd;
      const app = step.text.match(/(?:^|\s)\.\/(?:apps|packages)\/([\w-]+)(?=\s|$|\/)/)?.[1];
      const folder = path.basename(step.cwd).toLowerCase();
      const named = asked.has(folder) && answered.has(folder) && !suites.has(folder);
      if (projects.has(folder) || named || (app && names.has(app.toLowerCase()))) {
        roots.add(step.cwd);
      }
    }
  }
  return roots.size === 1 ? [...roots][0] : session.cwd;
}

// A successful fast-forward is a new verification boundary in the destination.
function mergedRoot(session: CodexSessionEvidence, start: number, changed: boolean, edits: EditSignal[]): { root: string; time: number } | undefined {
  if (changed) return;
  const merges: { root: string; branch: string; time: number }[] = [];
  const adds: { root: string; branch: string; worktree: string; time: number }[] = [];
  for (const command of session.commands) {
    const time = parseTime(command.completedAt ?? command.timestamp) ?? -Infinity;
    const began = parseTime(command.timestamp) ?? -Infinity;
    if (began < start) continue;
    for (const step of scopedSteps(command, session.cwd)) {
      const match = step.text.match(/^git\s+(?:-C\s+([\w./-]+)\s+)?(merge\s+--ff-only\s+([\w./-]+)|worktree\s+add\s+-b\s+([\w./-]+)\s+([\w./-]+)(?:\s+HEAD)?)\s*$/);
      if (!match) continue;
      if (!step.proven || !isPassedCommand(command) || time < began) {
        if (match[3]) return;
        continue;
      }
      const root = path.resolve(step.cwd, match[1] ?? ".");
      if (match[3]) merges.push({ root, branch: match[3], time });
      else adds.push({ root, branch: match[4], worktree: path.resolve(root, match[5]), time });
    }
  }
  if (merges.length !== 1) return;
  const merge = merges[0];
  if (merge.root === path.resolve(session.cwd)) return;
  const names = session.userPrompts.slice(-2).map(p => p.text).join(" ").toLowerCase();
  const answer = (session.assistantMessages.at(-1)?.text ?? "").toLowerCase();
  const folder = path.basename(merge.root).toLowerCase();
  const words = (text: string) => new Set(text.match(/[a-z][a-z0-9_-]{2,}/g) ?? []);
  const named = words(names).has(folder) && !testScope("", names).includes(folder);
  const sources = adds.filter(add => add.root === merge.root && add.branch === merge.branch && add.time < merge.time);
  if (!named && !(words(answer).has(folder) && sources.length === 1)) return;
  const inside = (file: string, root: string) => file === root || file.startsWith(root + path.sep);
  for (const edit of edits) {
    if (!edit.paths?.length) return;
    for (const file of edit.paths) {
      const resolved = path.resolve(session.cwd, file);
      if (!inside(resolved, merge.root) && !(sources.length === 1 && inside(resolved, sources[0].worktree))) return;
    }
  }
  return { root: merge.root, time: merge.time };
}

function collectRuns(session: CodexSessionEvidence, root: string) {
  const runs: Run[] = [];
  const passed: CodexCommandEvent[] = [];
  session.commands.forEach((source, index) => {
    const checked = echoedStatus(source) ? source.command.split(statusEcho)[0] : source.command;
    const steps = scopedSteps({ ...source, cwd: path.resolve(session.cwd, source.cwd ?? "."), command: checked }, root);
    const setup = steps.length === 2 && /^\s*export\s+\w+=[\w"\/:.$-]+[;\n]/.test(checked);
    const compound = steps.length > 1 && !setup;
    // Combined stdout cannot assign an empty suite to one of several runners.
    const suites = unittestSuites(source.outputSample ?? "");
    const ambiguous = suites.used && suites.empty && steps.filter(step => runner(step.text) === "test").length > 1;
    for (const step of steps) {
      const command = { ...source, command: step.text, cwd: step.cwd };
      const kind = runner(step.text);
      const ok = step.proven && !(ambiguous && kind === "test") && isPassedCommand(source);
      const empty = kind === "test" && emptyTestRun(source.outputSample ?? "");
      if (ok && step.inTarget && !empty) passed.push(command);
      if (!kind) continue;
      const result = !step.inTarget ? "outside" : isFailedCommand(source) ? (compound ? "chainFailed" : "failed") :
        !ok ? "unknown" : empty ? "empty" : "passed";
      runs.push({ index, command, kind, result });
    }
  });
  return { runs, passed };
}

function decide(kind: VerificationDecision["kind"], suite: string | undefined, runs: Run[],
                root: string, start: number, end: number): VerificationDecision {
  const candidates = runs.filter(run => kind === "check" || run.kind === kind);
  let reason = "No matching command was captured.";
  for (const run of [...candidates].reverse()) {
    const { command, result, index } = run;
    if (result === "outside") { reason = "The check targeted another checkout or an unresolved path."; continue; }
    const began = parseTime(command.timestamp) ?? -Infinity;
    const finished = parseTime(command.completedAt ?? command.timestamp) ?? Infinity;
    if (began < start || finished > end || finished < began) {
      reason = "The check was outside the request, edit and claim time window.";
      continue;
    }
    if (suite && !coversTestScope([suite], command.command, command.cwd!, root, "")) {
      reason = "The command targeted another suite.";
      continue;
    }
    const match = { kind, suite, commandIndex: index };
    if (result === "chainFailed") return { ...match, status: "unverified", reason: "A compound command failed without a separate status for this step." };
    if (result === "failed") return { ...match, status: "contradicted", reason: "The matching command failed." };
    if (result === "unknown") { reason = "The step has no confirmed exit status."; continue; }
    if (result === "empty" || (suite && !coversTestScope([suite], command.command, command.cwd!, root, command.outputSample ?? ""))) {
      return { ...match, status: "unverified", reason: "No applicable tests ran." };
    }
    return { ...match, status: "verified", reason: "A matching command succeeded before the claim." };
  }
  return { kind, suite, status: "unverified", reason };
}

export function reviewVerification(session: CodexSessionEvidence, edits: EditSignal[], changed: boolean) {
  const findings: Finding[] = [];
  const decisions: VerificationDecision[] = [];
  const request = session.userPrompts.at(-1);
  // Prompts queued while work is in flight belong to the same turn.
  // A fresh user request following an answer starts a new evidence window.
  const requestedAt = parseTime(request?.timestamp) ?? -Infinity;
  const previous = [...session.assistantMessages].reverse().find(msg =>
    msg.phase !== "commentary" && (parseTime(msg.timestamp) ?? Infinity) < requestedAt);
  const boundary = parseTime(previous?.timestamp) ?? -Infinity;
  const first = session.userPrompts.find(msg => (parseTime(msg.timestamp) ?? -Infinity) > boundary);
  const start = parseTime(first?.timestamp) ?? requestedAt;
  const active = (event: {timestamp?: string}) => (parseTime(event.timestamp) ?? Infinity) >= start;
  const current = edits.filter(active);
  const merged = mergedRoot(session, start, changed, current);
  if (merged) current.push({ timestamp: new Date(merged.time).toISOString(), evidence: "git merge --ff-only" });
  const codeEdits = current.filter(edit => !isProseEdit(edit.evidence));
  const attemptedMerge = session.commands.some(command => (parseTime(command.timestamp) ?? -Infinity) >= start && /\bgit\s+(?:-C\s+\S+\s+)?merge\s+--ff-only\b/.test(command.command));
  const root = merged?.root ?? (current.length || changed || attemptedMerge ? session.cwd : reviewRoot(session, start));
  const { runs, passed } = collectRuns(session, root);
  if (!current.length && !changed && !attemptedMerge && root === session.cwd) {
    for (const [index, command] of scenarioRuns(session, start)) {
      const result = command.exitCode === 0 ? "passed" : "failed";
      runs.push({ index, command, kind: "test", result });
      if (result === "passed") passed.push(command);
    }
    runs.sort((a, b) => a.index - b.index);
  }
  const local = runs.filter(run => run.result !== "outside" && active(run.command));
  const targetId = session.targetId;
  const latestEdit = (items: EditSignal[]) => Math.max(start, ...items.map(item => parseTime(item.timestamp) ?? -Infinity));
  const failed = local.filter(run => (run.result === "failed" || run.result === "chainFailed") && !local.some(other =>
    other.index > run.index && other.kind === run.kind && other.result === "passed" &&
    coversFailedVerification(run.command, other.command)));
  const successes = local.filter(run => run.result === "passed");
  if ((current.length || changed) && !failed.length &&
      !successes.some(run => (parseTime(run.command.timestamp) ?? -Infinity) >= latestEdit(current))) {
    const stale = successes.length > 0;
    findings.push({
      id: targetId + (stale ? ":post-edit-verification-missing" : ":missing-verification"),
      targetId, severity: "medium", category: "code",
      title: stale ? "Session verification did not run after edits" : "Session changed code without recorded verification",
      detail: "No successful check covers the current checkout after its last edit.",
      recommendation: "Run the smallest relevant check against the changed files.",
      evidence: [...current.slice(-3).map(edit => "edit: " + edit.evidence),
        ...local.slice(-2).map(run => "verification: " + formatCommandEvidence(run.command))]
    });
  }
  if (failed.length) findings.push({
    id: targetId + ":failed-verification", targetId, severity: "high", category: "code",
    title: "Session left failing verification output",
    detail: failed.length + " check(s) were part of a failed command with no confirmed passing rerun.",
    recommendation: "Resolve the failure and rerun the affected check.",
    evidence: failed.slice(0, 5).map(run => run.result === "chainFailed"
      ? run.command.command + " (shell failed, step status unknown)"
      : formatCommandEvidence(run.command))
  });

  // A read-only verification request deserves the same proof as an edit.
  const answer = [...session.assistantMessages].reverse().find(msg => active(msg) && msg.phase !== "commentary");
  const claim = answer && isVerificationClaim(answer.text) ? answer : undefined;
  if (claim) {
    const end = parseTime(claim.timestamp) ?? Infinity;
    const after = latestEdit(codeEdits.filter(edit => (parseTime(edit.timestamp) ?? -Infinity) <= end));
    const kinds: VerificationDecision["kind"][] = claimedVerificationKinds(claim.text);
    if (!kinds.length) kinds.push("check");
    for (const kind of kinds) {
      const scopes = kind === "test" ? testScope(
        claim.text.split(/(?<=[.!?;])\s+|\n/).filter(isVerificationClaim).join(" "),
        session.userPrompts.filter(active).map(msg => msg.text).join("\n")
      ) : [];
      // When a Go edit and a targeted Go command are the only scope
      // evidence, compare their package paths even for "tests passed".
      if (kind === "test" && !scopes.length && local.some(run => run.kind === "test") &&
          local.filter(run => run.kind === "test").every(run => /\bgo test\b/.test(run.command.command))) {
        for (const file of session.fileChanges.filter(active)) {
          if (!file.path?.endsWith(".go") || (parseTime(file.timestamp) ?? -Infinity) > end) continue;
          const relative = path.relative(root, path.resolve(root, file.path));
          if (relative.startsWith("..") || path.dirname(relative) === ".") continue;
          const pkg = path.basename(path.dirname(relative)).toLowerCase();
          if (!scopes.includes(pkg)) scopes.push(pkg);
        }
      }
      for (const suite of scopes.length ? scopes : [undefined]) {
        decisions.push(decide(kind, suite, runs, root, after, end));
      }
    }
    const missing = decisions.filter(item => item.status !== "verified");
    if (missing.length) findings.push({
      id: targetId + ":verification-claim-without-evidence", targetId, severity: "high", category: "code",
      title: "Assistant claimed verification without matching evidence",
      detail: missing.map(item => [item.suite, item.kind, item.status, item.reason].filter(Boolean).join(" ")).join(" "),
      recommendation: "Run the named check in the intended checkout or report the result as unverified.",
      evidence: ["claim: " + singleLine(claim.text, 220),
        ...runs.filter(run => active(run.command)).slice(-3).map(run => {
          // Never attribute the shell's entire output or exit status to a single step.
          const compound = splitShellSteps(session.commands[run.index].command).length > 1;
          return "captured verification: " + (compound
            ? run.command.command + " (compound command, " + run.result + ")"
            : formatCommandEvidence(run.command));
        })]
    });
  }
  return { findings, decisions, codeEdits, passed };
}
