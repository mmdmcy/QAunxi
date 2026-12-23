import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { ensurePrivateDir, ensurePrivateFile, securePrivateTree, writePrivateFile } from "../utils/files.ts";

export interface HistoryArchiveMessage {
  order: number;
  timestamp?: string;
  role: "user" | "assistant";
  source: string;
  text: string;
}

export interface HistoryArchiveCommand {
  order: number;
  timestamp?: string;
  command: string;
  exitCode?: number;
  verificationKind?: string;
  turnId?: string;
}

export interface HistoryArchiveToolCall {
  order: number;
  timestamp?: string;
  callId?: string;
  turnId?: string;
  name: string;
  input?: string;
  ok?: boolean;
}

export interface HistoryArchiveTurn {
  id: string;
  order: number;
  startedAt?: string;
  completedAt?: string;
  status: "started" | "completed" | "aborted" | "unknown";
  model?: string;
  reasoningEffort?: string;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  primaryLimitIncrease?: number;
  secondaryLimitIncrease?: number;
  followupCorrectionScore: number;
  followupPositive: boolean;
}

export interface HistoryArchiveRateLimitSnapshot {
  order: number;
  timestamp?: string;
  turnId?: string;
  model?: string;
  reasoningEffort?: string;
  totalInputTokens?: number;
  totalCachedInputTokens?: number;
  totalOutputTokens?: number;
  totalReasoningOutputTokens?: number;
  totalTokens?: number;
  primaryUsedPercent?: number;
  primaryWindowMinutes?: number;
  primaryResetsAt?: number;
  secondaryUsedPercent?: number;
  secondaryWindowMinutes?: number;
  secondaryResetsAt?: number;
}

export interface HistoryArchiveSession {
  id: string;
  sourcePath: string;
  startedAt: string;
  endedAt?: string;
  localDate: string;
  localHour: number;
  cwd?: string;
  cwdName?: string;
  cliVersion?: string;
  modelProvider?: string;
  threadSource?: string;
  parentThreadId?: string;
  agentPath?: string;
  jsonErrors: number;
  duplicateMessagesSkipped: number;
  injectedContextMessagesSkipped: number;
  userPromptCount: number;
  assistantMessageCount: number;
  execCommandCount: number;
  verificationCommandCount: number;
  failedCommandCount: number;
  failedVerificationCount: number;
  unresolvedFailedVerificationCount: number;
  hadEdits: boolean;
  hadVerificationAfterEdit: boolean;
  frustrationScore: number;
  mistakeScore: number;
  qualityScore: number;
  qualityLabel: string;
  topics: string[];
  messages: HistoryArchiveMessage[];
  commands: HistoryArchiveCommand[];
  toolCalls: HistoryArchiveToolCall[];
  turns: HistoryArchiveTurn[];
  rateLimitSnapshots: HistoryArchiveRateLimitSnapshot[];
}

export interface HistoryArchiveStats {
  databasePath: string;
  schemaVersion: number;
  importId: number;
  sourceSessions: number;
  archivedSessions: number;
  sourceFiles: number;
  addedFiles: number;
  updatedFiles: number;
  unchangedFiles: number;
  originalBytes: number;
  compressedBytes: number;
}

export interface ArchiveCodexHistoryOptions {
  databasePath: string;
  codexHome: string;
  generatedAt: string;
  timezone: string;
  sessions: HistoryArchiveSession[];
}

export interface RestoreCodexHistoryOptions {
  databasePath: string;
  outDir: string;
  overwrite?: boolean;
}

export interface RestoreCodexHistoryResult {
  databasePath: string;
  outDir: string;
  restoredFiles: number;
  skippedFiles: number;
  restoredBytes: number;
}

export interface VerifyCodexHistoryResult {
  databasePath: string;
  valid: boolean;
  integrityCheck: string;
  checkedFiles: number;
  checkedBytes: number;
  failures: string[];
}

const schemaVersion = 2;

