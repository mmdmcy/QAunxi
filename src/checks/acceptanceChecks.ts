import { scenarioRuntime } from "./scenarioEvidence.ts";
import { successfulSteps } from "./shellSteps.ts";
import type { CodexCommandEvent, CodexSessionEvidence, Finding } from "../core/types.ts";
import { withoutHeredocBodies } from "../evidence/sessionShared.ts";

// A recorded action is evidence to inspect, never a proof of semantic correctness.
const runtime = /\b(?:end[- ]to[- ]end|e2e|integration|manual compaction|automatic compaction|real (?:session|client|device|browser|runtime)|live (?:test|check|probe))s?\b/i;
const regression = /\b(?:regression|negative (?:case|test)|failure (?:case|path)|edge case)s?\b/i;
const independent = /\b(?:independent(?:ly)? (?:review|audit|qa|agent)|second opinion|fresh (?:agent|reviewer))s?\b/i;
const finished = /\b(?:done|fixed|complete[d]?|implemented|verified|all (?:passed|set)|passed|ready|shipped|works)\b/i;
const limited = /\b(?:not (?:yet )?(?:done|complete|verified|tested|run)|unverified|blocked|unable to|could not|couldn't|pending|still open)\b/i;

function exercised(command: CodexCommandEvent, kind: "runtime" | "negative"): boolean {
  const cmd = withoutHeredocBodies(command.command);
  const output = command.outputSample?.trim();
  if (!output || /(?:^|[\s/_.:-])(?:mock|fake|stub|dry-run|collect-only|list-tests|help)(?:[\s/_.:-]|$)/i.test(cmd)) return false;
  if (/\b(?:0 tests? (?:ran|passed)|no tests? (?:found|ran)|skipped all)\b/i.test(output)) return false;
  // A test-like filename or successful echo is not a recorded result.
  const runner = /^(?:env\s+(?:-u\s+[\w-]+\s+)*)?(?:[\w-]+=\S+\s+)*(?:[\w./-]+\/)?(?:node|python3?|npm|pnpm|bun|yarn|pytest|go|cargo|playwright|bash|sh|qaunxi|codex|curl|wget|\.\/[\w.-]+)\s/i;
  const invoked = successfulSteps(cmd).filter((part) => runner.test(part));
  if (!invoked.length) return false;
  if (kind === "negative") {
    return output.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").split("\n").some((line) =>
      /(?:\b(?:ok|passed|pass)\b|✔|✓)/i.test(line) &&
      /\b(?:regression|negative|failure.path|rejects?|invalid|warns for|edge.case|fails.when|denies|refuses)\b|^\s*--- PASS: .*[/ ]failed\b/i.test(line) &&
      !/(?:^\s*(?:---\s*)?(?:skip|fail|not ok)\b|\b(?:skipped|todo)\b)/i.test(line));
  }
  if (scenarioRuntime(command)) return true;
  if (invoked.some((step) => /\b(?:curl|wget)\b/.test(step)) && /HTTP\/[\d.]+\s+2\d\d/.test(output)) return true;
  if (!invoked.some((step) => /(?:^|[\s/_.:-])(?:e2e|integration|smoke|live|probe|playwright)(?:[\s/_.:-]|$)/i.test(step))) return false;
  return output.replace(/_/g, " ").split("\n").some((line) =>
    /\b(?:e2e|integration|smoke|probe|live|postCompact|userPromptSubmit|end.to.end)\b/i.test(line) &&
    /(?:\b(?:ok|passed|pass|succeeded|completed)\b|✔|✓)/i.test(line) &&
    !/\b(?:skipped|todo|not ok|failed|mock|unit)\b/i.test(line));
}

