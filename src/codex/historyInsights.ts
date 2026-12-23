import type { HistoryArchiveSession, HistoryArchiveStats, HistoryArchiveTurn } from "./historyArchive.ts";

export interface CodexHistoryInsightsInput {
  generatedAt: string;
  timezone: string;
  sessions: HistoryArchiveSession[];
  archive?: HistoryArchiveStats;
}

interface ModelSummary {
  model: string;
  effort: string;
  benchmark: boolean;
  sessions: Set<string>;
  turns: HistoryArchiveTurn[];
  userTurns: HistoryArchiveTurn[];
  agentTurns: HistoryArchiveTurn[];
  first?: string;
  last?: string;
}

type AllowanceAttribution = Map<string, number>;

interface RepeatedInstructionSummary {
  id: string;
  label: string;
  target: string;
  messages: number;
  sessions: Set<string>;
  first?: string;
  last?: string;
}

const repeatedInstructionPatterns: Array<{
  id: string;
  label: string;
  target: string;
  patterns: RegExp[];
}> = [
  {
    id: "verify-real-output",
    label: "Actually test or inspect the real output",
    target: "QAunxi workflow and repo verification commands",
    patterns: [
      /\b(?:actually |properly )?(?:test|verify|qa)(?: it| this| the)?\b/i,
      /\b(?:works?|look|behav(?:e|es|ior)) as (?:it|they) should\b/i,
      /\b(?:browser|visual|screenshot|mobile|iphone).{0,80}\b(?:test|check|inspect|qa)\b/i
    ]
  },
  {
    id: "finish-no-loose-ends",
    label: "Finish the full in-scope job without loose ends",
    target: "Agent autonomy/stopping contract",
    patterns: [
      /\bno loose ends?\b/i,
      /\b(?:finish|wrap) (?:it|this|everything|the work)(?: up)?\b/i,
      /\b(?:keep going|do not stop|don'?t stop|dont stop)\b/i
    ]
  },
  {
    id: "privacy-genericity",
    label: "Keep public repos private-safe and generally usable",
    target: "Safe Yeet and repo instructions",
    patterns: [
      /\b(?:do not|don'?t|dont|avoid).{0,60}\b(?:leak|private|personal|sensitive|secret)\b/i,
      /\b(?:generic|generalize|not (?:just|only) for me|others (?:can|who))\b/i,
      /\b(?:personally identifiable|pii|private hostname|private ip)\b/i
    ]
  },
  {
    id: "no-unrequested-ci",
    label: "Do not add or enable CI/GitHub Actions unless asked",
    target: "Safe Yeet and project instructions",
    patterns: [
      /\bno (?:ci|github actions?)\b/i,
      /\b(?:do not|don'?t|dont|never).{0,50}\b(?:ci|github actions?|workflow)\b/i,
      /\b(?:remove|disable).{0,50}\bgithub actions?\b/i
    ]
  },
  {
    id: "preserve-scope",
    label: "Preserve adjacent behavior and avoid scope overreach",
    target: "Refactor/change skills and regression checks",
    patterns: [
      /\b(?:didn'?t|did not|never) ask(?:ed)?\b/i,
      /\b(?:overreach|scope creep|too far|unrelated)\b/i,
      /\b(?:preserve|keep|do not remove|don'?t remove|dont remove).{0,80}\b(?:feature|behavior|functionality|route|terminal)\b/i
    ]
  },
  {
    id: "durable-memory",
    label: "Write durable notes, history, or handoff context",
    target: "Notetaker and QAunxi history workflow",
    patterns: [
      /\b(?:save|archive|backup|back up).{0,80}\b(?:history|conversation|session|codex)\b/i,
      /\b(?:write|keep|put).{0,50}\b(?:note|handoff|memory|md file|markdown)\b/i,
      /\b(?:remember|write (?:it|this) down)\b/i
    ]
  },
  {
    id: "centralize-local-state",
    label: "Centralize QAunxi state under its own local directory",
    target: "QAunxi paths and plugin skill",
    patterns: [
      /\bcentraliz(?:e|ed).{0,80}\b(?:qaunxi|folder|state|storage)\b/i,
      /\b(?:different|multiple).{0,40}\.?(?:qaunxi|quanxi) folders?\b/i,
      /\b(?:own|your) folder respectively\b/i
    ]
  },
  {
    id: "publish-intentionally",
    label: "Commit/push only with an intentional privacy and scope audit",
    target: "Safe Yeet",
    patterns: [
      /\b(?:commit|push|publish|yeet).{0,100}\b(?:privacy|private|sensitive|leak|generic|test|verify)\b/i,
      /\b(?:privacy|private|sensitive|leak|generic).{0,100}\b(?:commit|push|publish|yeet)\b/i
    ]
  }
];

export function renderCodexHistoryFindings(input: CodexHistoryInsightsInput): string {
  const naturalModelRows = buildModelSummaries(input.sessions, false);
  const benchmarkModelRows = buildModelSummaries(input.sessions, true);
  const allowanceAttribution = buildAllowanceAttribution(input.sessions);
  const repeated = buildRepeatedInstructionSummaries(input.sessions);
  const totalTurns = input.sessions.reduce((total, session) => total + session.turns.length, 0);
  const modelTurns = input.sessions.reduce(
    (total, session) => total + session.turns.filter((turn) => Boolean(turn.model)).length,
    0
  );
  const totalMessages = input.sessions.reduce((total, session) => total + session.messages.length, 0);
  const skippedDuplicates = sumBy(input.sessions, (session) => session.duplicateMessagesSkipped);
  const skippedContext = sumBy(input.sessions, (session) => session.injectedContextMessagesSkipped);
  const jsonErrors = sumBy(input.sessions, (session) => session.jsonErrors);
  const naturalTurns = naturalModelRows.reduce((total, row) => total + row.turns.length, 0);
  const naturalSessions = new Set(naturalModelRows.flatMap((row) => [...row.sessions])).size;
  const earliestNatural = naturalModelRows.map((row) => row.first).filter(isPresent).sort()[0];
  const latestNatural = naturalModelRows.map((row) => row.last).filter(isPresent).sort().at(-1);
  const bucketRows = buildTimeBucketRows(input.sessions);
  const agentSessions = input.sessions.filter(isAgentSession);
  const modelTaggedAgentSessions = agentSessions.filter((session) => session.turns.some((turn) => Boolean(turn.model)));
  const agentModelCounts = countAgentModels(modelTaggedAgentSessions);

  const lines = [
    "# Codex History Findings",
    "",
    `Generated: ${input.generatedAt}`,
    `Timezone: ${input.timezone}`,
    "Scope: private local Codex history; do not publish this report without a separate privacy review.",
    "",
    "## Executive Findings",
    "",
    `- The refreshed dataset contains ${formatInt(input.sessions.length)} source sessions, ${formatInt(totalTurns)} turns, and ${formatInt(totalMessages)} deduplicated user/assistant messages. ${formatInt(modelTurns)} turns expose a model identifier.`,
    `- Naturalistic model-tagged evidence covers ${formatInt(naturalTurns)} turns across ${formatInt(naturalSessions)} sessions${earliestNatural ? `, from ${earliestNatural} through ${latestNatural}` : ""}. This is operational telemetry, not a controlled intelligence benchmark.`,
    `- ${formatInt(modelTaggedAgentSessions.length)} model-tagged sessions are child-agent threads. Delegation can improve wall time on separable work while multiplying concurrent model work and allowance consumption; user-facing correction rates therefore exclude child-agent turns.`,
    "- Subscription allowance movement and reported tokens are different measurements. The archive records both where Codex exposed them, but there is no supported conversion from tokens to subscription quota weighting.",
    "- A higher-cost model or effort is not justified by its label alone. Escalate only when comparable tasks show a measured quality or reliability gain that offsets latency and allowance consumption.",
    "- Repeated user instructions should be promoted to the smallest durable surface: repo rules for repository-specific constraints, focused skills for reusable workflows, and QAunxi learned memory only for clean explicit preferences.",
    "",
    "## Archive Snapshot",
    "",
    ...(input.archive ? [
      `- SQLite database: \`${input.archive.databasePath}\``,
      `- Import: ${input.archive.importId}; schema: ${input.archive.schemaVersion}`,
      `- Sessions in current source: ${formatInt(input.archive.sourceSessions)}; sessions retained in archive: ${formatInt(input.archive.archivedSessions)}`,
      `- Exact source files: ${formatInt(input.archive.sourceFiles)} (${formatBytes(input.archive.originalBytes)} original, ${formatBytes(input.archive.compressedBytes)} compressed)`,
      `- This refresh: ${formatInt(input.archive.addedFiles)} added, ${formatInt(input.archive.updatedFiles)} updated, ${formatInt(input.archive.unchangedFiles)} unchanged`
    ] : ["- SQLite archive was not requested for this analysis run."]),
    "",
    "The database stores exact gzip-compressed source JSONL with SHA-256 checksums plus normalized sessions, messages, commands, tools, turns, token totals, and rate-limit snapshots. Codex's live SQLite databases are read-only inputs and are not modified.",
    "",
    "## Naturalistic Model And Effort Telemetry",
    "",
    "Benchmark/harness workspaces are excluded from this table.",
    "",
    ...renderModelTable(naturalModelRows, allowanceAttribution, false),
    "",
    "Interpretation guardrails:",
    "",
    "- `Correction` uses completed user-facing turns only. It means the next user message contained a correction, frustration, scope, or stop signal; it is a proxy, not a correctness label.",
    "- `Primary pp/completed` deduplicates the account-wide high-water movement per reset window, attributes it to the model/effort on the first snapshot that reached the new level, then divides by completed turns. Concurrent models remain an attribution ambiguity. Zero often means the display did not cross its reporting granularity, not free usage.",
    "- Token totals include cached input and repeated tool-loop context. Compare similar task shapes and session ages.",
    "- Medians reduce the effect of a few very long sessions, but model/effort samples are still non-random and task difficulty is not controlled.",
    "",
    "## Controlled Harness And Benchmark Telemetry",
    "",
    "These rows come from paths recognized as agent-harness/reasoning-sweep fixtures and should not be mixed with ordinary interactive work.",
    "",
    ...renderModelTable(benchmarkModelRows, allowanceAttribution, true),
    "",
    "External harness or reasoning-sweep exports are not assumed to be present in Codex rollout history. Keep controlled fixture results separate from naturalistic telemetry and import them explicitly when needed.",
    "",
    "## Delegation And Concurrency",
    "",
    `- Child-agent sessions in the full archive: ${formatInt(agentSessions.length)}`,
    `- Model-tagged child-agent sessions: ${formatInt(modelTaggedAgentSessions.length)}`,
    `- Child-agent model mix: ${agentModelCounts.length > 0 ? agentModelCounts.map((item) => `${item.model} (${item.count})`).join(", ") : "none"}`,
    "- A single root task can create several simultaneous model threads. Compare total task-level allowance and outcome, not only the root thread's latency.",
    "",
    "## Repeated Instruction Signals",
    "",
    "Counts are category matches across deduplicated real user messages; injected context and skill blocks are excluded.",
    "",
    "| Repeated instruction | Messages | Sessions | First | Last | Best durable surface |",
    "| --- | ---: | ---: | --- | --- | --- |",
    ...repeated.map((item) =>
      `| ${item.label} | ${formatInt(item.messages)} | ${formatInt(item.sessions.size)} | ${dateOnly(item.first)} | ${dateOnly(item.last)} | ${item.target} |`
    ),
    "",
    "## Time-Of-Day Signal",
    "",
    "| Local time | Sessions | Average quality | Frustrated sessions | Missing verification after edit |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...bucketRows.map((row) =>
      `| ${row.label} | ${formatInt(row.sessions)} | ${round1(row.averageQuality)}/100 | ${formatInt(row.frustrated)} | ${formatInt(row.missingVerification)} |`
    ),
    "",
    "The quality score is a deterministic QA heuristic based on correction language, failed commands, unresolved verification, apologies, and missing post-edit verification. It is best used for trend detection, not model ranking.",
    "",
    "## Data Quality Audit",
    "",
    `- Mirrored messages deduplicated: ${formatInt(skippedDuplicates)}`,
    `- Injected context/skill messages excluded from user-prompt analysis: ${formatInt(skippedContext)}`,
    `- Malformed JSONL lines skipped: ${formatInt(jsonErrors)}`,
    `- Sessions without any model-tagged turn: ${formatInt(input.sessions.filter((session) => !session.turns.some((turn) => turn.model)).length)}`,
    "- Modern code-mode `exec` envelopes are stored as tool calls. Statically visible nested `cmd` values are extracted without evaluating the JavaScript; dynamically constructed commands remain available only in the exact raw source.",
    "- A statically extracted verification command with no captured nested exit code counts as verification attempted, not as a proven pass. Explicit non-zero results still count as failures.",
    "",
    "## Recommended Product And Skill Changes",
    "",
    "1. Make the SQLite archive the default output of `qaunxi codex history analyze`, with an explicit opt-out and a tested restore command.",
    "2. Keep raw/normalized history private under `.qaunxi/codex/history/`; tracked docs should contain only generalized findings.",
    "3. Reject injected AGENTS, skill, environment, permission, and plugin blocks before learned-memory extraction, and deduplicate mirrored Codex events.",
    "4. Teach the QAunxi skill one standard history-maintenance command that archives, analyzes, writes findings, and verifies the database so this request does not need to be reconstructed each time.",
    "5. Add the repeated no-unrequested-CI rule to the safe publish workflow and retain preserve-behavior regression checks in refactor skills.",
    "6. Treat higher-cost models and reasoning levels as escalation modes. Change a routine default only after representative evidence shows a measurable benefit.",
    "",
    "## Model Decision",
    "",
    renderModelDecision(naturalModelRows),
    "",
    "Model catalogs, prices, and effort semantics change over time. Treat current documentation as an external input and use comparable local tasks to decide whether an escalation pays off for the workload.",
    "",
    "## Recheck Triggers",
    "",
    "- At least 20 comparable naturalistic turns exist for each candidate model or effort level.",
    "- A controlled suite includes representative multi-file refactors, UI work, debugging, review, and privacy-sensitive publish tasks.",
    "- Codex changes model labels, reasoning levels, rate-limit reporting, or token accounting.",
    "- A higher tier shows a repeatable reduction in corrections, regressions, or failed verification large enough to offset its allowance use.",
    ""
  ];
  return `${lines.join("\n")}\n`;
}

function buildModelSummaries(sessions: HistoryArchiveSession[], benchmark: boolean): ModelSummary[] {
  const groups = new Map<string, ModelSummary>();
  for (const session of sessions) {
    const sessionIsBenchmark = isBenchmarkSession(session);
    if (sessionIsBenchmark !== benchmark) continue;
    for (const turn of session.turns) {
      if (!turn.model) continue;
      const effort = turn.reasoningEffort ?? "unknown";
      const key = `${turn.model}\0${effort}`;
      const group = groups.get(key) ?? {
        model: turn.model,
        effort,
        benchmark,
        sessions: new Set<string>(),
        turns: [],
        userTurns: [],
        agentTurns: []
      };
      group.sessions.add(session.id);
      group.turns.push(turn);
      if (isAgentSession(session)) group.agentTurns.push(turn);
      else group.userTurns.push(turn);
      group.first = minText(group.first, turn.startedAt ?? session.startedAt);
      group.last = maxText(group.last, turn.completedAt ?? turn.startedAt ?? session.endedAt ?? session.startedAt);
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort((left, right) =>
    (right.last ?? "").localeCompare(left.last ?? "") || right.turns.length - left.turns.length || left.model.localeCompare(right.model)
  );
}

function buildRepeatedInstructionSummaries(sessions: HistoryArchiveSession[]): RepeatedInstructionSummary[] {
  const summaries = repeatedInstructionPatterns.map((item) => ({
    id: item.id,
    label: item.label,
    target: item.target,
    messages: 0,
    sessions: new Set<string>(),
    first: undefined as string | undefined,
    last: undefined as string | undefined
  }));
  for (const session of sessions) {
    for (const message of session.messages) {
      if (message.role !== "user") continue;
      for (let index = 0; index < repeatedInstructionPatterns.length; index += 1) {
        const definition = repeatedInstructionPatterns[index];
        if (!definition.patterns.some((pattern) => pattern.test(message.text))) continue;
        const summary = summaries[index];
        summary.messages += 1;
        summary.sessions.add(session.id);
        const timestamp = message.timestamp ?? session.startedAt;
        summary.first = minText(summary.first, timestamp);
        summary.last = maxText(summary.last, timestamp);
      }
    }
  }
  return summaries
    .filter((item) => item.messages > 0)
    .sort((left, right) => right.sessions.size - left.sessions.size || right.messages - left.messages || left.label.localeCompare(right.label));
}

function renderModelTable(
  rows: ModelSummary[],
  allowanceAttribution: AllowanceAttribution,
  benchmark: boolean
): string[] {
  if (rows.length === 0) return ["No model-tagged turns were found for this slice."];
  return [
    "| Model | Effort | Sessions | Completed | User completed | Agent turns | Median time | Median tokens | Correction | Positive | Primary pp/completed | Range |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...rows.map((row) => {
      const completed = row.turns.filter((turn) => turn.status === "completed");
      const completedUserTurns = row.userTurns.filter((turn) => turn.status === "completed");
      const durations = completed.map((turn) => turn.durationMs).filter(isNumber).map((value) => value / 1000);
      const tokens = completed.map((turn) => turn.totalTokens).filter(isNumber);
      const correctionCount = completedUserTurns.filter((turn) => turn.followupCorrectionScore >= 2).length;
      const positiveCount = completedUserTurns.filter((turn) => turn.followupPositive).length;
      const observedPrimary = allowanceAttribution.get(allowanceKey(benchmark, row.model, row.effort)) ?? 0;
      const primaryPerCompleted = completed.length > 0 ? observedPrimary / completed.length : undefined;
      return `| ${row.model} | ${row.effort} | ${formatInt(row.sessions.size)} | ${formatInt(completed.length)} | ${formatInt(completedUserTurns.length)} | ${formatInt(row.agentTurns.length)} | ${formatSeconds(median(durations))} | ${formatMaybeInt(median(tokens))} | ${formatPercent(correctionCount, completedUserTurns.length)} | ${formatPercent(positiveCount, completedUserTurns.length)} | ${primaryPerCompleted === undefined ? "n/a" : `${round1(primaryPerCompleted)} pp`} | ${dateOnly(row.first)}–${dateOnly(row.last)} |`;
    })
  ];
}

function renderModelDecision(rows: ModelSummary[]): string {
  if (rows.length === 0) {
    return "There is not yet enough naturalistic model data for a local decision. Keep the choice reversible and collect representative turns before changing a durable default.";
  }
  const byModel = new Map<string, HistoryArchiveTurn[]>();
  for (const row of rows) {
    const turns = byModel.get(row.model) ?? [];
    turns.push(...row.userTurns.filter((turn) => turn.status === "completed"));
    byModel.set(row.model, turns);
  }
  const summaries = [...byModel.entries()]
    .map(([model, turns]) => ({ model, turns, corrections: correctionRate(turns) }))
    .sort((left, right) => right.turns.length - left.turns.length || left.model.localeCompare(right.model));
  const observed = summaries.slice(0, 4).map(({ model, turns, corrections }) =>
    `${model}: ${turns.length} completed user-facing turn${turns.length === 1 ? "" : "s"}, ${round1(corrections * 100)}% followed by a correction or scope signal`
  ).join("; ");
  const comparable = summaries.filter((item) => item.turns.length >= 20);
  const caveat = comparable.length >= 2
    ? "The samples are large enough for a preliminary comparison, but task mix and difficulty still need to be controlled."
    : "Fewer than two candidates have 20 comparable completed turns, so the data does not support a durable default change.";
  return `Observed telemetry: ${observed || "no completed user-facing turns"}. ${caveat} Keep the current baseline reversible and escalate only for a named task with explicit success criteria.`;
}

function buildAllowanceAttribution(sessions: HistoryArchiveSession[]): AllowanceAttribution {
  const observations = sessions.flatMap((session) =>
    session.rateLimitSnapshots.map((snapshot) => ({ session, snapshot }))
  ).filter(({ snapshot }) =>
    snapshot.timestamp && isNumber(snapshot.primaryUsedPercent) && isNumber(snapshot.primaryResetsAt)
  ).sort((left, right) =>
    left.snapshot.timestamp!.localeCompare(right.snapshot.timestamp!) || left.snapshot.order - right.snapshot.order
  );
  const highWaterByWindow = new Map<string, number>();
  const attribution: AllowanceAttribution = new Map();

  for (const { session, snapshot } of observations) {
    const windowKey = `${snapshot.primaryWindowMinutes ?? "unknown"}\0${snapshot.primaryResetsAt}`;
    const used = snapshot.primaryUsedPercent!;
    const previousHigh = highWaterByWindow.get(windowKey);
    if (previousHigh === undefined) {
      highWaterByWindow.set(windowKey, used);
      continue;
    }
    if (used <= previousHigh) continue;
    highWaterByWindow.set(windowKey, used);
    if (!snapshot.model) continue;
    const key = allowanceKey(isBenchmarkSession(session), snapshot.model, snapshot.reasoningEffort ?? "unknown");
    attribution.set(key, (attribution.get(key) ?? 0) + used - previousHigh);
  }
  return attribution;
}

function allowanceKey(benchmark: boolean, model: string, effort: string): string {
  return `${benchmark ? "benchmark" : "natural"}\0${model}\0${effort}`;
}

function isAgentSession(session: HistoryArchiveSession): boolean {
  return Boolean(session.parentThreadId) || session.threadSource === "subagent";
}

function countAgentModels(sessions: HistoryArchiveSession[]): Array<{ model: string; count: number }> {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    const models = new Set(session.turns.map((turn) => turn.model).filter(isPresent));
    for (const model of models) counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([model, count]) => ({ model, count }))
    .sort((left, right) => right.count - left.count || left.model.localeCompare(right.model));
}

function buildTimeBucketRows(sessions: HistoryArchiveSession[]): Array<{
  label: string;
  sessions: number;
  averageQuality: number;
  frustrated: number;
  missingVerification: number;
}> {
  const definitions = [
    { label: "Night (00:00–05:59)", min: 0, max: 5 },
    { label: "Morning (06:00–11:59)", min: 6, max: 11 },
    { label: "Afternoon (12:00–17:59)", min: 12, max: 17 },
    { label: "Evening (18:00–23:59)", min: 18, max: 23 }
  ];
  return definitions.map((definition) => {
    const items = sessions.filter((session) => session.localHour >= definition.min && session.localHour <= definition.max);
    return {
      label: definition.label,
      sessions: items.length,
      averageQuality: average(items.map((session) => session.qualityScore)),
      frustrated: items.filter((session) => session.frustrationScore >= 3).length,
      missingVerification: items.filter((session) => session.hadEdits && !session.hadVerificationAfterEdit).length
    };
  });
}

function isBenchmarkSession(session: HistoryArchiveSession): boolean {
  const value = `${session.cwd ?? ""} ${session.cwdName ?? ""}`.toLowerCase();
  return /(?:agent[_-]harness|reasoning[_-]sweep|model[_-](?:tier|effort)[_-](?:comparison|benchmark)|\/artifacts\/.*\/workspaces\/codex\/|(?:eval|benchmark)[_-](?:fixture|workspace|clean))/.test(value);
}

function correctionRate(turns: HistoryArchiveTurn[]): number {
  if (turns.length === 0) return 0;
  return turns.filter((turn) => turn.followupCorrectionScore >= 2).length / turns.length;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function sumBy<T>(items: T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

function minText(current: string | undefined, value: string | undefined): string | undefined {
  if (!value) return current;
  return !current || value < current ? value : current;
}

function maxText(current: string | undefined, value: string | undefined): string | undefined {
  if (!value) return current;
  return !current || value > current ? value : current;
}

function formatPercent(numerator: number, denominator: number): string {
  return denominator === 0 ? "n/a" : `${round1(numerator / denominator * 100)}%`;
}

function formatSeconds(value: number | undefined): string {
  return value === undefined ? "n/a" : `${round1(value)}s`;
}

function formatMaybeInt(value: number | undefined): string {
  return value === undefined ? "n/a" : formatInt(Math.round(value));
}

function formatInt(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let amount = value;
  let index = -1;
  do {
    amount /= 1024;
    index += 1;
  } while (amount >= 1024 && index < units.length - 1);
  return `${amount.toFixed(amount >= 10 ? 1 : 2)} ${units[index]}`;
}

function dateOnly(value: string | undefined): string {
  return value?.slice(0, 10) ?? "n/a";
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function isNumber(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPresent<T>(value: T | undefined): value is T {
  return value !== undefined;
}
