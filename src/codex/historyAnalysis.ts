import { defaultCodexHistoryDir } from "./defaults.ts";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
export { defaultCodexHistoryDir } from "./defaults.ts";
import {
  ensurePrivateDir,
  sanitizeFilePart,
  securePrivateTree,
  writePrivateFile,
  writePrivateJson
} from "../utils/files.ts";
import {
  archiveCodexHistoryToSqlite,
  type HistoryArchiveRateLimitSnapshot,
  type HistoryArchiveSession,
  type HistoryArchiveStats,
  type HistoryArchiveTurn
} from "./historyArchive.ts";
import { renderCodexHistoryFindings } from "./historyInsights.ts";
import { hasPrivateSocialText } from "./socialPrivacy.ts";
import { writeSocialDashboard } from "./socialDashboard.ts";
import { generateMissingSocialVisuals } from "./socialVisuals.ts";

export type TimeBucketName = "night" | "morning" | "afternoon" | "evening";
export type QualityLabel = "strong" | "okay" | "mixed" | "frustrating" | "no-data";
export type SocialPlatform = "generic" | "x" | "linkedin" | "mastodon";

export interface AnalyzeCodexHistoryOptions {
  codexHome?: string;
  outDir?: string;
  qaunxiRoot?: string;
  timezone?: string;
  days?: number;
  archiveRaw?: boolean;
  sqlite?: boolean;
  databasePath?: string;
  findings?: boolean;
  social?: boolean;
  privateTerms?: string[];
  generateMissingVisuals?: boolean;
  generateRepoShowcases?: boolean;
  now?: Date;
}

export interface CodexHistoryResult {
  generatedAt: string;
  codexHome: string;
  timezone: string;
  outputDir: string;
  dateRange: {
    first?: string;
    last?: string;
  };
  totals: {
    sessions: number;
    userPrompts: number;
    assistantMessages: number;
    execCommands: number;
    verificationCommands: number;
    failedCommands: number;
    turns: number;
    modelTaggedTurns: number;
    editSessions: number;
    frustratedSessions: number;
    unresolvedFailedVerificationSessions: number;
  };
  files: {
    manifest: string;
    dailyAnalysisJson: string;
    dailyAnalysisMarkdown: string;
    findingsMarkdown?: string;
    sqliteDatabase?: string;
    socialCatalogue?: string;
    socialCatalogueJson?: string;
    socialDashboard?: string;
    socialGeneratedVisualsDir?: string;
    rawArchiveDir?: string;
    socialAssetsDir?: string;
  };
  archive?: HistoryArchiveStats;
  days: DailyCodexSummary[];
}

export interface DailyCodexSummary {
  date: string;
  sessionCount: number;
  userPromptCount: number;
  assistantMessageCount: number;
  execCommandCount: number;
  verificationCommandCount: number;
  failedCommandCount: number;
  editSessionCount: number;
  sessionsMissingVerificationAfterEdit: number;
  frustrated: boolean;
  frustrationSessionCount: number;
  averageFrustrationScore: number;
  maxFrustrationScore: number;
  averageMistakeScore: number;
  unresolvedFailedVerificationCount: number;
  averageQualityScore: number;
  qualityLabel: QualityLabel;
  topRepositories: CountItem[];
  topTopics: CountItem[];
  timeBuckets: TimeBucketSummary[];
  visualAssets: VisualAsset[];
  socialPosts: SocialPostDraft[];
}

export interface TimeBucketSummary {
  name: TimeBucketName;
  hours: string;
  sessionCount: number;
  averageFrustrationScore: number;
  averageMistakeScore: number;
  averageQualityScore: number;
  qualityLabel: QualityLabel;
  frustrated: boolean;
}

export interface VisualAsset {
  sourcePath: string;
  cataloguePath?: string;
  reportPath?: string;
  projectName?: string;
  targetId?: string;
  viewport?: string;
  capturedAt?: string;
}

export interface SocialPostDraft {
  id: string;
  date: string;
  title: string;
  text: string;
  platforms: Record<SocialPlatform, string>;
  visualCandidates: string[];
  characterCounts: Record<SocialPlatform, number>;
}

interface SessionAnalysis {
  id: string;
  sourcePath: string;
  startedAt: string;
  localDate: string;
  localHour: number;
  timeBucket: TimeBucketName;
  cwd?: string;
  cwdName?: string;
  cliVersion?: string;
  modelProvider?: string;
  threadSource?: string;
  parentThreadId?: string;
  agentPath?: string;
  endedAt?: string;
  userPromptCount: number;
  assistantMessageCount: number;
  execCommandCount: number;
  verificationCommandCount: number;
  failedCommandCount: number;
  failedVerificationCount: number;
  unresolvedFailedVerificationCount: number;
  editSignalCount: number;
  hadEdits: boolean;
  hadVerificationAfterEdit: boolean;
  assistantApologyCount: number;
  frustrationScore: number;
  frustrationSignals: string[];
  mistakeScore: number;
  mistakeSignals: string[];
  qualityScore: number;
  qualityLabel: QualityLabel;
  topicSignals: string[];
}

interface ParsedSession {
  id?: string;
  startedAt?: string;
  cwd?: string;
  cliVersion?: string;
  modelProvider?: string;
  threadSource?: string;
  parentThreadId?: string;
  agentPath?: string;
  userMessages: TextEvent[];
  assistantMessages: TextEvent[];
  commands: CommandEvent[];
  toolCalls: ToolCallEvent[];
  editSignals: EditSignal[];
  turns: ParsedTurn[];
  rateLimitSnapshots: HistoryArchiveRateLimitSnapshot[];
  jsonErrors: number;
  duplicateMessagesSkipped: number;
  injectedContextMessagesSkipped: number;
}

interface TextEvent {
  order: number;
  timestamp?: string;
  text: string;
  source: string;
}

interface CommandEvent {
  order: number;
  timestamp?: string;
  command: string;
  exitCode?: number;
  verificationKind?: string;
  turnId?: string;
}

interface ToolCallEvent {
  order: number;
  timestamp?: string;
  callId?: string;
  turnId?: string;
  name: string;
  input?: string;
  ok?: boolean;
}

interface EditSignal {
  order: number;
  source: string;
}

interface ParsedTurn extends HistoryArchiveTurn {
  baselineSnapshot?: HistoryArchiveRateLimitSnapshot;
  completedOrder?: number;
}

interface ParseCursor {
  currentTurnId?: string;
  currentModel?: string;
  currentReasoningEffort?: string;
}

interface CountItem {
  value: string;
  count: number;
}

const bucketHours: Record<TimeBucketName, string> = {
  night: "00:00-05:59",
  morning: "06:00-11:59",
  afternoon: "12:00-17:59",
  evening: "18:00-23:59"
};