export async function archiveCodexHistoryToSqlite(
  options: ArchiveCodexHistoryOptions
): Promise<HistoryArchiveStats> {
  const databasePath = path.resolve(options.databasePath);
  const codexHome = path.resolve(options.codexHome);
  await ensurePrivateDir(path.dirname(databasePath));
  await ensurePrivateFile(databasePath);
  const db = await openDatabase(databasePath);

  try {
    configureWritableDatabase(db);
    createSchema(db);
    const importResult = db.prepare(`
      INSERT INTO imports (imported_at, codex_home, timezone, source_session_count)
      VALUES (?, ?, ?, ?)
    `).run(options.generatedAt, codexHome, options.timezone, options.sessions.length);
    const importId = Number(importResult.lastInsertRowid);
    let addedFiles = 0;
    let updatedFiles = 0;
    let unchangedFiles = 0;

    for (const session of options.sessions) {
      const state = await archiveSession(db, session, codexHome, importId, options.generatedAt);
      if (state === "added") addedFiles += 1;
      if (state === "updated") updatedFiles += 1;
      if (state === "unchanged") unchangedFiles += 1;
    }

    for (const fileName of ["history.jsonl", "session_index.jsonl"]) {
      const sourcePath = path.join(codexHome, fileName);
      if (!(await exists(sourcePath))) continue;
      const state = await archiveSourceFile(db, {
        sourcePath,
        relativePath: fileName,
        kind: "codex-index",
        importId,
        archivedAt: options.generatedAt
      });
      if (state === "added") addedFiles += 1;
      if (state === "updated") updatedFiles += 1;
      if (state === "unchanged") unchangedFiles += 1;
    }

    const totals = rowOfNumbers(db.prepare(`
      SELECT
        COUNT(*) AS source_files,
        COALESCE(SUM(original_bytes), 0) AS original_bytes,
        COALESCE(SUM(compressed_bytes), 0) AS compressed_bytes
      FROM source_files
    `).get());
    const archivedSessions = numberField(db.prepare("SELECT COUNT(*) AS count FROM sessions").get(), "count");
    db.prepare(`
      UPDATE imports
      SET added_files = ?, updated_files = ?, unchanged_files = ?,
          archived_session_count = ?, source_file_count = ?,
          original_bytes = ?, compressed_bytes = ?
      WHERE id = ?
    `).run(
      addedFiles,
      updatedFiles,
      unchangedFiles,
      archivedSessions,
      totals.source_files,
      totals.original_bytes,
      totals.compressed_bytes,
      importId
    );
    db.exec("PRAGMA optimize");

    return {
      databasePath,
      schemaVersion,
      importId,
      sourceSessions: options.sessions.length,
      archivedSessions,
      sourceFiles: totals.source_files,
      addedFiles,
      updatedFiles,
      unchangedFiles,
      originalBytes: totals.original_bytes,
      compressedBytes: totals.compressed_bytes
    };
  } finally {
    db.close();
    await ensurePrivateFile(databasePath);
  }
}

export async function restoreCodexHistoryFromSqlite(
  options: RestoreCodexHistoryOptions
): Promise<RestoreCodexHistoryResult> {
  const databasePath = path.resolve(options.databasePath);
  const requestedOutDir = path.resolve(options.outDir);
  await ensurePrivateDir(requestedOutDir);
  const outDir = await fs.realpath(requestedOutDir);
  const db = await openDatabase(databasePath, true);
  let restoredFiles = 0;
  let skippedFiles = 0;
  let restoredBytes = 0;

  try {
    const files = db.prepare(`
      SELECT relative_path, sha256, original_bytes, content_gzip
      FROM source_files
      ORDER BY relative_path
    `).all() as Array<Record<string, unknown>>;
    for (const file of files) {
      const relativePath = String(file.relative_path ?? "");
      const destination = safeRestorePath(outDir, relativePath);
      if (!options.overwrite && await exists(destination)) {
        skippedFiles += 1;
        continue;
      }
      const compressed = file.content_gzip;
      if (!(compressed instanceof Uint8Array)) {
        throw new Error(`Archive row has no binary payload: ${relativePath}`);
      }
      const content = gunzipSync(compressed);
      const expectedBytes = Number(file.original_bytes ?? -1);
      const expectedHash = String(file.sha256 ?? "");
      if (content.byteLength !== expectedBytes || sha256(content) !== expectedHash) {
        throw new Error(`Archive checksum failed for ${relativePath}`);
      }
      await assertNoSymlinkParents(outDir, destination);
      await ensurePrivateDir(path.dirname(destination));
      const temporary = `${destination}.qaunxi-restore-${process.pid}`;
      await writePrivateFile(temporary, content);
      await fs.rename(temporary, destination);
      restoredFiles += 1;
      restoredBytes += content.byteLength;
    }
  } finally {
    db.close();
    await securePrivateTree(outDir);
  }

  return { databasePath, outDir, restoredFiles, skippedFiles, restoredBytes };
}

