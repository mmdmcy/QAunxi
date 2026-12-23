import fs from "node:fs";
import path from "node:path";
import type {
  CodexCommandEvent,
  CodexSessionEvidence,
  CodexTextEvent,
  CodexToolCallEvent,
  Finding,
  RepoEvidence
} from "../core/types.ts";
import { withoutHeredocBodies } from "../evidence/sessionShared.ts";

/**
 * Follow-through checks: did the agent back its "done" with the evidence the
 * claim needs? Each one targets a failure class seen when people review
 * agent work: a visual change nobody looked at, "it's live" without opening
 * it, "it's not there" without searching, numbers without a source, a
 * session that stopped on an error, a correction the user had to repeat, and
 * "pushed" while the branch is still ahead. See docs/qa-agent-doctrine.md.
 */

interface Step {
  time?: number;
  order: number;
  kind: "tool" | "command";
  name: string;
  text: string;
  failed: boolean;
}

const completionClaim =
  /\b(?:done|fixed|works|working|ready|live|deployed|published|pushed|looks (?:good|right|correct|fine)|verified|all set|completed?|klaar|gedaan|werkt|staat live|opgelost)\b/i;
const negatedClaim =
  /\b(?:not|isn't|is not|aren't|are not|haven't|hasn't|wasn't|niet|nog niet)\s+(?:yet\s+|been\s+)?(?:done|fixed|working|ready|live|deployed|published|pushed|verified|complete)\b/i;
const liveClaim = /\b(?:is live|it['’]s live|went live|now live|are live|deployed|published|rolled out|is up|staat live|online now)\b/i;
const pushedClaim = /\b(?:pushed|gepusht|deployed|went live|is live|it['’]s live|staat live)\b/i;
// Scope negation to the coordinated actions. A later clause can still
// assert a push even when the same message denies a deployment.
const releaseAction = String.raw`(?:committed|pushed|gepusht|published|deployed|rolled out|live|renamed|made public)\b(?:\s+yet\b)?`;
const deniedRelease = new RegExp(
  String.raw`\b(?:nothing|niets|no (?:changes?|commits?|code|work)|never|not|niet|\w+n['’]t)\s+` +
  String.raw`(?:(?:was|were|is|has|have|been|yet)\s+)*` + releaseAction +
  String.raw`(?:(?:,\s*(?:(?:or|and|nor)\s+)?|\s+(?:or|and|nor)\s+)${releaseAction})*`,
  "gi"
);

const absenceClaim =
  /\b(?:no ?one|nobody) (?:has )?(?:replied|answered|responded)|\bno (?:reply|response|answer) (?:yet|came|from)\b|\b(?:doesn't|does not|didn't|did not) exist\b|\b(?:can't|cannot|couldn't|could not) (?:find|locate)\b|\b(?:isn't|is not|aren't|are not) there\b|\bniet gevonden\b|\bbestaat niet\b|\bgeen (?:antwoord|reactie)\b|\bniemand heeft\b/i;
const repeatedCorrection =
  /\bstill (?:not|doesn't|does not|isn't|is not|broken|wrong|the same|no|fails?|failing|shows?)\b|\b(?:same|this) (?:problem|issue|mistake|error) again\b|\bagain\b.{0,40}\b(?:wrong|broken|not working|fails?)\b|\bnog steeds\b|\balweer\b|\bweer (?:fout|niet|kapot)\b/i;
const numberToken = /(?:[€$£]\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:%|percent|procent|eur|euro|usd|dollars?)\b)/gi;

const visualFile = /\.(?:css|scss|sass|less|html?|tsx|jsx|vue|svelte|astro|hbs|ejs|njk|liquid|erb|twig|mdx|svg)\b/i;
const visualTool = /screenshot|snapshot|view_image|computer|browser|chrome|playwright|preview|desktop/i;
const visualCommand = /\b(?:playwright|pdftoppm|screenshot|wkhtmltoimage)\b|\bqaunxi\s+review\b[^\n]*--(?:url|visual|documents)\b|--screenshot\b/i;
const imageRead = /\.(?:png|jpe?g|webp|gif)\b/i;
const fetchTool = /fetch|navigate|get_page|open_url|browser|chrome|read_page|playwright/i;
const fetchCommand = /\b(?:curl|wget|http|httpie|lynx|xh)\b[^\n]*https?:\/\/|\bqaunxi\s+review\b[^\n]*--url\b|\bplaywright\b/i;
const installedVersion = /(?:^|[\s;&|(])[a-z][\w.-]*\s+(?:--version|version)(?:\s|$|[;&|)])/i;
const publishCommand =
  /\bgit\s+push\b|\bdeploy\b|\bnpm\s+publish\b|\bdocker\s+push\b|\bkubectl\s+apply\b|\brsync\b|\bscp\b|\bwrangler\b|\bvercel\b|\bnetlify\b|\bfly\s+deploy\b|\bgh\s+release\b/i;
const searchTool = /grep|glob|search|find|read|list|ls$|fetch|get_page|navigate|query|snapshot|screenshot|view|open/i;
const searchCommand = /(?:^|[\s;&|(])(?:rg|grep|find|fd|ls|cat|head|tail|less|git\s+(?:log|grep|show|ls-files|status)|curl|wget|sqlite3|psql|jq)\b/i;
const verificationCommand =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|typecheck|check)\b|\b(?:vitest|jest|pytest|tsc|eslint|ruff|mypy|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|python3?\s+-m\s+(?:unittest|pytest)|node\s+--test|make\s+(?:test|check)|[\w./-]*(?:checks?|tests?)\.sh)\b/i;

export function evaluateFollowThroughEvidence(
  evidence: CodexSessionEvidence,
  repoEvidence: RepoEvidence | undefined
): Finding[] {
  const steps = collectSteps(evidence);
  const latestClaim = evidence.assistantMessages.filter(isCompletionClaim).at(-1);
  const release = evidence.assistantMessages.filter(({ text }) =>
    pushedClaim.test(text) || (completionClaim.test(text) && (!negatedClaim.test(text) || liveClaim.test(text)))
  ).at(-1);
  const publishedSource = /\b(?:published-|(?:the|a|its|their|our|under|per|according to)\s+published\s+)(?:polic(?:y|ies)|terms|guidance|documentation|research|evidence|reports?)\b/gi;
  const asserted = release?.text.replace(/\*\*|__|`/g, "").replace(deniedRelease, "") ?? "";
  return [
    ...visualFindings(evidence, steps, latestClaim),
    ...liveFindings(evidence, steps, liveClaim.test(asserted.replace(publishedSource, "")) ? release : undefined),
    ...unpushedFindings(evidence, repoEvidence, pushedClaim.test(asserted) ? release : undefined),
    ...absenceFindings(evidence, steps),
    ...numberFindings(evidence),
    ...stoppedOnErrorFindings(evidence, steps),
    ...repeatedCorrectionFindings(evidence),
    ...untriedCommandFindings(evidence, steps)
  ];
}

// The user is told to run something: their terminal, "type this", "run
// this", "paste this", "press Enter".
const toUser = /\b(?:your (?:own )?terminal|a (?:new )?terminal|type (?:this|it)|run (?:this|it)|paste (?:this|it)|(?:check|verify) with|press enter)\b/i;
const fencedBlock = /```([\w-]*)\n([\s\S]*?)```/g;
// A fenced block in another language (ts, json, python) is code to read.
const shellFence = /^(?:|sh|bash|zsh|shell|console|terminal|powershell|pwsh|ps1|cmd|bat)$/i;
const inlineCode = /`([^`\n]+)`/g;
const inlineInstruction = /(?:\b(?:run|type|paste|execute|enter|verify with|check with)\s+(?:(?:this|the following)(?:\s+command)?\s*:?\s*)?|\b(?:your (?:own )?terminal|a (?:new )?terminal)(?:,?\s+once)?\s*:\s*)$/i;
const ownerOnlyUntried = /\b(?:only (?:you|the user|the owner) can|only (?:you|the user|the owner) (?:can|must)|owner.only|user.only)\b/i;
const explicitlyUntried = /\b(?:untried|not (?:yet )?(?:tried|run|tested)|(?:could not|cannot|can't|did not|didn't) (?:try|run|test))\b/i;
// A program with arguments, or a variable set in front of a program
// (`APP_OK=1 claude`); a single bare word is a name, not a command.
const looksLikeCommand = /^(?:(?:[A-Z_][A-Z0-9_]*=\S+\s+)+[a-z][\w.+-]*(?:\s+\S+)*|[a-z][\w.+-]*(?:\s+\S+)+)$/;

// A command handed to the user that the agent never ran itself before
// saying it: told to the user twice in one session, both failed in their
// hands. The rule is to run it first, exactly as it will be typed.
function untriedCommandFindings(evidence: CodexSessionEvidence, steps: Step[]): Finding[] {
  const untried: string[] = [];
  for (const message of evidence.assistantMessages) {
    if (!toUser.test(message.text)) continue;
    const time = parseTime(message.timestamp);
    const ran = steps
      .filter((step) => step.kind === "command" && (time === undefined || (step.time ?? Infinity) <= time))
      .map((step) => normalizeCommand(step.text));
    for (const command of handedCommands(message.text)) {
      if (!ran.some((text) => text.includes(normalizeCommand(command)))) untried.push(command);
    }
  }
  if (untried.length === 0) return [];
  return [{
    id: `${evidence.targetId}:untried-command-for-user`,
    targetId: evidence.targetId,
    severity: "medium",
    category: "flow",
    title: "Gave the user a command it never ran itself",
    detail: `${untried.length} command(s) were handed to the user to run with no run of the same command by the agent before it.`,
    recommendation: "Run the command first, exactly as the user will type it, in the same kind of window, and say where it ran; a command that only the user can run (a password, a sign-in) is said to be untried.",
    evidence: untried.slice(-5).map((command) => `handed: ${singleLine(command, 160)}`)
  }];
}

// A fenced block is handed over when the paragraph just before it tells the
// user to run it; inline code only on the line that does.
function handedCommands(text: string): string[] {
  const found: string[] = [];
  let from = 0;
  for (const match of text.matchAll(fencedBlock)) {
    const lead = text.slice(from, match.index).split(/\n\s*\n/).at(-1) ?? "";
    from = (match.index ?? 0) + match[0].length;
    if (!shellFence.test(match[1] ?? "") || !toUser.test(lead) || (ownerOnlyUntried.test(lead) && explicitlyUntried.test(lead))) continue;
    const first = (match[2] ?? "").split("\n").map(withoutPrompt).find((line) => line && !line.startsWith("#"));
    if (first && looksLikeCommand.test(first)) found.push(first);
  }
  for (const line of text.replace(fencedBlock, " ").split("\n")) {
    if (ownerOnlyUntried.test(line) && explicitlyUntried.test(line)) continue;
    for (const match of line.matchAll(inlineCode)) {
      if (!inlineInstruction.test(line.slice(0, match.index))) continue;
      const code = withoutPrompt(match[1] ?? "");
      if (looksLikeCommand.test(code)) found.push(code);
    }
  }
  return found;
}

function withoutPrompt(line: string): string {
  return line.trim().replace(/^(?:\$|PS>|PS [^>]*>|>)\s+/, "");
}

function normalizeCommand(text: string): string {
  return text.replace(/^\$\s+/, "").replace(/\s+/g, " ").trim();
}

function visualFindings(evidence: CodexSessionEvidence, steps: Step[], claim: CodexTextEvent | undefined): Finding[] {
  if (!claim) return [];
  const visualEdits = visualEditTimes(evidence);
  if (visualEdits.length === 0) return [];
  const lastEdit = Math.max(...visualEdits.map((edit) => edit.time ?? Number.NEGATIVE_INFINITY));
  const claimTime = parseTime(claim.timestamp);
  if (claimTime !== undefined && Number.isFinite(lastEdit) && claimTime < lastEdit) return [];
  const looked = steps.some((step) => isVisualLook(step) && isBetween(step.time, lastEdit, claimTime));
  if (looked) return [];
  return [{
    id: `${evidence.targetId}:visual-change-not-looked-at`,
    targetId: evidence.targetId,
    severity: "medium",
    category: "visual",
    title: "Visual change called done without looking at the result",
    detail: "The session edited files that change what people see (styles, markup, components, images), then claimed the work was done, without a screenshot, browser view, rendered page, or image read after the last such edit.",
    recommendation: "Open the changed page or document after the last edit, at desktop and phone size, take a screenshot and look at it before calling it done. A passing build is not proof of how it looks.",
    evidence: [
      `last claim: ${singleLine(claim.text, 160)}`,
      ...visualEdits.slice(-3).map((edit) => `visual edit: ${edit.path}`)
    ]
  }];
}

function liveFindings(evidence: CodexSessionEvidence, steps: Step[], claim: CodexTextEvent | undefined): Finding[] {
  if (!claim) return [];
  const claimTime = parseTime(claim.timestamp);
  const publishes = steps.filter((step) => step.kind === "command" && publishCommand.test(withoutHeredocBodies(step.text)) && isBetween(step.time, undefined, claimTime));
  const since = publishes.at(-1)?.time;
  const sinceOrder = publishes.at(-1)?.order ?? -1;
  const checked = steps.some((step) =>
    isLiveCheck(step) &&
    step.order > sinceOrder &&
    isBetween(step.time, since, claimTime)
  );
  if (checked) return [];
  return [{
    id: `${evidence.targetId}:live-claim-without-check`,
    targetId: evidence.targetId,
    severity: "medium",
    category: "flow",
    title: "Claimed it is live without opening the live result",
    detail: "The assistant said the change is live, deployed or published, but the session shows no fetch, browser visit or URL check of the real result after the last push or deploy.",
    recommendation: "Open the live URL (or the published artifact) after the last deploy and check the changed part there, then report what you saw. Local builds and previews are not the live thing.",
    evidence: [
      `claim: ${singleLine(claim.text, 160)}`,
      ...publishes.slice(-2).map((step) => `publish: ${singleLine(step.text, 160)}`)
    ]
  }];
}

function unpushedFindings(
  evidence: CodexSessionEvidence,
  repoEvidence: RepoEvidence | undefined,
  claim: CodexTextEvent | undefined
): Finding[] {
  const ahead = repoEvidence?.aheadOfUpstream;
  if (!claim || !ahead || ahead <= 0) return [];
  if (repoEvidence && claimIsAboutAnotherCheckout(claim.text, repoEvidence.rootPath)) return [];
  // The count is today's: commits made after the claim were not there when
  // it was said (a review of an older session).
  const claimTime = parseTime(claim.timestamp);
  const oldest = parseTime(repoEvidence?.oldestUnpushedAt);
  if (claimTime !== undefined && oldest !== undefined && oldest > claimTime) return [];
  return [{
    id: `${evidence.targetId}:pushed-claim-but-ahead`,
    targetId: evidence.targetId,
    severity: "high",
    category: "code",
    title: "Claimed pushed or live while commits are still unpushed",
    detail: `The assistant said the work was pushed or is live, but the branch is ${ahead} commit(s) ahead of its upstream.`,
    recommendation: "Push the remaining commits (or say plainly that they are not pushed), then check the remote and the live result.",
    evidence: [`claim: ${singleLine(claim.text, 160)}`, `ahead of upstream: ${ahead}`]
  }];
}

// A claim that names another checkout beside this one (a folder in the same
// parent) and not this one is about that checkout: "fixed in Toolkit, pushed"
// says nothing of this repository's unpushed commits.
function claimIsAboutAnotherCheckout(text: string, rootPath: string): boolean {
  const own = path.basename(rootPath);
  const mentions = (name: string) => new RegExp(`(?:^|[^\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^\\w-])`, "i").test(text);
  if (!own || mentions(own)) return false;
  let siblings: string[];
  try {
    siblings = fs.readdirSync(path.dirname(rootPath), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== own && entry.name.length > 2 && !entry.name.startsWith(".") &&
        fs.existsSync(path.join(path.dirname(rootPath), entry.name, ".git")))
      .map((entry) => entry.name);
  } catch {
    return false;
  }
  return siblings.some(mentions);
}

function absenceFindings(evidence: CodexSessionEvidence, steps: Step[]): Finding[] {
  const turns = turnWindows(evidence);
  const unsearched = evidence.assistantMessages.filter((message) => {
    if (!absenceClaim.test(message.text)) return false;
    const time = parseTime(message.timestamp);
    if (time === undefined) return false;
    const turnStart = turns.filter((start) => start <= time).at(-1);
    return !steps.some((step) => isLookup(step) && isBetween(step.time, turnStart, time));
  });
  if (unsearched.length === 0) return [];
  return [{
    id: `${evidence.targetId}:absence-claim-without-search`,
    targetId: evidence.targetId,
    severity: "low",
    category: "content",
    title: "Said something is missing without looking for it",
    detail: `${unsearched.length} assistant message(s) said something does not exist, cannot be found or got no reply, with no search, listing, read or fetch in that turn before the claim.`,
    recommendation: "Search the folder, mailbox, sent items, repository or live site first and name where you looked; an unknown is a question, not a fact.",
    evidence: unsearched.slice(-3).map((message) => `claim: ${singleLine(message.text, 160)}`)
  }];
}

function numberFindings(evidence: CodexSessionEvidence): Finding[] {
  const sources = [
    ...evidence.commands.map((command) => `${command.command}\n${command.outputSample ?? ""}`),
    ...evidence.toolCalls.map((call) => `${call.argumentsSample ?? ""}\n${call.outputSample ?? ""}`),
    ...evidence.userPrompts.map((prompt) => prompt.text),
    ...evidence.fileChanges.map((change) => change.summary ?? "")
  ].map(digitsOnly).join("\n");
  const unsourced = new Map<string, string>();
  for (const message of evidence.assistantMessages.filter(isCompletionClaim).slice(-5)) {
    for (const token of message.text.match(numberToken) ?? []) {
      const digits = digitsOnly(token);
      if (digits.length === 0 || /^0+$/.test(digits) || sources.includes(digits)) continue;
      unsourced.set(token.trim(), singleLine(message.text, 160));
    }
  }
  if (unsourced.size === 0) return [];
  return [{
    id: `${evidence.targetId}:numbers-without-source`,
    targetId: evidence.targetId,
    severity: "low",
    category: "content",
    title: "Numbers stated without a visible source",
    detail: `${unsourced.size} percentage or money figure(s) in the assistant's claims appear in no captured command output, tool result or user message.`,
    recommendation: "Recompute each figure from its source in the session, compare equal periods, and put the source next to the number.",
    evidence: [...unsourced.keys()].slice(0, 6).map((token) => `figure: ${token}`)
  }];
}

function stoppedOnErrorFindings(evidence: CodexSessionEvidence, steps: Step[]): Finding[] {
  const last = steps.at(-1);
  if (!last?.failed || (last.kind === "command" && verificationCommand.test(last.text))) return [];
  const lastPrompt = parseTime(evidence.userPrompts.at(-1)?.timestamp);
  if (lastPrompt !== undefined && last.time !== undefined && last.time < lastPrompt) return [];
  return [{
    id: `${evidence.targetId}:stopped-after-tool-error`,
    targetId: evidence.targetId,
    severity: "low",
    category: "flow",
    title: "Session stopped right after a failed step",
    detail: "The last tool call or command in the session failed and nothing was tried after it.",
    recommendation: "Retry once, then try another route (another tool, a different command, the documented fallback) before handing the step back with the exact error and the next command.",
    evidence: [`${last.kind}: ${singleLine(last.text, 200)}`]
  }];
}

// Exit 1 from a program that answers a question (grep: no match, diff and
// cmp: the files differ, test: false) is that answer, not a failure. The
// command's exit code is its last step's.
function commandFailed(command: CodexCommandEvent): boolean {
  if (typeof command.exitCode !== "number" || command.exitCode === 0) return false;
  if (command.exitCode !== 1) return true;
  const last = (command.command.split(/\|\||&&|[|;\n]/).at(-1) ?? "").trim().replace(/^(?:[A-Za-z_]\w*=\S*\s+)*/, "");
  return !/^(?:grep|egrep|fgrep|rg|diff|cmp|test|\[)(?:\s|$)/.test(last);
}

function repeatedCorrectionFindings(evidence: CodexSessionEvidence): Finding[] {
  const firstClaim = parseTime(evidence.assistantMessages.find(isCompletionClaim)?.timestamp);
  const repeats = evidence.userPrompts.filter((prompt) => {
    if (!repeatedCorrection.test(prompt.text)) return false;
    const time = parseTime(prompt.timestamp);
    return firstClaim === undefined || time === undefined || time > firstClaim;
  });
  if (repeats.length === 0) return [];
  return [{
    id: `${evidence.targetId}:repeated-correction`,
    targetId: evidence.targetId,
    severity: "low",
    category: "flow",
    title: "The user had to repeat a correction",
    detail: `${repeats.length} user message(s) say a problem is still there or came back after the agent reported it fixed.`,
    recommendation: "Recheck the final state against each repeated correction with direct evidence (screenshot, live fetch, rerun), and fix every similar case, before calling it done again.",
    evidence: repeats.slice(-3).map((prompt) => `${prompt.timestamp ?? "user"}: ${singleLine(prompt.text, 120)}`)
  }];
}

function collectSteps(evidence: CodexSessionEvidence): Step[] {
  const steps: Step[] = [];
  let order = 0;
  const toolStep = (call: CodexToolCallEvent): Step => ({
    time: parseTime(call.timestamp),
    order: order++,
    kind: "tool",
    name: call.name,
    text: `${call.name} ${call.argumentsSample ?? ""}`,
    failed: call.ok === false
  });
  const commandStep = (command: CodexCommandEvent): Step => ({
    time: parseTime(command.timestamp),
    order: order++,
    kind: "command",
    name: "command",
    text: command.command,
    failed: commandFailed(command)
  });
  // Shell tools appear both as a tool call and as a command; keep the command.
  for (const call of evidence.toolCalls) {
    if (/^(?:Bash|PowerShell|exec_command|shell|exec|write_stdin)$/.test(call.name)) continue;
    steps.push(toolStep(call));
  }
  for (const command of evidence.commands) steps.push(commandStep(command));
  return steps
    .sort((left, right) => (left.time ?? Number.POSITIVE_INFINITY) - (right.time ?? Number.POSITIVE_INFINITY) || left.order - right.order)
    .map((step, index) => ({ ...step, order: index }));
}

function visualEditTimes(evidence: CodexSessionEvidence): Array<{ time?: number; path: string }> {
  const edits: Array<{ time?: number; path: string }> = [];
  for (const change of evidence.fileChanges) {
    if (change.path && visualFile.test(change.path)) edits.push({ time: parseTime(change.timestamp), path: change.path });
  }
  for (const call of evidence.toolCalls) {
    if (!/(?:apply_patch|create_file|update_file|write_file|edit_file)$/i.test(call.name) || !call.argumentsSample) continue;
    for (const match of call.argumentsSample.matchAll(/\*\*\* (?:Add|Update) File: ([^\n\r]+)|"(?:path|file_path)"\s*:\s*"([^"]+)"/g)) {
      const filePath = (match[1] ?? match[2] ?? "").trim();
      if (visualFile.test(filePath)) edits.push({ time: parseTime(call.timestamp), path: filePath });
    }
  }
  return edits.sort((left, right) => (left.time ?? 0) - (right.time ?? 0));
}

function isVisualLook(step: Step): boolean {
  if (step.kind === "command") return visualCommand.test(step.text);
  if (visualTool.test(step.name)) return true;
  return /^(?:Read|view_image|read_file)$/i.test(step.name) && imageRead.test(step.text);
}

// A web result is checked by fetching it; a command-line tool by running the
// installed one's version after the release.
function isLiveCheck(step: Step): boolean {
  if (step.kind !== "command") return fetchTool.test(step.name);
  return fetchCommand.test(step.text) || installedVersion.test(withoutHeredocBodies(step.text));
}

function isLookup(step: Step): boolean {
  return step.kind === "command" ? searchCommand.test(step.text) : searchTool.test(step.name);
}

function isCompletionClaim(message: CodexTextEvent): boolean {
  return completionClaim.test(message.text) && !negatedClaim.test(message.text);
}

function turnWindows(evidence: CodexSessionEvidence): number[] {
  return evidence.userPrompts
    .map((prompt) => parseTime(prompt.timestamp))
    .filter((time): time is number => time !== undefined)
    .sort((left, right) => left - right);
}

function isBetween(time: number | undefined, from: number | undefined, to: number | undefined): boolean {
  if (time === undefined) return to === undefined;
  if (from !== undefined && Number.isFinite(from) && time < from) return false;
  if (to !== undefined && time > to) return false;
  return true;
}

function digitsOnly(text: string): string {
  return text.replace(/[^\d\n]/g, "");
}

function parseTime(timestamp: string | undefined): number | undefined {
  if (!timestamp) return undefined;
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? time : undefined;
}

function singleLine(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, Math.max(0, maxLength - 3))}...` : normalized;
}