const frustrationPatterns: Array<{ label: string; weight: number; match: RegExp }> = [
  { label: "explicit frustration", weight: 4, match: /\b(frustrated|annoyed|annoying|irritating|rage|angry)\b/i },
  { label: "terrible/bad quality", weight: 3, match: /\b(terrible|awful|horrible|really bad|rly bad|rly terrible)\b/i },
  { label: "dumb mistake", weight: 3, match: /\b(dumb|stupid|nonsense|idiotic|braindead)\b/i },
  { label: "wrong result", weight: 2, match: /\b(wrong|not what i asked|didn'?t ask|you changed|you broke|broken again)\b/i },
  { label: "repeat failure", weight: 2, match: /\b(again|keeps?|still|same issue|already told|i told you)\b/i },
  { label: "strong complaint", weight: 4, match: /\b(wtf|what the fuck|for fuck|come on|seriously)\b/i }
];

const topicPatterns: Array<{ value: string; match: RegExp }> = [
  { value: "web-ui", match: /\b(web|website|frontend|ui|ux|page|screen|browser|playwright|responsive|mobile menu)\b/i },
  { value: "mobile", match: /\b(mobile|iphone|android|touch|tap|mobile terminal)\b/i },
  { value: "qaunxi", match: /\b(qaunxi|qa|quality|review|verification|verify|evidence)\b/i },
  { value: "codex", match: /\b(codex|agent|chat logs?|conversation|session|transcript|reset counter|rate limit)\b/i },
  { value: "docs", match: /\b(doc|docs|readme|architecture|handoff|vision|note)\b/i },
  { value: "github", match: /\b(github|git|commit|push|pr|pull request|branch)\b/i },
  { value: "social-posts", match: /\b(social|twitter|x post|post template|showcase|gif|video|catalogue)\b/i },
  { value: "security", match: /\b(secret|token|credential|private|bearer|security|leak)\b/i },
  { value: "resets", match: /\b(reset|credits?|rate limit|expires?|expiry)\b/i },
  { value: "language-learning", match: /\b(language learning|language practice|vocabulary practice)\b/i }
];

const socialRecentDays = 14;
type PrivateTextCheck = (value: string) => boolean;

export async function analyzeCodexHistory(options: AnalyzeCodexHistoryOptions = {}): Promise<CodexHistoryResult> {
  const generatedAt = (options.now ?? new Date()).toISOString();
  const timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const codexHome = path.resolve(options.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
  const outputDir = path.resolve(options.outDir ?? defaultCodexHistoryDir());
  const qaunxiRoot = path.resolve(options.qaunxiRoot ?? process.cwd());
  const socialEnabled = options.social !== false;
  const isPrivateText: PrivateTextCheck = (value) => hasPrivateSocialText(value, options.privateTerms);
  const defaultHistoryDir = path.resolve(defaultCodexHistoryDir());
  if (outputDir === defaultHistoryDir || outputDir.startsWith(`${defaultHistoryDir}${path.sep}`)) {
    await securePrivateTree(path.dirname(defaultHistoryDir));
  }
  await securePrivateTree(outputDir);
  const sessionsDir = path.join(codexHome, "sessions");
  const allSessionFiles = await walkFiles(sessionsDir, isCodexSessionFile);
  const cutoff = options.days ? (options.now ?? new Date()).getTime() - options.days * 86_400_000 : undefined;
  const sessionFiles = cutoff
    ? allSessionFiles.filter(asyncStatMtimeAfter(cutoff))
    : allSessionFiles;

  const sessions: SessionAnalysis[] = [];
  const archiveSessions: HistoryArchiveSession[] = [];
  for (const filePath of sessionFiles) {
    const parsed = await parseSessionFile(filePath);
    const analyzed = analyzeSession(filePath, parsed, timezone);
    if (analyzed) {
      sessions.push(analyzed);
      archiveSessions.push(toArchiveSession(analyzed, parsed));
    }
  }
  sessions.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  archiveSessions.sort((left, right) => left.startedAt.localeCompare(right.startedAt));

  const visualAssetsByDate = socialEnabled
    ? await collectVisualAssetsByDate(qaunxiRoot, timezone)
    : new Map<string, VisualAsset[]>();
  const days = buildDailySummaries(sessions, visualAssetsByDate);
  const socialAssetsDir = socialEnabled ? path.join(outputDir, "social-assets") : undefined;
  if (socialEnabled && socialAssetsDir) {
    await copySocialAssets(days, socialAssetsDir, isPrivateText);
    for (const day of days) day.socialPosts = buildSocialPosts(day);
    if (options.generateRepoShowcases !== false) {
      await addRepoShowcasePosts(days, sessions, socialRecentDays, isPrivateText);
    }
    filterPrivateSocialPosts(days, isPrivateText);
  }
  const generatedVisuals = socialEnabled && options.generateMissingVisuals !== false
    ? await generateMissingSocialVisuals(days, {
      outputDir,
      recentDays: socialRecentDays,
      privateTerms: options.privateTerms
    })
    : undefined;

  let rawArchiveDir: string | undefined;
  if (options.archiveRaw) {
    rawArchiveDir = await archiveRawCodexData(codexHome, outputDir);
  }

  const manifestPath = path.join(outputDir, "manifest.json");
  const dailyJsonPath = path.join(outputDir, "daily-analysis.json");
  const dailyMarkdownPath = path.join(outputDir, "daily-analysis.md");
  const findingsMarkdownPath = options.findings === false ? undefined : path.join(outputDir, "history-findings.md");
  const sqliteDatabasePath = options.sqlite === false
    ? undefined
    : path.resolve(options.databasePath ?? path.join(outputDir, "history.sqlite3"));
  const socialCataloguePath = socialEnabled ? path.join(outputDir, "social-catalogue.md") : undefined;
  const socialCatalogueJsonPath = socialEnabled ? path.join(outputDir, "social-catalogue.json") : undefined;
  const socialDashboardPath = socialEnabled ? path.join(outputDir, "social-dashboard", "index.html") : undefined;

  const archive = sqliteDatabasePath
    ? await archiveCodexHistoryToSqlite({
      databasePath: sqliteDatabasePath,
      codexHome,
      generatedAt,
      timezone,
      sessions: archiveSessions
    })
    : undefined;

  const result: CodexHistoryResult = {
    generatedAt,
    codexHome,
    timezone,
    outputDir,
    dateRange: {
      first: sessions[0]?.startedAt,
      last: sessions.at(-1)?.startedAt
    },
    totals: {
      sessions: sessions.length,
      userPrompts: sum(sessions, "userPromptCount"),
      assistantMessages: sum(sessions, "assistantMessageCount"),
      execCommands: sum(sessions, "execCommandCount"),
      verificationCommands: sum(sessions, "verificationCommandCount"),
      failedCommands: sum(sessions, "failedCommandCount"),
      turns: archiveSessions.reduce((total, session) => total + session.turns.length, 0),
      modelTaggedTurns: archiveSessions.reduce(
        (total, session) => total + session.turns.filter((turn) => Boolean(turn.model)).length,
        0
      ),
      editSessions: sessions.filter((session) => session.hadEdits).length,
      frustratedSessions: sessions.filter((session) => session.frustrationScore >= 3).length,
      unresolvedFailedVerificationSessions: sessions.filter((session) => session.unresolvedFailedVerificationCount > 0).length
    },
    files: {
      manifest: manifestPath,
      dailyAnalysisJson: dailyJsonPath,
      dailyAnalysisMarkdown: dailyMarkdownPath,
      findingsMarkdown: findingsMarkdownPath,
      sqliteDatabase: sqliteDatabasePath,
      socialCatalogue: socialCataloguePath,
      socialCatalogueJson: socialCatalogueJsonPath,
      socialDashboard: socialDashboardPath,
      socialGeneratedVisualsDir: generatedVisuals?.visualDir,
      rawArchiveDir,
      socialAssetsDir
    },
    archive,
    days
  };

  await writePrivateJson(manifestPath, {
    generatedAt,
    codexHome,
    timezone,
    sourceSessionsDir: sessionsDir,
    dateRange: result.dateRange,
    totals: result.totals,
    sessions: sessions.map((session) => ({
      id: session.id,
      sourcePath: session.sourcePath,
      startedAt: session.startedAt,
      localDate: session.localDate,
      localHour: session.localHour,
      cwd: session.cwd,
      cwdName: session.cwdName,
      cliVersion: session.cliVersion,
      modelProvider: session.modelProvider,
      threadSource: session.threadSource,
      parentThreadId: session.parentThreadId,
      agentPath: session.agentPath,
      endedAt: session.endedAt,
      userPromptCount: session.userPromptCount,
      assistantMessageCount: session.assistantMessageCount,
      execCommandCount: session.execCommandCount,
      verificationCommandCount: session.verificationCommandCount,
      failedCommandCount: session.failedCommandCount,
      failedVerificationCount: session.failedVerificationCount,
      unresolvedFailedVerificationCount: session.unresolvedFailedVerificationCount,
      hadEdits: session.hadEdits,
      hadVerificationAfterEdit: session.hadVerificationAfterEdit,
      frustrationScore: session.frustrationScore,
      frustrationSignals: session.frustrationSignals,
      mistakeScore: session.mistakeScore,
      mistakeSignals: session.mistakeSignals,
      qualityScore: session.qualityScore,
      qualityLabel: session.qualityLabel,
      topicSignals: session.topicSignals
    }))
  });
  await writePrivateJson(dailyJsonPath, result);
  await writePrivateFile(dailyMarkdownPath, renderDailyAnalysisMarkdown(result));
  if (findingsMarkdownPath) {
    await writePrivateFile(findingsMarkdownPath, renderCodexHistoryFindings({
      generatedAt,
      timezone,
      sessions: archiveSessions,
      archive
    }));
  }
  if (socialCataloguePath) {
    await writePrivateFile(socialCataloguePath, renderSocialCatalogueMarkdown(result));
  }
  if (socialCatalogueJsonPath) {
    await writePrivateJson(socialCatalogueJsonPath, renderSocialCatalogueJson(result));
  }
  if (socialDashboardPath) {
    await writeSocialDashboard(result, {
      dashboardDir: path.dirname(socialDashboardPath),
      privateTerms: options.privateTerms
    });
  }

  await securePrivateTree(outputDir);

  return result;
}


async function parseSessionFile(filePath: string): Promise<ParsedSession> {
  const parsed: ParsedSession = {
    userMessages: [],
    assistantMessages: [],
    commands: [],
    toolCalls: [],
    editSignals: [],
    turns: [],
    rateLimitSnapshots: [],
    jsonErrors: 0,
    duplicateMessagesSkipped: 0,
    injectedContextMessagesSkipped: 0
  };
  const pendingCommands = new Map<string, CommandEvent>();
  const pendingTools = new Map<string, ToolCallEvent>();
  const turns = new Map<string, ParsedTurn>();
  const cursor: ParseCursor = {};
  let order = 0;
  const text = await fs.readFile(filePath, "utf8");

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    order += 1;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      parsed.jsonErrors += 1;
      continue;
    }
    const record = isRecord(entry) ? entry : {};
    const timestamp = stringValue(record.timestamp);
    if (!parsed.startedAt && timestamp) parsed.startedAt = timestamp;

    if (record.type === "session_meta" && isRecord(record.payload)) {
      if (!parsed.id) {
        parsed.id = stringValue(record.payload.id) ?? stringValue(record.payload.session_id);
        parsed.startedAt = stringValue(record.payload.timestamp) ?? parsed.startedAt;
        parsed.cwd = stringValue(record.payload.cwd);
        parsed.cliVersion = stringValue(record.payload.cli_version) ?? stringValue(record.payload.cliVersion);
        parsed.modelProvider = stringValue(record.payload.model_provider) ?? stringValue(record.payload.modelProvider);
        parsed.threadSource = stringValue(record.payload.thread_source) ?? stringValue(record.payload.threadSource);
        const source = recordValue(record.payload.source);
        const subagent = recordValue(source.subagent);
        const spawn = recordValue(subagent.thread_spawn);
        parsed.parentThreadId = stringValue(spawn.parent_thread_id);
        parsed.agentPath = stringValue(spawn.agent_path);
      }
      continue;
    }

    if (record.type === "turn_context" && isRecord(record.payload)) {
      parseTurnContext(record.payload, timestamp, order, parsed, turns, cursor);
      continue;
    }

    if (record.type === "event_msg" && isRecord(record.payload)) {
      parseEventMessage(record.payload, timestamp, parsed, order, turns, cursor);
      continue;
    }

    if (record.type !== "response_item" || !isRecord(record.payload)) continue;
    const payload = record.payload;
    const type = stringValue(payload.type);

    if (type === "message") {
      const role = stringValue(payload.role);
      const textValue = extractMessageText(payload);
      if (!textValue) continue;
      if (role === "user") {
        const actual = actualUserMessage(textValue);
        if (!actual) {
          parsed.injectedContextMessagesSkipped += 1;
        } else {
          pushTextEvent(parsed, "user", { order, timestamp, text: actual, source: "response_item" });
        }
      }
      if (role === "assistant") {
        pushTextEvent(parsed, "assistant", { order, timestamp, text: textValue, source: "response_item" });
      }
      continue;
    }

    if (type === "function_call" || type === "custom_tool_call") {
      const callId = stringValue(payload.call_id) ?? stringValue(payload.id) ?? `call-${order}`;
      const name = stringValue(payload.name) ?? "tool";
      const input = stringValue(payload.arguments) ?? stringValue(payload.input);
      const turnId = turnIdFromPayload(payload) ?? cursor.currentTurnId;
      const toolCall: ToolCallEvent = {
        order,
        timestamp,
        callId,
        turnId,
        name,
        input,
        ok: stringValue(payload.status) === "completed" ? true : undefined
      };
      parsed.toolCalls.push(toolCall);
      pendingTools.set(callId, toolCall);
      if (name === "exec_command") {
        const command = parseExecCommand(input, order, timestamp, turnId);
        if (command) {
          parsed.commands.push(command);
          pendingCommands.set(callId, command);
          if (looksLikeCommandEdit(command.command)) parsed.editSignals.push({ order, source: "command-edit" });
        }
      } else if (name === "exec" && input) {
        for (const command of extractNestedExecCommands(input, order, timestamp, turnId)) {
          parsed.commands.push(command);
          if (looksLikeCommandEdit(command.command)) parsed.editSignals.push({ order, source: "nested-command-edit" });
        }
      } else if (name === "apply_patch" || /(?:create|update|delete|write).*file|edit/i.test(name)) {
        parsed.editSignals.push({ order, source: name });
      }
      continue;
    }

    if (type === "function_call_output" || type === "custom_tool_call_output") {
      const callId = stringValue(payload.call_id);
      const output = stringifyOutput(payload.output);
      const toolCall = callId ? pendingTools.get(callId) : undefined;
      if (toolCall) {
        toolCall.ok = !/(?:process exited with code [1-9]|script failed|error:)/i.test(output);
        pendingTools.delete(callId!);
      }
      const command = callId ? pendingCommands.get(callId) : undefined;
      if (callId && command) {
        command.exitCode = extractExitCode(output);
        pendingCommands.delete(callId);
      }
    }
  }

  parsed.id = parsed.id ?? sessionIdFromPath(filePath);
  parsed.turns = finalizeTurns([...turns.values()], parsed);
  return parsed;
}

function parseEventMessage(
  payload: Record<string, unknown>,
  timestamp: string | undefined,
  parsed: ParsedSession,
  order: number,
  turns: Map<string, ParsedTurn>,
  cursor: ParseCursor
): void {
  const type = stringValue(payload.type);
  if (type === "user_message") {
    const text = stringValue(payload.message);
    if (text) pushTextEvent(parsed, "user", { order, timestamp, text, source: "event_msg" });
    return;
  }
  if (type === "agent_message") {
    const text = stringValue(payload.message);
    if (text) pushTextEvent(parsed, "assistant", { order, timestamp, text, source: "event_msg" });
    return;
  }
  if (type === "task_started") {
    const turnId = stringValue(payload.turn_id) ?? `turn-${order}`;
    const turn = getOrCreateTurn(turns, turnId, order);
    turn.startedAt = timestamp ?? unixTimestamp(payload.started_at) ?? turn.startedAt;
    if (turn.status !== "completed") turn.status = "started";
    turn.baselineSnapshot = parsed.rateLimitSnapshots.at(-1);
    cursor.currentTurnId = turnId;
    cursor.currentModel = undefined;
    cursor.currentReasoningEffort = undefined;
    return;
  }
  if (type === "task_complete") {
    const turnId = stringValue(payload.turn_id) ?? cursor.currentTurnId ?? `turn-${order}`;
    const turn = getOrCreateTurn(turns, turnId, order);
    turn.completedAt = timestamp ?? unixTimestamp(payload.completed_at) ?? turn.completedAt;
    turn.durationMs = numberValue(payload.duration_ms) ?? turn.durationMs;
    turn.timeToFirstTokenMs = numberValue(payload.time_to_first_token_ms) ?? turn.timeToFirstTokenMs;
    turn.status = "completed";
    turn.completedOrder = order;
    if (cursor.currentTurnId === turnId) cursor.currentTurnId = undefined;
    return;
  }
  if (type === "turn_aborted") {
    const turnId = stringValue(payload.turn_id) ?? cursor.currentTurnId;
    if (!turnId) return;
    const turn = getOrCreateTurn(turns, turnId, order);
    turn.completedAt = timestamp ?? turn.completedAt;
    turn.status = "aborted";
    turn.completedOrder = order;
    if (cursor.currentTurnId === turnId) cursor.currentTurnId = undefined;
    return;
  }
  if (type === "token_count") {
    const snapshot = parseRateLimitSnapshot(payload, timestamp, order, cursor);
    parsed.rateLimitSnapshots.push(snapshot);
    return;
  }
  if (type === "patch_apply_end") {
    if (payload.success !== false) parsed.editSignals.push({ order, source: "patch_apply_end" });
    return;
  }
  if (type === "exec_command_end") {
    const command = stringValue(payload.command) ?? stringValue(payload.cmd);
    if (!command) return;
    parsed.commands.push({
      order,
      timestamp,
      command,
      exitCode: numberValue(payload.exit_code),
      verificationKind: verificationKind(command),
      turnId: stringValue(payload.turn_id) ?? cursor.currentTurnId
    });
    if (looksLikeCommandEdit(command)) parsed.editSignals.push({ order, source: "command-edit" });
  }
}

function parseTurnContext(
  payload: Record<string, unknown>,
  timestamp: string | undefined,
  order: number,
  _parsed: ParsedSession,
  turns: Map<string, ParsedTurn>,
  cursor: ParseCursor
): void {
  const turnId = stringValue(payload.turn_id) ?? cursor.currentTurnId ?? `turn-${order}`;
  const turn = getOrCreateTurn(turns, turnId, order);
  turn.startedAt = turn.startedAt ?? timestamp;
  turn.model = stringValue(payload.model) ?? turn.model;
  turn.reasoningEffort = stringValue(payload.effort) ?? stringValue(payload.reasoning_effort) ?? turn.reasoningEffort;
  cursor.currentTurnId = turnId;
  cursor.currentModel = turn.model;
  cursor.currentReasoningEffort = turn.reasoningEffort;
}

function analyzeSession(filePath: string, parsed: ParsedSession, timezone: string): SessionAnalysis | undefined {
  const startedAt = parsed.startedAt ?? fileTimestampFromName(filePath);
  if (!startedAt) return undefined;
  const local = localDateHour(startedAt, timezone);
  const commands = parsed.commands.map((command) => ({
    ...command,
    verificationKind: command.verificationKind ?? verificationKind(command.command)
  }));
  const verificationCommands = commands.filter((command) => command.verificationKind);
  const failedCommands = commands.filter((command) => command.exitCode !== undefined && command.exitCode !== 0);
  const failedVerification = verificationCommands.filter((command) => command.exitCode !== undefined && command.exitCode !== 0);
  const unresolvedFailedVerification = failedVerification.filter((failed) =>
    !verificationCommands.some(
      (later) =>
        later.order > failed.order &&
        later.verificationKind === failed.verificationKind &&
        later.exitCode !== undefined &&
        later.exitCode === 0
    )
  );
  const firstEditOrder = parsed.editSignals[0]?.order;
  const hadVerificationAfterEdit = firstEditOrder === undefined
    ? false
    : verificationCommands.some((command) =>
      command.order > firstEditOrder && command.exitCode === 0
    );
  const promptFrustration = parsed.userMessages.map((message) => scoreFrustration(message.text));
  const frustrationScore = clamp(round1(promptFrustration.reduce((max, item) => Math.max(max, item.score), 0)), 0, 10);
  const frustrationSignals = unique(promptFrustration.flatMap((item) => item.signals));
  const assistantApologyCount = parsed.assistantMessages.filter((message) => /\b(sorry|you'?re right|i missed|my mistake|apologize)\b/i.test(message.text)).length;
  const mistakeSignals = buildMistakeSignals({
    failedCommands: failedCommands.length,
    unresolvedFailedVerification: unresolvedFailedVerification.length,
    hadEdits: parsed.editSignals.length > 0,
    hadVerificationAfterEdit,
    assistantApologyCount,
    frustrationScore
  });
  const mistakeScore = clamp(
    round1(
      failedCommands.length * 0.2 +
        unresolvedFailedVerification.length * 2.5 +
        (parsed.editSignals.length > 0 && !hadVerificationAfterEdit ? 2 : 0) +
        assistantApologyCount * 1.2 +
        frustrationScore * 0.45
    ),
    0,
    10
  );
  const qualityScore = clamp(Math.round(100 - frustrationScore * 5.5 - mistakeScore * 4.5), 0, 100);
  const topics = unique(parsed.userMessages.flatMap((message) => topicSignals(message.text)));

  return {
    id: parsed.id ?? sessionIdFromPath(filePath),
    sourcePath: filePath,
    startedAt,
    localDate: local.date,
    localHour: local.hour,
    timeBucket: bucketForHour(local.hour),
    cwd: parsed.cwd,
    cwdName: parsed.cwd ? path.basename(parsed.cwd) : undefined,
    cliVersion: parsed.cliVersion,
    modelProvider: parsed.modelProvider,
    threadSource: parsed.threadSource,
    parentThreadId: parsed.parentThreadId,
    agentPath: parsed.agentPath,
    endedAt: sessionEndedAt(parsed),
    userPromptCount: parsed.userMessages.length,
    assistantMessageCount: parsed.assistantMessages.length,
    execCommandCount: commands.length,
    verificationCommandCount: verificationCommands.length,
    failedCommandCount: failedCommands.length,
    failedVerificationCount: failedVerification.length,
    unresolvedFailedVerificationCount: unresolvedFailedVerification.length,
    editSignalCount: parsed.editSignals.length,
    hadEdits: parsed.editSignals.length > 0,
    hadVerificationAfterEdit,
    assistantApologyCount,
    frustrationScore,
    frustrationSignals,
    mistakeScore,
    mistakeSignals,
    qualityScore,
    qualityLabel: qualityLabel(qualityScore),
    topicSignals: topics
  };
}

function toArchiveSession(analyzed: SessionAnalysis, parsed: ParsedSession): HistoryArchiveSession {
  const commands = parsed.commands.map((command) => ({
    ...command,
    verificationKind: command.verificationKind ?? verificationKind(command.command)
  }));
  return {
    id: analyzed.id,
    sourcePath: analyzed.sourcePath,
    startedAt: analyzed.startedAt,
    endedAt: analyzed.endedAt,
    localDate: analyzed.localDate,
    localHour: analyzed.localHour,
    cwd: analyzed.cwd,
    cwdName: analyzed.cwdName,
    cliVersion: analyzed.cliVersion,
    modelProvider: analyzed.modelProvider,
    threadSource: analyzed.threadSource,
    parentThreadId: analyzed.parentThreadId,
    agentPath: analyzed.agentPath,
    jsonErrors: parsed.jsonErrors,
    duplicateMessagesSkipped: parsed.duplicateMessagesSkipped,
    injectedContextMessagesSkipped: parsed.injectedContextMessagesSkipped,
    userPromptCount: analyzed.userPromptCount,
    assistantMessageCount: analyzed.assistantMessageCount,
    execCommandCount: analyzed.execCommandCount,
    verificationCommandCount: analyzed.verificationCommandCount,
    failedCommandCount: analyzed.failedCommandCount,
    failedVerificationCount: analyzed.failedVerificationCount,
    unresolvedFailedVerificationCount: analyzed.unresolvedFailedVerificationCount,
    hadEdits: analyzed.hadEdits,
    hadVerificationAfterEdit: analyzed.hadVerificationAfterEdit,
    frustrationScore: analyzed.frustrationScore,
    mistakeScore: analyzed.mistakeScore,
    qualityScore: analyzed.qualityScore,
    qualityLabel: analyzed.qualityLabel,
    topics: analyzed.topicSignals,
    messages: [...parsed.userMessages.map((message) => ({ ...message, role: "user" as const })),
      ...parsed.assistantMessages.map((message) => ({ ...message, role: "assistant" as const }))]
      .sort((left, right) => left.order - right.order),
    commands,
    toolCalls: parsed.toolCalls,
    turns: parsed.turns,
    rateLimitSnapshots: parsed.rateLimitSnapshots
  };
}

function sessionEndedAt(parsed: ParsedSession): string | undefined {
  return [
    ...parsed.userMessages.map((message) => message.timestamp),
    ...parsed.assistantMessages.map((message) => message.timestamp),
    ...parsed.turns.map((turn) => turn.completedAt ?? turn.startedAt),
    ...parsed.rateLimitSnapshots.map((snapshot) => snapshot.timestamp)
  ].filter(isPresent).sort().at(-1);
}

function buildDailySummaries(sessions: SessionAnalysis[], visualAssetsByDate: Map<string, VisualAsset[]>): DailyCodexSummary[] {
  const byDate = new Map<string, SessionAnalysis[]>();
  for (const session of sessions) {
    const group = byDate.get(session.localDate) ?? [];
    group.push(session);
    byDate.set(session.localDate, group);
  }

  return [...byDate.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([date, daySessions]) => {
    const visualAssets = visualAssetsByDate.get(date)?.slice(0, 8) ?? [];
    const summary: DailyCodexSummary = {
      date,
      sessionCount: daySessions.length,
      userPromptCount: sum(daySessions, "userPromptCount"),
      assistantMessageCount: sum(daySessions, "assistantMessageCount"),
      execCommandCount: sum(daySessions, "execCommandCount"),
      verificationCommandCount: sum(daySessions, "verificationCommandCount"),
      failedCommandCount: sum(daySessions, "failedCommandCount"),
      editSessionCount: daySessions.filter((session) => session.hadEdits).length,
      sessionsMissingVerificationAfterEdit: daySessions.filter((session) => session.hadEdits && !session.hadVerificationAfterEdit).length,
      frustrated: daySessions.some((session) => session.frustrationScore >= 3),
      frustrationSessionCount: daySessions.filter((session) => session.frustrationScore >= 3).length,
      averageFrustrationScore: average(daySessions.map((session) => session.frustrationScore)),
      maxFrustrationScore: Math.max(0, ...daySessions.map((session) => session.frustrationScore)),
      averageMistakeScore: average(daySessions.map((session) => session.mistakeScore)),
      unresolvedFailedVerificationCount: sum(daySessions, "unresolvedFailedVerificationCount"),
      averageQualityScore: average(daySessions.map((session) => session.qualityScore)),
      qualityLabel: qualityLabel(average(daySessions.map((session) => session.qualityScore))),
      topRepositories: topCounts(daySessions.map((session) => session.cwdName).filter(isPresent), 6),
      topTopics: topCounts(daySessions.flatMap((session) => session.topicSignals), 8),
      timeBuckets: buildTimeBuckets(daySessions),
      visualAssets,
      socialPosts: []
    };
    return summary;
  });
}

function buildTimeBuckets(sessions: SessionAnalysis[]): TimeBucketSummary[] {
  const buckets: TimeBucketName[] = ["night", "morning", "afternoon", "evening"];
  return buckets.map((name) => {
    const items = sessions.filter((session) => session.timeBucket === name);
    const averageQualityScore = average(items.map((session) => session.qualityScore));
    return {
      name,
      hours: bucketHours[name],
      sessionCount: items.length,
      averageFrustrationScore: average(items.map((session) => session.frustrationScore)),
      averageMistakeScore: average(items.map((session) => session.mistakeScore)),
      averageQualityScore,
      qualityLabel: items.length === 0 ? "no-data" : qualityLabel(averageQualityScore),
      frustrated: items.some((session) => session.frustrationScore >= 3)
    };
  });
}

function buildSocialPosts(day: DailyCodexSummary): SocialPostDraft[] {
  const topics = day.topTopics.map((item) => item.value).slice(0, 3);
  const repos = day.topRepositories.map((item) => item.value).slice(0, 3);
  const subject = topics.length > 0 ? topics.join(", ") : repos.length > 0 ? repos.join(", ") : "Codex-assisted building";
  const visualCandidates = day.visualAssets.map((asset) => asset.cataloguePath ?? asset.sourcePath).slice(0, 4);
  const visualLine = visualCandidates[0] ? `\n\nVisual: ${visualCandidates[0]}` : "\n\nVisual: add a screenshot, short screen recording, or QAunxi capture from today's work.";
  const proofLine = `${day.sessionCount} Codex session${plural(day.sessionCount)}, ${day.verificationCommandCount} verification command${plural(day.verificationCommandCount)}, ${day.visualAssets.length} visual capture${plural(day.visualAssets.length)}.`;
  const xProofLine = `${day.sessionCount} Codex session${plural(day.sessionCount)}, ${day.verificationCommandCount} verification command${plural(day.verificationCommandCount)}. ${day.visualAssets.length > 0 ? "Visual candidate ready in the local catalogue." : "Visual still needs a screenshot or clip."}`;
  const posts: SocialPostDraft[] = [
    createSocialPost(day, "builder-log", "Builder Log", {
      generic: `Today I worked on ${subject}.\n\nThe focus was turning Codex output into something easier to inspect, verify, and reuse instead of just trusting that it worked.\n\n${proofLine}${visualLine}`,
      x: xPost(`Today: ${subject}.\n\nMade the Codex work easier to inspect and reuse instead of just trusting the agent output.\n\n${xProofLine}`),
      linkedin: `Today I worked on ${subject}.\n\nThe useful part was not only the build work itself, but making the Codex loop inspectable: session history, verification evidence, frustration/mistake signals, and reusable visual candidates.\n\n${proofLine}${visualLine}`,
      mastodon: `Today I worked on ${subject}.\n\nI kept the loop evidence-first: Codex sessions, verification commands, daily quality signals, and a visual candidate catalogue.\n\n${proofLine}${visualLine}`
    }, visualCandidates),
    createSocialPost(day, "qa-angle", "QA Angle", {
      generic: `Small QA note from ${day.date}: I tracked what Codex did, where verification happened, and which sessions felt smooth versus frustrating.\n\nAverage day quality: ${day.averageQualityScore}/100 (${day.qualityLabel}). Main areas: ${subject}.${visualLine}`,
      x: xPost(`${day.date} Codex QA note: avg quality ${day.averageQualityScore}/100 (${day.qualityLabel}), frustration ${day.averageFrustrationScore}/10, mistake signal ${day.averageMistakeScore}/10.\n\nMain areas: ${subject}.`),
      linkedin: `Small QA note from ${day.date}: I tracked what Codex did, where verification happened, and which sessions felt smooth versus frustrating.\n\nAverage day quality: ${day.averageQualityScore}/100 (${day.qualityLabel}). Frustration averaged ${day.averageFrustrationScore}/10 and mistake signals averaged ${day.averageMistakeScore}/10.\n\nMain areas: ${subject}.${visualLine}`,
      mastodon: `${day.date} Codex QA note:\n\n- Avg quality: ${day.averageQualityScore}/100 (${day.qualityLabel})\n- Frustration: ${day.averageFrustrationScore}/10\n- Mistake signal: ${day.averageMistakeScore}/10\n- Main areas: ${subject}${visualLine}`
    }, visualCandidates)
  ];

  if (day.frustrated || day.unresolvedFailedVerificationCount > 0) {
    posts.push(createSocialPost(day, "honest-debug-log", "Honest Debug Log", {
      generic: `Some days Codex is useful and still needs a hard QA loop.\n\n${day.date}: ${day.frustrationSessionCount} frustrating session${plural(day.frustrationSessionCount)}, ${day.unresolvedFailedVerificationCount} unresolved failed verification signal${plural(day.unresolvedFailedVerificationCount)}, and ${day.sessionsMissingVerificationAfterEdit} edit session${plural(day.sessionsMissingVerificationAfterEdit)} missing clean follow-up verification.\n\nThe useful part is making that visible instead of guessing.${visualLine}`,
      x: xPost(`${day.date} Codex was useful but needed a hard QA loop: ${day.frustrationSessionCount} frustrating session${plural(day.frustrationSessionCount)}, ${day.unresolvedFailedVerificationCount} unresolved failed verification signal${plural(day.unresolvedFailedVerificationCount)}, avg quality ${day.averageQualityScore}/100.`),
      linkedin: `Some days Codex is useful and still needs a hard QA loop.\n\n${day.date}: ${day.frustrationSessionCount} frustrating session${plural(day.frustrationSessionCount)}, ${day.unresolvedFailedVerificationCount} unresolved failed verification signal${plural(day.unresolvedFailedVerificationCount)}, and ${day.sessionsMissingVerificationAfterEdit} edit session${plural(day.sessionsMissingVerificationAfterEdit)} missing clean follow-up verification.\n\nThe useful part is making that visible instead of guessing.${visualLine}`,
      mastodon: `${day.date} Codex reality check:\n\n- Frustrating sessions: ${day.frustrationSessionCount}\n- Unresolved failed verification signals: ${day.unresolvedFailedVerificationCount}\n- Edit sessions missing clean follow-up verification: ${day.sessionsMissingVerificationAfterEdit}\n- Avg quality: ${day.averageQualityScore}/100\n\nUseful, but only with QA.${visualLine}`
    }, visualCandidates));
  } else {
    posts.push(createSocialPost(day, "progress-snapshot", "Progress Snapshot", {
      generic: `${day.date} progress: ${subject}.\n\nI kept the loop simple: build with Codex, capture evidence, verify the result, and keep the reusable notes for later.${visualLine}`,
      x: xPost(`${day.date} progress: ${subject}.\n\nKept it simple: build with Codex, capture evidence, verify the result, and keep reusable notes for later.`),
      linkedin: `${day.date} progress: ${subject}.\n\nI kept the loop simple: build with Codex, capture evidence, verify the result, and keep the reusable notes for later.${visualLine}`,
      mastodon: `${day.date} progress: ${subject}.\n\nBuild with Codex, capture evidence, verify the result, keep reusable notes for later.${visualLine}`
    }, visualCandidates));
  }

  return posts;
}

function createSocialPost(
  day: DailyCodexSummary,
  slug: string,
  title: string,
  platforms: Record<SocialPlatform, string>,
  visualCandidates: string[]
): SocialPostDraft {
  return {
    id: `${day.date}-${slug}`,
    date: day.date,
    title,
    text: platforms.generic,
    platforms,
    visualCandidates: [...visualCandidates],
    characterCounts: {
      generic: platforms.generic.length,
      x: platforms.x.length,
      linkedin: platforms.linkedin.length,
      mastodon: platforms.mastodon.length
    }
  };
}

function xPost(text: string): string {
  if (text.length <= 280) return text;
  return `${text.slice(0, 276).trimEnd()}...`;
}

async function addRepoShowcasePosts(
  days: DailyCodexSummary[],
  sessions: SessionAnalysis[],
  recentDays: number,
  isPrivateText: PrivateTextCheck
): Promise<void> {
  const safeDays = days.filter((day) => !hasPrivateSignals(day, isPrivateText));
  const anchorDay = safeDays.at(-1);
  if (!anchorDay) return;
  const cutoff = dateDaysBefore(anchorDay.date, recentDays - 1);
  const groups = new Map<string, { repo: string; cwd?: string; sessions: SessionAnalysis[] }>();
  for (const session of sessions) {
    if (!session.cwdName || session.localDate < cutoff || session.localDate > anchorDay.date) continue;
    if (isPrivateText(`${session.cwdName} ${session.topicSignals.join(" ")}`)) continue;
    const existing = groups.get(session.cwdName) ?? { repo: session.cwdName, cwd: session.cwd, sessions: [] };
    existing.sessions.push(session);
    existing.cwd = existing.cwd ?? session.cwd;
    groups.set(session.cwdName, existing);
  }

  const showcases = [...groups.values()]
    .filter((group) => group.sessions.length > 0)
    .sort((left, right) => right.sessions.length - left.sessions.length || left.repo.localeCompare(right.repo))
    .slice(0, 8);

  for (const showcase of showcases) {
    const topics = topCounts(showcase.sessions.flatMap((session) => session.topicSignals), 4).map((item) => item.value);
    const description = showcase.cwd ? await readRepoDescription(showcase.cwd, isPrivateText) : undefined;
    const subject = description ?? `Recent work around ${topics.join(", ") || "Codex-assisted development"}.`;
    if (isPrivateText(`${showcase.repo} ${subject}`)) continue;
    const sessionCount = showcase.sessions.length;
    const verificationCount = sum(showcase.sessions, "verificationCommandCount");
    const averageQualityScore = average(showcase.sessions.map((session) => session.qualityScore));
    const quality = qualityLabel(averageQualityScore);
    const slug = `${sanitizeFilePart(showcase.repo)}-repo-showcase`;
    const title = `Repo Showcase: ${showcase.repo}`;
    const x = xPost(
      `Repo showcase: ${showcase.repo}\n\n${oneLine(subject)}\n\nLast two weeks: ${sessionCount} Codex session${plural(sessionCount)}, ${verificationCount} verification command${plural(verificationCount)}, avg quality ${averageQualityScore}/100.`
    );
    anchorDay.socialPosts.push(
      createSocialPost(anchorDay, slug, title, {
        generic: `Repo showcase: ${showcase.repo}.\n\n${subject}\n\nLast two weeks: ${sessionCount} Codex session${plural(sessionCount)}, ${verificationCount} verification command${plural(verificationCount)}, average quality ${averageQualityScore}/100 (${quality}). QAunxi generated a visual card for this repo so it has something postable even without a recent app screenshot.`,
        x,
        linkedin: `Repo showcase: ${showcase.repo}.\n\n${subject}\n\nOver the last two weeks, this repo showed up in ${sessionCount} Codex session${plural(sessionCount)} with ${verificationCount} verification command${plural(verificationCount)} and an average QAunxi quality signal of ${averageQualityScore}/100 (${quality}).\n\nQAunxi generated a visual card for this repo because there was no recent captured app screenshot to use safely.`,
        mastodon: `Repo showcase: ${showcase.repo}.\n\n${subject}\n\nLast two weeks:\n- Codex sessions: ${sessionCount}\n- Verification commands: ${verificationCount}\n- Avg QAunxi quality: ${averageQualityScore}/100 (${quality})\n\nGenerated visual included because there was no recent safe screenshot.`
      }, [])
    );
  }
}

function filterPrivateSocialPosts(days: DailyCodexSummary[], isPrivateText: PrivateTextCheck): void {
  for (const day of days) {
    if (hasPrivateSignals(day, isPrivateText)) {
      day.socialPosts = [];
      continue;
    }
    day.socialPosts = day.socialPosts.filter((post) => !isPrivateText([
      post.id,
      post.title,
      post.text,
      post.platforms.x,
      post.platforms.linkedin,
      ...day.topRepositories.map((item) => item.value)
    ].join(" ")));
  }
}

async function readRepoDescription(cwd: string, isPrivateText: PrivateTextCheck): Promise<string | undefined> {
  const candidates = [
    path.join(cwd, "package.json"),
    path.join(cwd, "README.md"),
    path.join(cwd, "readme.md")
  ];
  for (const candidate of candidates) {
    try {
      if (path.basename(candidate) === "package.json") {
        const parsed = JSON.parse(await fs.readFile(candidate, "utf8")) as unknown;
        if (isRecord(parsed)) {
          const description = stringValue(parsed.description);
          if (description && !isPrivateText(description)) return sentence(description);
        }
      } else {
        const description = extractReadmeDescription(await fs.readFile(candidate, "utf8"));
        if (description && !isPrivateText(description)) return description;
      }
    } catch {
      // Ignore missing or unreadable repo metadata.
    }
  }
  return undefined;
}

function extractReadmeDescription(markdown: string): string | undefined {
  const lines = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("!") && !line.startsWith("[!"));
  const paragraph = lines.find((line) => /[A-Za-z]/.test(line));
  return paragraph ? sentence(paragraph.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")) : undefined;
}

function sentence(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 180 ? `${normalized.slice(0, 177).trimEnd()}...` : normalized;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function hasPrivateSignals(day: DailyCodexSummary, isPrivateText: PrivateTextCheck): boolean {
  return isPrivateText([
    day.date,
    ...day.topTopics.map((item) => item.value),
    ...day.topRepositories.map((item) => item.value),
    ...day.visualAssets.flatMap((asset) => [asset.sourcePath, asset.projectName ?? "", asset.targetId ?? ""]),
    ...day.socialPosts.flatMap((post) => [post.id, post.title, post.text, post.platforms.x, post.platforms.linkedin])
  ].join(" "));
}

function dateDaysBefore(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() - days);
  return parsed.toISOString().slice(0, 10);
}

function toOutputRelative(outputDir: string, filePath: string): string {
  const relative = path.relative(outputDir, path.resolve(filePath));
  return relative.split(path.sep).join("/");
}

async function collectVisualAssetsByDate(qaunxiRoot: string, timezone: string): Promise<Map<string, VisualAsset[]>> {
  const root = path.join(qaunxiRoot, ".qaunxi");
  const reports = await walkFiles(root, (filePath) => path.basename(filePath) === "report.json" && !filePath.includes(`${path.sep}codex${path.sep}history${path.sep}raw${path.sep}`));
  const assetsByDate = new Map<string, VisualAsset[]>();
  for (const reportPath of reports) {
    const parsed = await readJson(reportPath);
    if (!isRecord(parsed)) continue;
    const capturedAt = stringValue(parsed.startedAt);
    if (!capturedAt) continue;
    const date = localDateHour(capturedAt, timezone).date;
    const projectName = stringValue(parsed.projectName);
    const targets = Array.isArray(parsed.targets) ? parsed.targets : [];
    for (const target of targets) {
      if (!isRecord(target)) continue;
      const targetConfig = isRecord(target.target) ? target.target : {};
      const targetId = stringValue(targetConfig.id);
      const browserEvidence = Array.isArray(target.browserEvidence) ? target.browserEvidence : [];
      for (const evidence of browserEvidence) {
        if (!isRecord(evidence)) continue;
        const sourcePath = stringValue(evidence.screenshotPath);
        if (!sourcePath) continue;
        const viewport = isRecord(evidence.viewport) ? stringValue(evidence.viewport.name) : undefined;
        const list = assetsByDate.get(date) ?? [];
        list.push({
          sourcePath,
          reportPath,
          projectName,
          targetId,
          viewport,
          capturedAt
        });
        assetsByDate.set(date, list);
      }
    }
  }
  for (const assets of assetsByDate.values()) {
    assets.sort((left, right) => (left.capturedAt ?? "").localeCompare(right.capturedAt ?? ""));
  }
  return assetsByDate;
}

async function copySocialAssets(
  days: DailyCodexSummary[],
  socialAssetsDir: string,
  isPrivateText: PrivateTextCheck
): Promise<void> {
  await ensurePrivateDir(socialAssetsDir);
  for (const day of days) {
    if (hasPrivateSignals(day, isPrivateText)) continue;
    const selected = day.visualAssets
      .filter((asset) => !isPrivateText(`${asset.sourcePath} ${asset.projectName ?? ""} ${asset.targetId ?? ""}`))
      .slice(0, 12);
    for (let index = 0; index < selected.length; index += 1) {
      const asset = selected[index];
      const extension = path.extname(asset.sourcePath) || ".png";
      const name = `${String(index + 1).padStart(2, "0")}-${sanitizeFilePart(asset.projectName ?? asset.targetId ?? "visual")}-${sanitizeFilePart(asset.viewport ?? "capture")}${extension}`;
      const destination = path.join(socialAssetsDir, day.date, name);
      try {
        await ensurePrivateDir(path.dirname(destination));
        await fs.copyFile(asset.sourcePath, destination);
        asset.cataloguePath = destination;
      } catch {
        asset.cataloguePath = asset.sourcePath;
      }
    }
  }
}

async function archiveRawCodexData(codexHome: string, outputDir: string): Promise<string> {
  const rawArchiveDir = path.join(outputDir, "raw");
  const sourceSessions = path.join(codexHome, "sessions");
  const targetSessions = path.join(rawArchiveDir, "sessions");
  await fs.rm(targetSessions, { recursive: true, force: true });
  await ensurePrivateDir(rawArchiveDir);
  await fs.cp(sourceSessions, targetSessions, { recursive: true, force: true }).catch(() => undefined);
  await copyIfPresent(path.join(codexHome, "history.jsonl"), path.join(rawArchiveDir, "history.jsonl"));
  await copyIfPresent(path.join(codexHome, "session_index.jsonl"), path.join(rawArchiveDir, "session_index.jsonl"));
  await securePrivateTree(rawArchiveDir);
  return rawArchiveDir;
}

function renderDailyAnalysisMarkdown(result: CodexHistoryResult): string {
  const lines = [
    "# Codex Daily Performance Analysis",
    "",
    `Generated: ${result.generatedAt}`,
    `Codex home: \`${result.codexHome}\``,
    `Timezone: ${result.timezone}`,
    `Date range: ${result.dateRange.first ?? "unknown"} to ${result.dateRange.last ?? "unknown"}`,
    "",
    "## Totals",
    "",
    `- Sessions: ${result.totals.sessions}`,
    `- User prompts: ${result.totals.userPrompts}`,
    `- Assistant messages: ${result.totals.assistantMessages}`,
    `- Exec commands: ${result.totals.execCommands}`,
    `- Verification commands: ${result.totals.verificationCommands}`,
    `- Failed commands: ${result.totals.failedCommands}`,
    `- Edit sessions: ${result.totals.editSessions}`,
    `- Frustrated sessions: ${result.totals.frustratedSessions}`,
    `- Sessions with unresolved failed verification: ${result.totals.unresolvedFailedVerificationSessions}`,
    "",
    "## Daily Scores",
    "",
    "| Date | Sessions | Avg quality | Frustration | Mistakes | Missing verification | Main topics |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ...result.days.map((day) =>
      `| ${day.date} | ${day.sessionCount} | ${day.averageQualityScore} (${day.qualityLabel}) | ${day.averageFrustrationScore} / 10 | ${day.averageMistakeScore} / 10 | ${day.sessionsMissingVerificationAfterEdit} | ${day.topTopics.map((item) => item.value).join(", ") || "unknown"} |`
    ),
    ""
  ];

  for (const day of result.days) {
    lines.push(
      `## ${day.date}`,
      "",
      `Average quality: ${day.averageQualityScore}/100 (${day.qualityLabel}). Frustrated: ${day.frustrated ? "yes" : "no"}; max frustration ${day.maxFrustrationScore}/10.`,
      "",
      "| Time | Sessions | Avg quality | Frustration | Mistakes |",
      "| --- | ---: | ---: | ---: | ---: |",
      ...day.timeBuckets.map((bucket) =>
        `| ${bucket.name} (${bucket.hours}) | ${bucket.sessionCount} | ${bucket.averageQualityScore} (${bucket.qualityLabel}) | ${bucket.averageFrustrationScore} / 10 | ${bucket.averageMistakeScore} / 10 |`
      ),
      "",
      `Top repos: ${day.topRepositories.map((item) => `${item.value} (${item.count})`).join(", ") || "unknown"}.`,
      `Top topics: ${day.topTopics.map((item) => `${item.value} (${item.count})`).join(", ") || "unknown"}.`,
      ""
    );
  }

  return `${lines.join("\n")}\n`;
}

function renderSocialCatalogueMarkdown(result: CodexHistoryResult): string {
  const lines = [
    "# Codex Social Post Catalogue",
    "",
    `Generated: ${result.generatedAt}`,
    "These drafts are local working copy, not automatically published.",
    "Use `qaunxi codex socials list` and `qaunxi codex socials show <id>` for a copy/paste CLI workflow.",
    ""
  ];

  for (const day of result.days.filter((item) => item.socialPosts.length > 0)) {
    lines.push(`## ${day.date}`, "", `Topics: ${day.topTopics.map((item) => item.value).join(", ") || "unknown"}`, "");
    if (day.visualAssets.length > 0) {
      lines.push("Visual candidates:", "");
      for (const asset of day.visualAssets.slice(0, 4)) {
        lines.push(`- ${toOutputRelative(result.outputDir, asset.cataloguePath ?? asset.sourcePath)}`);
      }
      lines.push("");
    } else {
      lines.push("Visual candidates: add a screenshot, video, or GIF for this day.", "");
    }
    for (const post of day.socialPosts) {
      lines.push(
        `### ${post.title}`,
        "",
        `ID: \`${post.id}\``,
        `X characters: ${post.characterCounts.x}`,
        "",
        "Generic:",
        "",
        "```text",
        post.platforms.generic,
        "```",
        "",
        "X:",
        "",
        "```text",
        post.platforms.x,
        "```",
        "",
        "LinkedIn:",
        "",
        "```text",
        post.platforms.linkedin,
        "```",
        ""
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

function renderSocialCatalogueJson(result: CodexHistoryResult): unknown {
  const source: Record<string, string> = {
    dailyAnalysisJson: toOutputRelative(result.outputDir, result.files.dailyAnalysisJson)
  };
  if (result.files.socialAssetsDir) {
    source.socialAssetsDir = toOutputRelative(result.outputDir, result.files.socialAssetsDir);
  }

  return {
    generatedAt: result.generatedAt,
    timezone: result.timezone,
    source,
    posts: result.days.flatMap((day) =>
      day.socialPosts.map((post) => ({
        id: post.id,
        date: day.date,
        title: post.title,
        topics: day.topTopics.map((item) => item.value),
        repositories: day.topRepositories.map((item) => item.value),
        quality: {
          score: day.averageQualityScore,
          label: day.qualityLabel,
          frustrated: day.frustrated,
          frustrationScore: day.averageFrustrationScore,
          mistakeScore: day.averageMistakeScore,
          unresolvedFailedVerificationCount: day.unresolvedFailedVerificationCount
        },
        platforms: post.platforms,
        characterCounts: post.characterCounts,
        visualCandidates: post.visualCandidates.map((candidate) => toOutputRelative(result.outputDir, candidate))
      }))
    )
  };
}

function scoreFrustration(text: string): { score: number; signals: string[] } {
  let score = 0;
  const signals: string[] = [];
  for (const pattern of frustrationPatterns) {
    if (pattern.match.test(text)) {
      score += pattern.weight;
      signals.push(pattern.label);
    }
  }
  return { score: clamp(score, 0, 10), signals };
}

function buildMistakeSignals(input: {
  failedCommands: number;
  unresolvedFailedVerification: number;
  hadEdits: boolean;
  hadVerificationAfterEdit: boolean;
  assistantApologyCount: number;
  frustrationScore: number;
}): string[] {
  const signals: string[] = [];
  if (input.failedCommands > 0) signals.push("failed commands");
  if (input.unresolvedFailedVerification > 0) signals.push("unresolved failed verification");
  if (input.hadEdits && !input.hadVerificationAfterEdit) signals.push("edited without later passing verification");
  if (input.assistantApologyCount > 0) signals.push("assistant apology/correction");
  if (input.frustrationScore >= 3) signals.push("user frustration");
  return signals;
}

function topicSignals(text: string): string[] {
  return topicPatterns.filter((pattern) => pattern.match.test(text)).map((pattern) => pattern.value);
}

function actualUserMessage(text: string): string | undefined {
  const normalized = text.trim();
  const marker = normalized.match(/\bUser request:\s*/i);
  if (marker?.index !== undefined) {
    const request = normalized.slice(marker.index + marker[0].length).trim();
    if (request) return request;
  }
  const lower = normalized.toLowerCase();
  const injectedSignals = [
    "# agents.md instructions",
    "<environment_context>",
    "<permissions instructions>",
    "<skills_instructions>",
    "<plugins_instructions>",
    "<apps_instructions>",
    "<recommended_plugins>",
    "<workspace_roots>",
    "<skill>",
    "<available_skills>"
  ];
  if (injectedSignals.some((signal) => lower.includes(signal))) return undefined;
  if (/^you are running from .{0,80}agent slot codex/i.test(normalized)) return undefined;
  return normalized;
}

function pushTextEvent(
  parsed: ParsedSession,
  role: "user" | "assistant",
  event: TextEvent
): void {
  const target = role === "user" ? parsed.userMessages : parsed.assistantMessages;
  const duplicate = target.find((existing) => {
    if (normalizeMessage(existing.text) !== normalizeMessage(event.text)) return false;
    if (existing.timestamp && event.timestamp) {
      return Math.abs(new Date(existing.timestamp).getTime() - new Date(event.timestamp).getTime()) <= 2_000;
    }
    return Math.abs(existing.order - event.order) <= 4;
  });
  if (duplicate) {
    if (event.source === "event_msg" && duplicate.source !== "event_msg") {
      duplicate.order = event.order;
      duplicate.timestamp = event.timestamp ?? duplicate.timestamp;
      duplicate.source = event.source;
    }
    parsed.duplicateMessagesSkipped += 1;
    return;
  }
  target.push(event);
}

function normalizeMessage(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function getOrCreateTurn(turns: Map<string, ParsedTurn>, id: string, order: number): ParsedTurn {
  const existing = turns.get(id);
  if (existing) return existing;
  const created: ParsedTurn = {
    id,
    order,
    status: "unknown",
    followupCorrectionScore: 0,
    followupPositive: false
  };
  turns.set(id, created);
  return created;
}

function parseRateLimitSnapshot(
  payload: Record<string, unknown>,
  timestamp: string | undefined,
  order: number,
  cursor: ParseCursor
): HistoryArchiveRateLimitSnapshot {
  const info = recordValue(payload.info);
  const total = recordValue(info.total_token_usage);
  const rateLimits = recordValue(payload.rate_limits);
  const primary = recordValue(rateLimits.primary);
  const secondary = recordValue(rateLimits.secondary);
  return {
    order,
    timestamp,
    turnId: cursor.currentTurnId,
    model: cursor.currentModel,
    reasoningEffort: cursor.currentReasoningEffort,
    totalInputTokens: numberValue(total.input_tokens),
    totalCachedInputTokens: numberValue(total.cached_input_tokens),
    totalOutputTokens: numberValue(total.output_tokens),
    totalReasoningOutputTokens: numberValue(total.reasoning_output_tokens),
    totalTokens: numberValue(total.total_tokens),
    primaryUsedPercent: numberValue(primary.used_percent),
    primaryWindowMinutes: numberValue(primary.window_minutes),
    primaryResetsAt: numberValue(primary.resets_at),
    secondaryUsedPercent: numberValue(secondary.used_percent),
    secondaryWindowMinutes: numberValue(secondary.window_minutes),
    secondaryResetsAt: numberValue(secondary.resets_at)
  };
}

function finalizeTurns(turns: ParsedTurn[], parsed: ParsedSession): ParsedTurn[] {
  const sorted = [...turns].sort((left, right) => left.order - right.order);
  const userMessages = [...parsed.userMessages].sort((left, right) => left.order - right.order);
  for (const turn of sorted) {
    const snapshots = parsed.rateLimitSnapshots.filter((snapshot) => snapshot.turnId === turn.id);
    const firstSnapshot = snapshots[0];
    turn.model = turn.model ?? firstSnapshot?.model;
    turn.reasoningEffort = turn.reasoningEffort ?? firstSnapshot?.reasoningEffort;
    turn.inputTokens = cumulativeMetricDelta(turn.baselineSnapshot, snapshots, "totalInputTokens");
    turn.cachedInputTokens = cumulativeMetricDelta(turn.baselineSnapshot, snapshots, "totalCachedInputTokens");
    turn.outputTokens = cumulativeMetricDelta(turn.baselineSnapshot, snapshots, "totalOutputTokens");
    turn.reasoningOutputTokens = cumulativeMetricDelta(turn.baselineSnapshot, snapshots, "totalReasoningOutputTokens");
    turn.totalTokens = cumulativeMetricDelta(turn.baselineSnapshot, snapshots, "totalTokens");
    turn.primaryLimitIncrease = rateLimitIncrease(turn.baselineSnapshot, snapshots, "primary");
    turn.secondaryLimitIncrease = rateLimitIncrease(turn.baselineSnapshot, snapshots, "secondary");
    if (turn.completedOrder !== undefined) {
      const followup = userMessages.find((message) => message.order > turn.completedOrder!);
      if (followup) {
        turn.followupCorrectionScore = correctionSignalScore(followup.text);
        turn.followupPositive = turn.followupCorrectionScore === 0 && positiveFollowup(followup.text);
      }
    }
  }
  return sorted;
}

function cumulativeMetricDelta(
  baseline: HistoryArchiveRateLimitSnapshot | undefined,
  snapshots: HistoryArchiveRateLimitSnapshot[],
  key: "totalInputTokens" | "totalCachedInputTokens" | "totalOutputTokens" | "totalReasoningOutputTokens" | "totalTokens"
): number | undefined {
  const values = [baseline ? baseline[key] : 0, ...snapshots.map((snapshot) => snapshot[key])].filter(isFiniteNumber);
  if (values.length === 0) return undefined;
  if (values.length === 1) return baseline ? 0 : undefined;
  let delta = 0;
  for (let index = 1; index < values.length; index += 1) {
    const difference = values[index] - values[index - 1];
    if (difference >= 0) delta += difference;
  }
  return delta;
}

function rateLimitIncrease(
  baseline: HistoryArchiveRateLimitSnapshot | undefined,
  snapshots: HistoryArchiveRateLimitSnapshot[],
  kind: "primary" | "secondary"
): number | undefined {
  const percentKey = kind === "primary" ? "primaryUsedPercent" : "secondaryUsedPercent";
  const resetKey = kind === "primary" ? "primaryResetsAt" : "secondaryResetsAt";
  const values = [baseline, ...snapshots].filter((snapshot): snapshot is HistoryArchiveRateLimitSnapshot =>
    snapshot !== undefined && isFiniteNumber(snapshot[percentKey])
  );
  if (values.length < 2) return undefined;
  let increase = 0;
  let comparable = false;
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1];
    const current = values[index];
    if (previous[resetKey] !== current[resetKey]) continue;
    const difference = current[percentKey]! - previous[percentKey]!;
    if (difference >= 0) {
      increase += difference;
      comparable = true;
    }
  }
  return comparable ? round1(increase) : undefined;
}

function correctionSignalScore(text: string): number {
  let score = scoreFrustration(text).score;
  const patterns: Array<{ match: RegExp; weight: number }> = [
    { match: /\b(?:didn'?t|did not|never) ask(?:ed)?\b/i, weight: 4 },
    { match: /\b(?:overreach|scope creep|you removed|you broke|wrong again)\b/i, weight: 4 },
    { match: /\b(?:you'?re right|why did you|i said|i told you|not what i)\b/i, weight: 3 },
    { match: /\b(?:stop|call it here|not going anywhere)\b/i, weight: 3 },
    { match: /\b(?:no ci|no github actions|do not add|don'?t add|dont add)\b/i, weight: 2 }
  ];
  for (const pattern of patterns) {
    if (pattern.match.test(text)) score += pattern.weight;
  }
  return clamp(score, 0, 10);
}

function positiveFollowup(text: string): boolean {
  return /\b(?:perfect|great|nice|awesome|exactly|looks good|works now|well done|thank(?:s| you))\b/i.test(text);
}

function turnIdFromPayload(payload: Record<string, unknown>): string | undefined {
  return stringValue(payload.turn_id) ??
    stringValue(recordValue(payload.internal_chat_message_metadata_passthrough).turn_id);
}

function unixTimestamp(value: unknown): string | undefined {
  const seconds = numberValue(value);
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
}

function recordValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function extractNestedExecCommands(
  input: string,
  order: number,
  timestamp: string | undefined,
  turnId: string | undefined
): CommandEvent[] {
  const commands: CommandEvent[] = [];
  const pattern = /\bcmd\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g;
  for (const match of input.matchAll(pattern)) {
    const command = decodeStaticJsString(match[1]);
    if (!command) continue;
    commands.push({
      order,
      timestamp,
      turnId,
      command,
      verificationKind: verificationKind(command)
    });
  }
  return commands;
}

function decodeStaticJsString(literal: string): string | undefined {
  if (literal.startsWith("\"") && literal.endsWith("\"")) {
    try {
      return JSON.parse(literal) as string;
    } catch {
      return undefined;
    }
  }
  const quote = literal[0];
  const body = literal.slice(1, -1);
  if (quote === "`" && body.includes("${")) return undefined;
  return body
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\([\\'"`])/g, "$1");
}

function parseExecCommand(
  args: string | undefined,
  order: number,
  timestamp: string | undefined,
  turnId?: string
): CommandEvent | undefined {
  if (!args) return undefined;
  try {
    const parsed = JSON.parse(args) as unknown;
    if (!isRecord(parsed)) return undefined;
    const command = stringValue(parsed.cmd);
    if (!command) return undefined;
    return {
      order,
      timestamp,
      command,
      verificationKind: verificationKind(command),
      turnId
    };
  } catch {
    return undefined;
  }
}

function extractMessageText(payload: Record<string, unknown>): string | undefined {
  const content = payload.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((item) => {
      if (!isRecord(item)) return undefined;
      return stringValue(item.text) ?? stringValue(item.content);
    })
    .filter(isPresent);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function verificationKind(command: string): string | undefined {
  if (/\bqaunxi\b|npm\s+run\s+qa|playwright\b/i.test(command)) return "qa";
  if (/\b(vitest|pytest|cargo\s+test|go\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+(?:run\s+)?test)\b/i.test(command)) return "test";
  if (/\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|tsc\s+-p\b/i.test(command)) return "build";
  if (/\b(eslint|npm\s+(?:run\s+)?lint|pnpm\s+(?:run\s+)?lint|yarn\s+(?:run\s+)?lint)\b/i.test(command)) return "lint";
  if (/\b(typecheck|tsc\s+--noEmit|npm\s+(?:run\s+)?typecheck|pnpm\s+(?:run\s+)?typecheck)\b/i.test(command)) return "typecheck";
  if (/\b(git\s+diff\s+--check)\b/i.test(command)) return "diff-check";
  return undefined;
}

function looksLikeCommandEdit(command: string): boolean {
  return /\b(sed\s+-i|perl\s+-pi|apply_patch|tee\s+|cat\s+>|mv\s+.+\s+src\/|cp\s+.+\s+src\/)\b/i.test(command) ||
    /\b(node|python|ruby)\b[\s\S]{0,80}\b(writeFile|writeFileSync|fs\.write|Path\().*/i.test(command);
}

function extractExitCode(output: string): number | undefined {
  const match = output.match(/process exited with code (-?\d+)/i);
  if (match) return Number(match[1]);
  return undefined;
}

function stringifyOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function archiveExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function copyIfPresent(from: string, to: string): Promise<void> {
  if (!(await archiveExists(from))) return;
  await ensurePrivateDir(path.dirname(to));
  await fs.copyFile(from, to);
}

async function readJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

async function walkFiles(root: string, predicate: (filePath: string) => boolean): Promise<string[]> {
  const files: string[] = [];
  await walk(root);
  return files.sort();

  async function walk(dirPath: string): Promise<void> {
    let entries: Array<import("node:fs").Dirent>;
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        await walk(absolute);
      } else if (entry.isFile() && predicate(absolute)) {
        files.push(absolute);
      }
    }
  }
}

function asyncStatMtimeAfter(cutoff: number): (filePath: string) => boolean {
  return (filePath) => {
    const timestamp = fileTimestampFromName(filePath);
    if (!timestamp) return true;
    return new Date(timestamp).getTime() >= cutoff;
  };
}

function isCodexSessionFile(filePath: string): boolean {
  const name = path.basename(filePath);
  return name.startsWith("rollout-") && name.endsWith(".jsonl");
}

function fileTimestampFromName(filePath: string): string | undefined {
  const match = path.basename(filePath).match(/^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})/);
  if (!match) return undefined;
  return `${match[1].replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3")}.000Z`;
}

function sessionIdFromPath(filePath: string): string {
  return path.basename(filePath).replace(/^rollout-/, "").replace(/\.jsonl$/, "");
}

function localDateHour(timestamp: string, timezone: string): { date: string; hour: number } {
  const date = new Date(timestamp);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const hour = Number(values.hour === "24" ? "0" : values.hour ?? "0");
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    hour
  };
}

function bucketForHour(hour: number): TimeBucketName {
  if (hour < 6) return "night";
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

function qualityLabel(score: number): QualityLabel {
  if (score >= 85) return "strong";
  if (score >= 70) return "okay";
  if (score >= 50) return "mixed";
  return "frustrating";
}

function topCounts(values: string[], limit: number): CountItem[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((left, right) => right.count - left.count || left.value.localeCompare(right.value))
    .slice(0, limit);
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return round1(values.reduce((total, value) => total + value, 0) / values.length);
}

function sum<T>(items: T[], key: keyof T): number {
  return items.reduce((total, item) => total + (typeof item[key] === "number" ? item[key] : 0), 0);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function plural(count: number): string {
  return count === 1 ? "" : "s";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isFiniteNumber(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPresent<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