export function acceptanceFindings(
  evidence: CodexSessionEvidence, edits: { timestamp?: string; evidence: string }[], passed: CodexCommandEvent[]
): Finding[] {
  const reply = evidence.assistantMessages.at(-1);
  const request = evidence.userPrompts.at(-1);
  if (!reply || reply.phase === "commentary" || !finished.test(reply.text)) return [];
  const start = Date.parse(request?.timestamp ?? "");
  const end = Date.parse(reply.timestamp ?? "");
  if (!(start <= end)) return [];
  const inTurn = edits.filter((edit) => {
    const time = Date.parse(edit.timestamp ?? "");
    return time >= start && time <= end;
  });
  const last = Math.max(start, ...inTurn.map((edit) => Date.parse(edit.timestamp!)));
  const replyClaims = reply.text.split(/(?<=[.!?;])\s+|\n/).filter((line) => !limited.test(line) && finished.test(line)).join(" ");
  if (!replyClaims) return [];
  const task = request?.text ?? "";
  const changed = inTurn.length > 0;
  // A single short follow-up ("fix it") may not name the integration.
  const surfaces = inTurn.map((edit) => edit.evidence).join(" ");
  const broad = changed && (/(?:^|[\/_. -])(?:hooks?|workflows?|integration|migrations?)(?:[\/_. -]|$)/i.test(surfaces) ||
    /\b(?:workflow|hook|integration|automation|deployment|migration|end.to.end)s?\b/i.test(task) ||
    /\b(?:qa everything|all requirements|every single|all cases)\b/i.test(task));
  const runs = passed.filter((cmd) => Date.parse(cmd.timestamp ?? "") >= last &&
    Date.parse(cmd.completedAt ?? cmd.timestamp ?? "") <= end);
  const gaps: string[] = [];
  const privacyTerm = /\b(?:end[- ]to[- ]end|e2e)\s+(?:zero[- ](?:data[- ])?retention|zdr|encryption (?:terms|polic(?:y|ies)|requirements?))\b/gi;
  if ((runtime.test(replyClaims.replace(privacyTerm, "")) || (changed && runtime.test(task.replace(privacyTerm, ""))) || broad) &&
      !runs.some((cmd) => exercised(cmd, "runtime"))) gaps.push("exercise the changed path through its real entry point");
  if ((regression.test(replyClaims) || (changed && regression.test(task)) || broad) &&
      !runs.some((cmd) => exercised(cmd, "negative"))) gaps.push("run a negative or regression case that would catch the defect");
  if ((independent.test(replyClaims) || (changed && independent.test(task)) || broad) &&
      !evidence.toolCalls.some((call) => call.name === "independent_review_returned" && call.ok &&
        Date.parse(call.reviewStartedAt ?? "") >= last && Date.parse(call.timestamp ?? "") <= end)) {
    gaps.push("obtain and inspect an independent review of the final change where permitted");
  }
  const expected = [...task.matchAll(/^\s*(\d+)[.)]\s+/gm)].map((m) => m[1]);
  const results = reply.text.replace(/\*\*/g, "").split("\n");
  if (changed && expected.length > 1 && expected.some((n) => !results.some((line) =>
    line.trim().match(/^(\d+)[.)]\s+(.+)/)?.[1] === n && line.trim().split(/\s+/).length > 2))) {
    gaps.push("account for each numbered request with its result or blocker");
  }
  if (broad && !expected.length && !/\b(?:tested|checked|verified|reproduced|failed|passed|ran|blocked|unverified|observed)\b/i.test(reply.text)) {
    gaps.push("report the behavior checked and remaining limitations for each requested outcome");
  }
  if (!gaps.length) return [];
  return [{
    id: `${evidence.targetId}:acceptance-evidence-gap`, targetId: evidence.targetId,
    category: "code", severity: "medium", title: "Completion needs a coverage review",
    detail: gaps.length + " checks lack matching evidence in this turn.",
    evidence: gaps,
    recommendation: gaps.join(". ") + ". Compare the actual result with each request. Fix omissions, rerun affected checks and disclose anything still unverified. Respect permissions and requested format."
  }];
}