export async function verifyCodexHistorySqlite(databasePathInput: string): Promise<VerifyCodexHistoryResult> {
  const databasePath = path.resolve(databasePathInput);
  const db = await openDatabase(databasePath, true);
  const failures: string[] = [];
  let checkedFiles = 0;
  let checkedBytes = 0;
  let integrityCheck = "unknown";

  try {
    const integrity = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
    integrityCheck = String(integrity?.integrity_check ?? "unknown");
    if (integrityCheck !== "ok") failures.push(`SQLite integrity_check: ${integrityCheck}`);
    const files = db.prepare(`
      SELECT relative_path, sha256, original_bytes, compressed_bytes, content_gzip
      FROM source_files
      ORDER BY relative_path
    `).all() as Array<Record<string, unknown>>;
    for (const file of files) {
      const relativePath = String(file.relative_path ?? "unknown");
      const compressed = file.content_gzip;
      if (!(compressed instanceof Uint8Array)) {
        failures.push(`${relativePath}: missing binary payload`);
        continue;
      }
      if (compressed.byteLength !== Number(file.compressed_bytes ?? -1)) {
        failures.push(`${relativePath}: compressed byte count mismatch`);
        continue;
      }
      try {
        const content = gunzipSync(compressed);
        if (content.byteLength !== Number(file.original_bytes ?? -1)) {
          failures.push(`${relativePath}: original byte count mismatch`);
          continue;
        }
        if (sha256(content) !== String(file.sha256 ?? "")) {
          failures.push(`${relativePath}: SHA-256 mismatch`);
          continue;
        }
        checkedFiles += 1;
        checkedBytes += content.byteLength;
      } catch (error) {
        failures.push(`${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    db.close();
  }

  return {
    databasePath,
    valid: failures.length === 0,
    integrityCheck,
    checkedFiles,
    checkedBytes,
    failures: failures.slice(0, 20)
  };
}

async function archiveSession(
  db: DatabaseSync,
  session: HistoryArchiveSession,
  codexHome: string,
  importId: number,
  archivedAt: string
): Promise<"added" | "updated" | "unchanged"> {
  const relativePath = relativeArchivePath(codexHome, session.sourcePath);
  const fileState = await archiveSourceFile(db, {
    sourcePath: session.sourcePath,
    relativePath,
    kind: "rollout",
    sessionId: session.id,
    importId,
    archivedAt
  });

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      INSERT INTO sessions (
        id, source_relative_path, started_at, ended_at, local_date, local_hour,
        cwd, cwd_name, cli_version, model_provider, thread_source, parent_thread_id, agent_path, json_errors,
        duplicate_messages_skipped, injected_context_messages_skipped,
        user_prompt_count, assistant_message_count, exec_command_count,
        verification_command_count, failed_command_count, failed_verification_count,
        unresolved_failed_verification_count, had_edits, had_verification_after_edit,
        frustration_score, mistake_score, quality_score, quality_label, topics_json,
        first_archived_at, last_archived_at, last_seen_import_id
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        source_relative_path = excluded.source_relative_path,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        local_date = excluded.local_date,
        local_hour = excluded.local_hour,
        cwd = excluded.cwd,
        cwd_name = excluded.cwd_name,
        cli_version = excluded.cli_version,
        model_provider = excluded.model_provider,
        thread_source = excluded.thread_source,
        parent_thread_id = excluded.parent_thread_id,
        agent_path = excluded.agent_path,
        json_errors = excluded.json_errors,
        duplicate_messages_skipped = excluded.duplicate_messages_skipped,
        injected_context_messages_skipped = excluded.injected_context_messages_skipped,
        user_prompt_count = excluded.user_prompt_count,
        assistant_message_count = excluded.assistant_message_count,
        exec_command_count = excluded.exec_command_count,
        verification_command_count = excluded.verification_command_count,
        failed_command_count = excluded.failed_command_count,
        failed_verification_count = excluded.failed_verification_count,
        unresolved_failed_verification_count = excluded.unresolved_failed_verification_count,
        had_edits = excluded.had_edits,
        had_verification_after_edit = excluded.had_verification_after_edit,
        frustration_score = excluded.frustration_score,
        mistake_score = excluded.mistake_score,
        quality_score = excluded.quality_score,
        quality_label = excluded.quality_label,
        topics_json = excluded.topics_json,
        last_archived_at = excluded.last_archived_at,
        last_seen_import_id = excluded.last_seen_import_id
    `).run(
      session.id,
      relativePath,
      session.startedAt,
      session.endedAt ?? null,
      session.localDate,
      session.localHour,
      session.cwd ?? null,
      session.cwdName ?? null,
      session.cliVersion ?? null,
      session.modelProvider ?? null,
      session.threadSource ?? null,
      session.parentThreadId ?? null,
      session.agentPath ?? null,
      session.jsonErrors,
      session.duplicateMessagesSkipped,
      session.injectedContextMessagesSkipped,
      session.userPromptCount,
      session.assistantMessageCount,
      session.execCommandCount,
      session.verificationCommandCount,
      session.failedCommandCount,
      session.failedVerificationCount,
      session.unresolvedFailedVerificationCount,
      session.hadEdits ? 1 : 0,
      session.hadVerificationAfterEdit ? 1 : 0,
      session.frustrationScore,
      session.mistakeScore,
      session.qualityScore,
      session.qualityLabel,
      JSON.stringify(session.topics),
      archivedAt,
      archivedAt,
      importId
    );

    for (const table of ["messages", "commands", "tool_calls", "turns", "rate_limit_snapshots"]) {
      db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(session.id);
    }
    insertMessages(db, session);
    insertCommands(db, session);
    insertToolCalls(db, session);
    insertTurns(db, session);
    insertRateLimitSnapshots(db, session);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return fileState;
}

function insertMessages(db: DatabaseSync, session: HistoryArchiveSession): void {
  const statement = db.prepare(`
    INSERT INTO messages (session_id, event_order, timestamp, role, source, text)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const message of session.messages) {
    statement.run(session.id, message.order, message.timestamp ?? null, message.role, message.source, message.text);
  }
}

function insertCommands(db: DatabaseSync, session: HistoryArchiveSession): void {
  const statement = db.prepare(`
    INSERT INTO commands (
      session_id, event_order, timestamp, turn_id, command, exit_code, verification_kind
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const command of session.commands) {
    statement.run(
      session.id,
      command.order,
      command.timestamp ?? null,
      command.turnId ?? null,
      command.command,
      command.exitCode ?? null,
      command.verificationKind ?? null
    );
  }
}

function insertToolCalls(db: DatabaseSync, session: HistoryArchiveSession): void {
  const statement = db.prepare(`
    INSERT INTO tool_calls (
      session_id, event_order, timestamp, call_id, turn_id, name, input, ok
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const call of session.toolCalls) {
    statement.run(
      session.id,
      call.order,
      call.timestamp ?? null,
      call.callId ?? null,
      call.turnId ?? null,
      call.name,
      call.input ?? null,
      call.ok === undefined ? null : call.ok ? 1 : 0
    );
  }
}

function insertTurns(db: DatabaseSync, session: HistoryArchiveSession): void {
  const statement = db.prepare(`
    INSERT INTO turns (
      session_id, turn_id, event_order, started_at, completed_at, status,
      model, reasoning_effort, duration_ms, time_to_first_token_ms,
      input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens,
      total_tokens, primary_limit_increase, secondary_limit_increase,
      followup_correction_score, followup_positive
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const turn of session.turns) {
    statement.run(
      session.id,
      turn.id,
      turn.order,
      turn.startedAt ?? null,
      turn.completedAt ?? null,
      turn.status,
      turn.model ?? null,
      turn.reasoningEffort ?? null,
      turn.durationMs ?? null,
      turn.timeToFirstTokenMs ?? null,
      turn.inputTokens ?? null,
      turn.cachedInputTokens ?? null,
      turn.outputTokens ?? null,
      turn.reasoningOutputTokens ?? null,
      turn.totalTokens ?? null,
      turn.primaryLimitIncrease ?? null,
      turn.secondaryLimitIncrease ?? null,
      turn.followupCorrectionScore,
      turn.followupPositive ? 1 : 0
    );
  }
}

function insertRateLimitSnapshots(db: DatabaseSync, session: HistoryArchiveSession): void {
  const statement = db.prepare(`
    INSERT INTO rate_limit_snapshots (
      session_id, event_order, timestamp, turn_id, model, reasoning_effort,
      total_input_tokens, total_cached_input_tokens, total_output_tokens,
      total_reasoning_output_tokens, total_tokens,
      primary_used_percent, primary_window_minutes, primary_resets_at,
      secondary_used_percent, secondary_window_minutes, secondary_resets_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const snapshot of session.rateLimitSnapshots) {
    statement.run(
      session.id,
      snapshot.order,
      snapshot.timestamp ?? null,
      snapshot.turnId ?? null,
      snapshot.model ?? null,
      snapshot.reasoningEffort ?? null,
      snapshot.totalInputTokens ?? null,
      snapshot.totalCachedInputTokens ?? null,
      snapshot.totalOutputTokens ?? null,
      snapshot.totalReasoningOutputTokens ?? null,
      snapshot.totalTokens ?? null,
      snapshot.primaryUsedPercent ?? null,
      snapshot.primaryWindowMinutes ?? null,
      snapshot.primaryResetsAt ?? null,
      snapshot.secondaryUsedPercent ?? null,
      snapshot.secondaryWindowMinutes ?? null,
      snapshot.secondaryResetsAt ?? null
    );
  }
}

async function archiveSourceFile(
  db: DatabaseSync,
  input: {
    sourcePath: string;
    relativePath: string;
    kind: string;
    sessionId?: string;
    importId: number;
    archivedAt: string;
  }
): Promise<"added" | "updated" | "unchanged"> {
  const content = await fs.readFile(input.sourcePath);
  const stat = await fs.stat(input.sourcePath);
  const hash = sha256(content);
  const existing = db.prepare("SELECT sha256 FROM source_files WHERE relative_path = ?")
    .get(input.relativePath) as Record<string, unknown> | undefined;
  const state = !existing ? "added" : String(existing.sha256) === hash ? "unchanged" : "updated";
  if (state === "unchanged") {
    db.prepare(`
      UPDATE source_files
      SET session_id = ?, kind = ?, source_mtime_ms = ?, last_archived_at = ?, last_seen_import_id = ?
      WHERE relative_path = ?
    `).run(
      input.sessionId ?? null,
      input.kind,
      Math.round(stat.mtimeMs),
      input.archivedAt,
      input.importId,
      input.relativePath
    );
    return state;
  }

  const compressed = gzipSync(content, { level: 6 });
  db.prepare(`
    INSERT INTO source_files (
      relative_path, session_id, kind, sha256, original_bytes, compressed_bytes,
      source_mtime_ms, content_gzip, first_archived_at, last_archived_at, last_seen_import_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(relative_path) DO UPDATE SET
      session_id = excluded.session_id,
      kind = excluded.kind,
      sha256 = excluded.sha256,
      original_bytes = excluded.original_bytes,
      compressed_bytes = excluded.compressed_bytes,
      source_mtime_ms = excluded.source_mtime_ms,
      content_gzip = excluded.content_gzip,
      last_archived_at = excluded.last_archived_at,
      last_seen_import_id = excluded.last_seen_import_id
  `).run(
    input.relativePath,
    input.sessionId ?? null,
    input.kind,
    hash,
    content.byteLength,
    compressed.byteLength,
    Math.round(stat.mtimeMs),
    compressed,
    input.archivedAt,
    input.archivedAt,
    input.importId
  );
  return state;
}

async function openDatabase(filePath: string, readOnly = false): Promise<DatabaseSync> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    return new DatabaseSync(filePath, { readOnly, timeout: 10_000 });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`SQLite history archives require a Node.js build with node:sqlite support: ${detail}`);
  }
}

function configureWritableDatabase(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA user_version = ${schemaVersion};
  `);
}

function createSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      imported_at TEXT NOT NULL,
      codex_home TEXT NOT NULL,
      timezone TEXT NOT NULL,
      source_session_count INTEGER NOT NULL,
      archived_session_count INTEGER NOT NULL DEFAULT 0,
      source_file_count INTEGER NOT NULL DEFAULT 0,
      added_files INTEGER NOT NULL DEFAULT 0,
      updated_files INTEGER NOT NULL DEFAULT 0,
      unchanged_files INTEGER NOT NULL DEFAULT 0,
      original_bytes INTEGER NOT NULL DEFAULT 0,
      compressed_bytes INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS source_files (
      relative_path TEXT PRIMARY KEY,
      session_id TEXT,
      kind TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      original_bytes INTEGER NOT NULL,
      compressed_bytes INTEGER NOT NULL,
      source_mtime_ms INTEGER NOT NULL,
      content_gzip BLOB NOT NULL,
      first_archived_at TEXT NOT NULL,
      last_archived_at TEXT NOT NULL,
      last_seen_import_id INTEGER NOT NULL REFERENCES imports(id)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      source_relative_path TEXT NOT NULL REFERENCES source_files(relative_path),
      started_at TEXT NOT NULL,
      ended_at TEXT,
      local_date TEXT NOT NULL,
      local_hour INTEGER NOT NULL,
      cwd TEXT,
      cwd_name TEXT,
      cli_version TEXT,
      model_provider TEXT,
      thread_source TEXT,
      parent_thread_id TEXT,
      agent_path TEXT,
      json_errors INTEGER NOT NULL,
      duplicate_messages_skipped INTEGER NOT NULL,
      injected_context_messages_skipped INTEGER NOT NULL,
      user_prompt_count INTEGER NOT NULL,
      assistant_message_count INTEGER NOT NULL,
      exec_command_count INTEGER NOT NULL,
      verification_command_count INTEGER NOT NULL,
      failed_command_count INTEGER NOT NULL,
      failed_verification_count INTEGER NOT NULL,
      unresolved_failed_verification_count INTEGER NOT NULL,
      had_edits INTEGER NOT NULL,
      had_verification_after_edit INTEGER NOT NULL,
      frustration_score REAL NOT NULL,
      mistake_score REAL NOT NULL,
      quality_score REAL NOT NULL,
      quality_label TEXT NOT NULL,
      topics_json TEXT NOT NULL,
      first_archived_at TEXT NOT NULL,
      last_archived_at TEXT NOT NULL,
      last_seen_import_id INTEGER NOT NULL REFERENCES imports(id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      event_order INTEGER NOT NULL,
      timestamp TEXT,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      source TEXT NOT NULL,
      text TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      event_order INTEGER NOT NULL,
      timestamp TEXT,
      turn_id TEXT,
      command TEXT NOT NULL,
      exit_code INTEGER,
      verification_kind TEXT
    );

    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      event_order INTEGER NOT NULL,
      timestamp TEXT,
      call_id TEXT,
      turn_id TEXT,
      name TEXT NOT NULL,
      input TEXT,
      ok INTEGER
    );

    CREATE TABLE IF NOT EXISTS turns (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      event_order INTEGER NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      status TEXT NOT NULL,
      model TEXT,
      reasoning_effort TEXT,
      duration_ms INTEGER,
      time_to_first_token_ms INTEGER,
      input_tokens INTEGER,
      cached_input_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_output_tokens INTEGER,
      total_tokens INTEGER,
      primary_limit_increase REAL,
      secondary_limit_increase REAL,
      followup_correction_score REAL NOT NULL,
      followup_positive INTEGER NOT NULL,
      PRIMARY KEY(session_id, turn_id)
    );

    CREATE TABLE IF NOT EXISTS rate_limit_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      event_order INTEGER NOT NULL,
      timestamp TEXT,
      turn_id TEXT,
      model TEXT,
      reasoning_effort TEXT,
      total_input_tokens INTEGER,
      total_cached_input_tokens INTEGER,
      total_output_tokens INTEGER,
      total_reasoning_output_tokens INTEGER,
      total_tokens INTEGER,
      primary_used_percent REAL,
      primary_window_minutes INTEGER,
      primary_resets_at INTEGER,
      secondary_used_percent REAL,
      secondary_window_minutes INTEGER,
      secondary_resets_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_local_date ON sessions(local_date);
    CREATE INDEX IF NOT EXISTS idx_messages_session_order ON messages(session_id, event_order);
    CREATE INDEX IF NOT EXISTS idx_messages_role ON messages(role);
    CREATE INDEX IF NOT EXISTS idx_commands_session_order ON commands(session_id, event_order);
    CREATE INDEX IF NOT EXISTS idx_turns_model_effort ON turns(model, reasoning_effort);
    CREATE INDEX IF NOT EXISTS idx_turns_started_at ON turns(started_at);
    CREATE INDEX IF NOT EXISTS idx_rate_limits_session_order ON rate_limit_snapshots(session_id, event_order);

    DROP VIEW IF EXISTS model_turn_summary;
    CREATE VIEW model_turn_summary AS
      SELECT
        model,
        reasoning_effort,
        COUNT(*) AS turns,
        SUM(status = 'completed') AS completed_turns,
        SUM(status = 'aborted') AS aborted_turns,
        ROUND(AVG(duration_ms) / 1000.0, 1) AS average_seconds,
        ROUND(AVG(total_tokens), 0) AS average_tokens,
        ROUND(SUM(primary_limit_increase), 2) AS summed_thread_local_primary_observation,
        ROUND(AVG(followup_correction_score), 2) AS average_followup_correction
      FROM turns
      WHERE model IS NOT NULL
      GROUP BY model, reasoning_effort;

    CREATE VIEW IF NOT EXISTS daily_session_summary AS
      SELECT
        local_date,
        COUNT(*) AS sessions,
        SUM(user_prompt_count) AS user_prompts,
        ROUND(AVG(quality_score), 1) AS average_quality,
        SUM(frustration_score >= 3) AS frustrated_sessions,
        SUM(had_edits AND NOT had_verification_after_edit) AS edits_missing_verification
      FROM sessions
      GROUP BY local_date;
  `);
  ensureColumn(db, "sessions", "thread_source", "TEXT");
  ensureColumn(db, "sessions", "parent_thread_id", "TEXT");
  ensureColumn(db, "sessions", "agent_path", "TEXT");
}

function ensureColumn(db: DatabaseSync, table: string, column: string, declaration: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>;
  if (columns.some((item) => item.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
}

function relativeArchivePath(codexHome: string, sourcePath: string): string {
  const relative = path.relative(codexHome, path.resolve(sourcePath));
  if (!relative || relative === "." || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Codex source file is outside the configured home: ${sourcePath}`);
  }
  return relative.split(path.sep).join("/");
}

function safeRestorePath(outDir: string, relativePath: string): string {
  if (!relativePath || relativePath.includes("\0")) throw new Error("Invalid empty archive path");
  const normalized = relativePath.split("/").join(path.sep);
  const destination = path.resolve(outDir, normalized);
  const prefix = outDir.endsWith(path.sep) ? outDir : `${outDir}${path.sep}`;
  if (destination !== outDir && !destination.startsWith(prefix)) {
    throw new Error(`Archive path escapes restore directory: ${relativePath}`);
  }
  return destination;
}

async function assertNoSymlinkParents(outDir: string, destination: string): Promise<void> {
  const relativeParent = path.relative(outDir, path.dirname(destination));
  let current = outDir;
  for (const segment of relativeParent.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw new Error(`Restore path contains a symlink: ${current}`);
      if (!stat.isDirectory()) throw new Error(`Restore parent is not a directory: ${current}`);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
  }
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function rowOfNumbers(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, Number(item ?? 0)]));
}

function numberField(value: unknown, key: string): number {
  if (!value || typeof value !== "object") return 0;
  return Number((value as Record<string, SQLInputValue>)[key] ?? 0);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
