import { completedCommand } from "./completedCommand.ts";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  CodexCommandEvent,
  CodexFileChangeEvent,
  CodexHookEvent,
  CodexSessionEvidence,
  CodexSessionMeta,
  CodexSessionTargetConfig,
  CodexTextEvent,
  CodexToolCallEvent,
  LearningConfig,
  SessionAgent,
  SessionAgentChoice
} from "../core/types.ts";
import { loadMemoryContext } from "../learning/memory.ts";
import { findClaudeSessionById, findLatestClaudeSession, parseClaudeSessionFile, resolveClaudeHome } from "./claudeSession.ts";
import {
  commandSample,
  emptyParseState,
  isRecord,
  maxSampleChars,
  numberValue,
  pushBounded,
  pushTextBounded,
  redact,
  sample,
  stringValue,
  type ParseState
} from "./sessionShared.ts";

interface CaptureCodexSessionInput {
  target: CodexSessionTargetConfig;
  learning: LearningConfig;
  hookEventName?: string;
  hookPayload?: unknown;
}

interface SessionFileCandidate {
  path: string;
  mtimeMs: number;
  meta?: CodexSessionMeta;
}

const defaultMaxEvents = 600;
const maxSessionFiles = 1_500;
const ignoredSessionDirs = new Set([".git", "node_modules", "cache", "tmp"]);

export async function captureCodexSessionTarget(input: CaptureCodexSessionInput): Promise<CodexSessionEvidence> {
  const started = Date.now();
  const hookEvent = normalizeHookEvent(input.hookEventName, input.hookPayload);
  const codexHome = path.resolve(
    input.target.codexHome ?? hookEvent.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex")
  );
  const requestedCwd = hookEvent.cwd ?? input.target.cwd ?? ".";
  const cwd = path.resolve(requestedCwd);
  const sessionId = input.target.sessionId ?? hookEvent.sessionId;
  const threadId = input.target.threadId ?? hookEvent.threadId;
  const maxEvents = input.target.maxEvents ?? defaultMaxEvents;
  const claudeHome = resolveClaudeHome(input.target.claudeHome);
  const { agent, selected } = await selectAgentSession({
    agent: input.target.agent ?? "auto",
    codexHome,
    claudeHome,
    cwd,
    id: sessionId ?? threadId
  });
  const parsed = !selected
    ? emptyParseState()
    : agent === "claude"
      ? await parseClaudeSessionFile(selected.path, maxEvents)
      : await parseSessionFile(selected.path, maxEvents);
  const sessionMeta = selected?.meta ?? (selected && agent === "codex" ? await readSessionMeta(selected.path) : undefined);
  const memory = await loadMemoryContext(input.learning, cwd);

  return {
    targetId: input.target.id,
    agent,
    codexHome,
    claudeHome: agent === "claude" || input.target.agent !== "codex" ? claudeHome : undefined,
    cwd: sessionMeta?.cwd ? path.resolve(sessionMeta.cwd) : cwd,
    sessionId: sessionId ?? sessionMeta?.id,
    threadId,
    sourcePath: selected?.path,
    sourceFound: Boolean(selected),
    hookEvent: hasHookEvent(hookEvent) ? stripCodexHome(hookEvent) : undefined,
    sessionMeta,
    userPrompts: parsed.userPrompts,
    assistantMessages: parsed.assistantMessages,
    plans: parsed.plans,
    commands: parsed.commands,
    toolCalls: parsed.toolCalls,
    fileChanges: parsed.fileChanges,
    hookPrompts: parsed.hookPrompts,
    activeStandards: memory.entries.map((entry) => entry.text).slice(0, 40),
    truncated: parsed.truncated,
    durationMs: Date.now() - started
  };
}

/**
 * Pick the session to review. `codex` and `claude` look only at that agent;
 * `auto` takes the session that matches the id, else whichever agent's
 * session for this folder was written most recently, else (as before Claude
 * Code support) the latest Codex session.
 */
async function selectAgentSession(options: {
  agent: SessionAgentChoice;
  codexHome: string;
  claudeHome: string;
  cwd: string;
  id?: string;
}): Promise<{ agent: SessionAgent; selected?: SessionFileCandidate }> {
  const { agent, codexHome, claudeHome, cwd, id } = options;
  if (agent === "claude") {
    const selected = id ? await findClaudeSessionById(claudeHome, id) : await findLatestClaudeSession(claudeHome, cwd);
    return { agent: "claude", selected };
  }

  const codexCandidates = await findSessionFileCandidates(codexHome);
  if (agent === "codex") {
    if (id) return { agent: "codex", selected: matchCodexById(codexCandidates, id) };
    return { agent: "codex", selected: matchCodexByCwd(codexCandidates, cwd) ?? codexCandidates[0] };
  }

  if (id) {
    const codexById = matchCodexById(codexCandidates, id);
    if (codexById) return { agent: "codex", selected: codexById };
    const claudeById = await findClaudeSessionById(claudeHome, id);
    if (claudeById) return { agent: "claude", selected: claudeById };
    return { agent: "codex" };
  }
  const codexByCwd = matchCodexByCwd(codexCandidates, cwd);
  const claudeByCwd = await findLatestClaudeSession(claudeHome, cwd);
  if (claudeByCwd && (!codexByCwd || claudeByCwd.mtimeMs > codexByCwd.mtimeMs)) {
    return { agent: "claude", selected: claudeByCwd };
  }
  return { agent: "codex", selected: codexByCwd ?? codexCandidates[0] };
}

async function findSessionFileCandidates(codexHome: string): Promise<SessionFileCandidate[]> {
  const sessionsDir = path.join(codexHome, "sessions");
  const files: string[] = [];
  await walkSessionFiles(sessionsDir, files).catch(() => undefined);

  const candidates: SessionFileCandidate[] = [];
  for (const filePath of files.slice(-maxSessionFiles)) {
    try {
      const stat = await fs.stat(filePath);
      candidates.push({
        path: filePath,
        mtimeMs: stat.mtimeMs,
        meta: await readSessionMeta(filePath)
      });
    } catch {
      // Ignore unreadable or disappearing session files.
    }
  }

  return candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

async function walkSessionFiles(dirPath: string, files: string[]): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const absolutePath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredSessionDirs.has(entry.name)) {
        await walkSessionFiles(absolutePath, files);
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.startsWith("rollout-")) {
      files.push(absolutePath);
    }
  }
}

function matchCodexById(candidates: SessionFileCandidate[], id: string | undefined): SessionFileCandidate | undefined {
  if (!id) return undefined;
  return candidates.find((candidate) => candidate.meta?.id === id) ??
    candidates.find((candidate) => !candidate.meta?.id && path.basename(candidate.path).endsWith(`-${id}.jsonl`));
}

function matchCodexByCwd(candidates: SessionFileCandidate[], cwd: string): SessionFileCandidate | undefined {
  return candidates.find((candidate) => candidate.meta?.cwd ? path.resolve(candidate.meta.cwd) === cwd : false);
}

async function readSessionMeta(filePath: string): Promise<CodexSessionMeta | undefined> {
  try {
    const handle = await fs.open(filePath, "r");
    try {
      // The first line holds the meta and the base instructions (18 to 22 KB
      // in 2026); read until its end, at most 1 MB.
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const buffer = Buffer.alloc(65_536);
        const result = await handle.read(buffer, 0, buffer.length, size);
        if (result.bytesRead === 0) break;
        const chunk = buffer.subarray(0, result.bytesRead);
        const end = chunk.indexOf(0x0a);
        chunks.push(end >= 0 ? chunk.subarray(0, end) : chunk);
        size += result.bytesRead;
        if (end >= 0 || size >= 1_048_576) break;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      const record = isRecord(parsed) ? parsed : {};
      if (record.type !== "session_meta") return undefined;
      return normalizeSessionMeta(record.payload);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function parseSessionFile(filePath: string, maxEvents: number): Promise<ParseState> {
  const text = await fs.readFile(filePath, "utf8");
  const lines = text.split("\n").filter(Boolean);
  const state = emptyParseState();
  const pendingToolCalls = new Map<string, CodexToolCallEvent>();
  const pendingCommands = new Map<string, CodexCommandEvent>();
  const pendingPtyCommands = new Map<string, CodexCommandEvent>();
  const pendingStdinPolls = new Map<string, string>();
  const nestedCalls = new Map<string, { command?: CodexCommandEvent; sessionId?: string }>();

  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      state.truncated = true;
      continue;
    }
    const record = isRecord(entry) ? entry : {};
    const timestamp = stringValue(record.timestamp);
    const type = stringValue(record.type);
    const payload = isRecord(record.payload) ? record.payload : {};

    if (type === "response_item") {
      parseResponseItem(
        payload,
        timestamp,
        state,
        pendingToolCalls,
        pendingCommands,
        pendingPtyCommands,
        pendingStdinPolls,
        nestedCalls,
        maxEvents
      );
    } else if (type === "event_msg") {
      if (payload.type === "item_completed") {
        const command = completedCommand(payload.item, timestamp);
        if (command) {
          const id = isRecord(payload.item) && stringValue(payload.item.id);
          // Unified exec assigns an execution ID distinct from the JS call ID.
          // Retire one unambiguous in-flight wrapper before its output arrives.
          // A completed result is never a candidate, even for identical reruns.
          if (!id || (!pendingCommands.has(id) && !nestedCalls.has(id))) {
            const matches = (c?: CodexCommandEvent) => c !== undefined && c.exitCode === undefined &&
              (!c.cwd || c.cwd === command.cwd) && redact(c.command) === command.command &&
              Math.abs(Date.parse(c.timestamp ?? "") - Date.parse(command.timestamp!)) < 1000;
            const wrappers = [...nestedCalls].filter(([, call]) => matches(call.command));
            const sessions = [...pendingPtyCommands].filter(([, pending]) => matches(pending));
            const placeholders = state.commands.filter(c => !c.cwd && matches(c));
            if (wrappers.length + sessions.length + placeholders.length === 1) {
              if (wrappers.length) nestedCalls.delete(wrappers[0][0]);
              else if (sessions.length) pendingPtyCommands.delete(sessions[0][0]);
              else state.commands.splice(state.commands.indexOf(placeholders[0]), 1);
            }
          } else {
            pendingCommands.delete(id);
            nestedCalls.delete(id);
          }
          pushBounded(state.commands, command, maxEvents, state);
        }
      } else parseEventMessage(payload, timestamp, state, maxEvents);
    }
  }

  for (const command of pendingCommands.values()) {
    pushBounded(state.commands, command, maxEvents, state);
  }
  for (const command of pendingPtyCommands.values()) {
    pushBounded(state.commands, command, maxEvents, state);
  }

  return state;
}

function parseResponseItem(
  payload: Record<string, unknown>,
  timestamp: string | undefined,
  state: ParseState,
  pendingToolCalls: Map<string, CodexToolCallEvent>,
  pendingCommands: Map<string, CodexCommandEvent>,
  pendingPtyCommands: Map<string, CodexCommandEvent>,
  pendingStdinPolls: Map<string, string>,
  nestedCalls: Map<string, { command?: CodexCommandEvent; sessionId?: string }>,
  maxEvents: number
): void {
  const itemType = stringValue(payload.type);
  // Keep the receipt, never the child transcript or review body. A launch
  // alone, progress message or result from a different child is insufficient.
  if (itemType === "agent_message") {
    const author = stringValue(payload.author);
    const recipient = stringValue(payload.recipient);
    if (!author || !recipient || !author.startsWith(recipient + "/")) return;
    const message = extractMessageText(payload) ?? "";
    const body = message.split(/\nPayload:\s*/)[1]?.trim();
    if (!/^Message Type: FINAL_ANSWER\b/.test(message) || !body ||
        /\b(?:unable to|could not|couldn't|did not|didn't|cannot)\s+(?:complete|review|verify|audit|inspect)\b/i.test(body)) return;
    const task = author.slice(recipient.length + 1);
    const launch = [...state.toolCalls].reverse().find((call) => {
      if (call.name !== "spawn_agent" || !call.argumentsSample) return false;
      try {
        const args = JSON.parse(call.argumentsSample);
        if (args.task_name !== task) return false;
        // Some clients encrypt the brief. Use the role and returned report
        // together in that case, without opening any other session.
        return /\b(?:review|audit|qa|challenge|independently)\b/i.test(args.message) ||
          (/review|audit/i.test(task) && /\b(?:reviewed|findings?|defects?|issues?|gaps?|reproduced)\b/i.test(body));
      } catch {
        return false;
      }
    });
    if (launch?.ok && launch.timestamp) pushBounded(state.toolCalls, {
      name: "independent_review_returned", timestamp, ok: true, reviewStartedAt: launch.timestamp
    }, maxEvents, state);
    return;
  }
  if (itemType === "message") {
    const text = extractMessageText(payload);
    if (!text) return;
    const role = stringValue(payload.role);
    const phase = stringValue(payload.phase);
    if (role === "user") {
      const userText = normalizeUserPrompt(text);
      if (userText) pushTextBounded(state.userPrompts, { timestamp, text: userText, phase }, maxEvents, state);
    } else if (role === "assistant") {
      pushTextBounded(state.assistantMessages, { timestamp, text, phase }, maxEvents, state);
    }
    return;
  }

  if (itemType === "function_call" || itemType === "custom_tool_call") {
    const callId = stringValue(payload.call_id) ?? stringValue(payload.id);
    const name = stringValue(payload.name) ?? "tool";
    const args = stringValue(payload.arguments) ?? stringValue(payload.input);
    const toolCall: CodexToolCallEvent = {
      timestamp,
      name,
      argumentsSample: args ? redact(sample(args)) : undefined
    };
    if (callId) pendingToolCalls.set(callId, toolCall);
    pushBounded(state.toolCalls, toolCall, maxEvents, state);

    if (name === "exec_command" && args && callId) {
      const command = parseExecCommandArguments(args, timestamp);
      if (command) pendingCommands.set(callId, command);
    }
    if (name === "exec" && args) {
      const direct = parseDirectNestedCall(args, timestamp);
      if (direct && callId) nestedCalls.set(callId, direct);
      else for (const command of extractNestedExecCommands(args, timestamp)) {
        pushBounded(state.commands, command, maxEvents, state);
      }
    }
    if (name === "write_stdin" && args && callId) {
      const sessionId = parseWriteStdinSessionId(args);
      if (sessionId) pendingStdinPolls.set(callId, sessionId);
    }
    return;
  }

  if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
    const callId = stringValue(payload.call_id);
    const output = stringifyOutput(payload.output);
    if (!callId) return;

    const toolCall = pendingToolCalls.get(callId);
    if (toolCall) {
      toolCall.ok = !/process exited with code [1-9]/i.test(output ?? "");
      toolCall.outputSample = output ? redact(sample(output)) : undefined;
    }

    const nested = nestedCalls.get(callId);
    if (nested) {
      const result = parseDirectNestedResult(payload.output);
      const command = nested.command ?? (nested.sessionId ? pendingPtyCommands.get(nested.sessionId) : undefined);
      if (command) {
        if (result && typeof result.output === "string") command.outputSample = commandSample(result.output);
        const exit = result && numberValue(result.exit_code);
        const session = result && numberStringValue(result.session_id);
        if (exit !== undefined && timestamp && !Number.isNaN(Date.parse(timestamp))) {
          command.exitCode = exit;
          command.completedAt = timestamp;
          command.status = exit === 0 ? "completed" : "failed";
          if (nested.sessionId) pendingPtyCommands.delete(nested.sessionId);
          pushBounded(state.commands, command, maxEvents, state);
        } else if (session && (!nested.sessionId || nested.sessionId === session)) {
          pendingPtyCommands.set(session, command);
        } else if (nested.command && !rejectedBeforeStart(payload.output)) {
          pushBounded(state.commands, command, maxEvents, state);
        }
      }
      nestedCalls.delete(callId);
    }

    const polledSessionId = pendingStdinPolls.get(callId);
    if (polledSessionId) {
      const command = pendingPtyCommands.get(polledSessionId);
      if (command) {
        if (output) command.outputSample = commandSample(output);
        command.exitCode = extractExitCode(output);
        if (command.exitCode !== undefined) command.completedAt = timestamp;
        command.status = command.exitCode === undefined ? undefined : command.exitCode === 0 ? "completed" : "failed";
        if (command.exitCode !== undefined) {
          pushBounded(state.commands, command, maxEvents, state);
          pendingPtyCommands.delete(polledSessionId);
        }
      }
      pendingStdinPolls.delete(callId);
    }

    const command = pendingCommands.get(callId);
    if (command) {
      if (output) command.outputSample = commandSample(output);
      command.exitCode = extractExitCode(output);
      if (command.exitCode !== undefined) command.completedAt = timestamp;
      command.status = command.exitCode === undefined ? undefined : command.exitCode === 0 ? "completed" : "failed";
      const ptySessionId = extractProcessSessionId(output);
      if (ptySessionId && command.exitCode === undefined) {
        pendingPtyCommands.set(ptySessionId, command);
        pendingCommands.delete(callId);
        return;
      }
      pushBounded(state.commands, command, maxEvents, state);
      pendingCommands.delete(callId);
    }
    return;
  }

  if (itemType === "file_change" || itemType === "fileChange") {
    pushBounded(state.fileChanges, parseFileChange(payload, timestamp), maxEvents, state);
  }
}

function parseEventMessage(
  payload: Record<string, unknown>,
  timestamp: string | undefined,
  state: ParseState,
  maxEvents: number
): void {
  const type = stringValue(payload.type);
  if (type === "user_message") {
    const text = stringValue(payload.message);
    if (text) pushTextBounded(state.userPrompts, { timestamp, text: redact(text) ?? text }, maxEvents, state);
    return;
  }
  if (type === "agent_message") {
    const text = stringValue(payload.message);
    if (text) {
      pushTextBounded(
        state.assistantMessages,
        { timestamp, text: redact(text) ?? text, phase: stringValue(payload.phase) },
        maxEvents,
        state
      );
    }
    return;
  }
  if (type === "plan_update") {
    const text = JSON.stringify(payload.plan ?? payload).slice(0, maxSampleChars);
    pushBounded(state.plans, { timestamp, text: redact(text) ?? text }, maxEvents, state);
    return;
  }
  if (type === "hook_started" || type === "hook_completed") {
    const text = JSON.stringify(payload).slice(0, maxSampleChars);
    pushBounded(state.hookPrompts, { timestamp, text: redact(text) ?? text }, maxEvents, state);
    return;
  }
  if (type === "exec_command_end") {
    const command = stringValue(payload.command) ?? stringValue(payload.cmd);
    if (!command) return;
    pushBounded(
      state.commands,
      {
        timestamp,
        command,
        cwd: stringValue(payload.cwd) ?? stringValue(payload.working_directory),
        status: "completed",
        exitCode: numberValue(payload.exit_code),
        durationMs: numberValue(payload.duration_ms),
        outputSample: stringValue(payload.aggregated_output)
          ? commandSample(stringValue(payload.aggregated_output))
          : undefined
      },
      maxEvents,
      state
    );
    return;
  }
  if (type === "patch_apply_end") {
    pushBounded(
      state.toolCalls,
      {
        timestamp,
        name: "apply_patch",
        ok: payload.success !== false,
        argumentsSample: stringValue(payload.call_id)
      },
      maxEvents,
      state
    );
  }
}

function parseExecCommandArguments(args: string, timestamp: string | undefined): CodexCommandEvent | undefined {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (!isRecord(parsed)) return undefined;
    const command = stringValue(parsed.cmd);
    if (!command) return undefined;
    return {
      timestamp,
      command,
      cwd: stringValue(parsed.workdir)
    };
  } catch {
    return undefined;
  }
}

// Only the entire script may be a single direct call with static literal values.
// Never evaluate transcript JavaScript or infer the result of a helper.
function parseDirectNestedCall(input: string, timestamp: string | undefined): { command?: CodexCommandEvent; sessionId?: string } | undefined {
  const match = input.trim().match(/^text\(await tools\.(exec_command|write_stdin)\(\{([\s\S]*)\}\)\);?$/);
  if (!match) return undefined;
  const fields: Record<string, unknown> = {};
  const field = /\s*(?:"([a-z_]+)"|([a-z_]+))\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|-?\d+|true|false|null)\s*(,|$)/gy;
  const body = match[2];
  let position = 0;
  while (position < body.length) {
    field.lastIndex = position;
    const part = field.exec(body);
    if (!part) return undefined;
    const key = part[1] ?? part[2];
    if (key in fields) return undefined;
    const raw = part[3];
    try {
      if (raw.startsWith("'") || raw.startsWith("`")) {
        const body = raw.slice(1, -1);
        if (raw.startsWith("`") && body.includes("${")) return undefined;
        // Reject unsupported escapes rather than guessing what JS would run.
        if (/\\(?![\\'"`nrt])/.test(body)) return undefined;
        fields[key] = body.replace(/\\([\\'"`nrt])/g, (_, c: string) =>
          c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c);
      } else {
        fields[key] = JSON.parse(raw);
      }
    } catch { return undefined; }
    position = field.lastIndex;
    if (part[4] === "," && !body.slice(position).trim()) return undefined;
  }
  if (match[1] === "exec_command" && typeof fields.cmd === "string") {
    return { command: { timestamp, command: fields.cmd, cwd: stringValue(fields.workdir) } };
  }
  if (match[1] === "write_stdin" && fields.chars === "" && typeof fields.session_id === "number") {
    return { sessionId: String(fields.session_id) };
  }
  return undefined;
}

// Keep the attempted call in the tool log, but a rejected process made
// no edits and ran no checks. Ordinary nonzero exits can still edit files.
function rejectedBeforeStart(output: unknown): boolean {
  if (!Array.isArray(output) || output.length !== 2) return false;
  const [header, error] = output;
  return isRecord(header) && header.type === "input_text" && typeof header.text === "string" &&
    header.text.startsWith("Script failed\n") && isRecord(error) && error.type === "input_text" &&
    typeof error.text === "string" && /^Script error:\nexec_command failed: CreateProcess \{ message: "?Rejected\(/.test(error.text);
}

function parseDirectNestedResult(output: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(output) || output.length !== 2) return undefined;
  const [header, result] = output;
  if (!isRecord(header) || header.type !== "input_text" || typeof header.text !== "string" ||
      !/^Script completed\nWall time [^\n]+\nOutput:\n$/.test(header.text) ||
      !isRecord(result) || result.type !== "input_text" || typeof result.text !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(result.text);
    if (!isRecord(parsed) || typeof parsed.output !== "string") return undefined;
    const exit = numberValue(parsed.exit_code);
    const session = numberValue(parsed.session_id);
    if ((exit === undefined) === (session === undefined)) return undefined;
    if ((exit !== undefined && !Number.isInteger(exit)) || (session !== undefined && !Number.isInteger(session))) return undefined;
    return parsed;
  } catch { return undefined; }
}

function extractNestedExecCommands(input: string, timestamp: string | undefined): CodexCommandEvent[] {
  const commands: CodexCommandEvent[] = [];
  const pattern = /\bcmd\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g;
  for (const match of input.matchAll(pattern)) {
    const command = decodeStaticJsString(match[1]);
    if (command) commands.push({ timestamp, command });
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
  const body = literal.slice(1, -1);
  if (literal.startsWith("`") && body.includes("${")) return undefined;
  return body
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\([\\'"`])/g, "$1");
}

function parseWriteStdinSessionId(args: string): string | undefined {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (!isRecord(parsed)) return undefined;
    return stringValue(parsed.session_id) ?? numberStringValue(parsed.session_id);
  } catch {
    return undefined;
  }
}

function parseFileChange(payload: Record<string, unknown>, timestamp: string | undefined): CodexFileChangeEvent {
  const pathValue = stringValue(payload.path) ?? stringValue(payload.absolute_file_path);
  const kind = stringValue(payload.kind) ?? stringValue(payload.change_type) ?? stringValue(payload.status);
  return {
    timestamp,
    path: pathValue,
    kind,
    status: stringValue(payload.status),
    summary: redact(sample(JSON.stringify(payload)))
  };
}

function normalizeSessionMeta(value: unknown): CodexSessionMeta | undefined {
  if (!isRecord(value)) return undefined;
  return {
    id: stringValue(value.id),
    timestamp: stringValue(value.timestamp),
    cwd: stringValue(value.cwd),
    originator: stringValue(value.originator),
    cliVersion: stringValue(value.cli_version) ?? stringValue(value.cliVersion),
    source: stringValue(value.source),
    threadSource: stringValue(value.thread_source) ?? stringValue(value.threadSource),
    modelProvider: stringValue(value.model_provider) ?? stringValue(value.modelProvider)
  };
}

function normalizeHookEvent(eventName: string | undefined, payload: unknown): CodexHookEvent & { codexHome?: string } {
  const record = isRecord(payload) ? payload : {};
  return {
    eventName: eventName ?? findStringDeep(record, ["eventName", "event_name", "hookEventName", "hook_event_name"]),
    sessionId: findStringDeep(record, ["sessionId", "session_id", "session"]),
    threadId: findStringDeep(record, ["threadId", "thread_id"]),
    turnId: findStringDeep(record, ["turnId", "turn_id"]),
    cwd: findStringDeep(record, ["cwd", "workingDirectory", "working_directory", "workspaceRoot", "workspace_root"]),
    prompt: findStringDeep(record, ["prompt", "userPrompt", "user_prompt", "message"]),
    toolName: findStringDeep(record, ["toolName", "tool_name", "name"]),
    stoppedReason: findStringDeep(record, ["stoppedReason", "stopped_reason", "reason"]),
    codexHome: findStringDeep(record, ["codexHome", "codex_home"])
  };
}

function stripCodexHome(event: CodexHookEvent & { codexHome?: string }): CodexHookEvent {
  const { codexHome: _codexHome, ...publicEvent } = event;
  return publicEvent;
}

function hasHookEvent(event: CodexHookEvent): boolean {
  return Boolean(event.eventName || event.sessionId || event.threadId || event.turnId || event.cwd || event.prompt);
}

function extractMessageText(payload: Record<string, unknown>): string | undefined {
  const content = payload.content;
  if (typeof content === "string") return redact(content);
  if (!Array.isArray(content)) return undefined;

  const text = content
    .map((item) => {
      if (!isRecord(item)) return undefined;
      return stringValue(item.text) ?? stringValue(item.content);
    })
    .filter((value): value is string => Boolean(value))
    .join("\n");
  return text ? redact(text) : undefined;
}

function normalizeUserPrompt(text: string): string | undefined {
  const marker = text.match(/\bUser request:\s*/i);
  if (marker?.index !== undefined) {
    const request = text.slice(marker.index + marker[0].length).trim();
    if (request) return request;
  }
  const lower = text.toLowerCase();
  const injectedSignals = [
    "<hook_prompt",
    "# agents.md instructions",
    "<environment_context>",
    "<permissions instructions>",
    "<skills_instructions>",
    "<recommended_plugins>",
    "<apps_instructions>",
    "<skill>",
    "<multi_agent_mode>"
  ];
  return injectedSignals.some((signal) => lower.includes(signal)) ? undefined : text;
}

function extractExitCode(output: string | undefined): number | undefined {
  if (!output) return undefined;
  const match = output.match(/process exited with code (-?\d+)/i);
  return match ? Number(match[1]) : undefined;
}

function extractProcessSessionId(output: string | undefined): string | undefined {
  if (!output) return undefined;
  return output.match(/process running with session ID\s+([^\s]+)/i)?.[1];
}

function findStringDeep(value: unknown, keys: string[], depth = 0): string | undefined {
  if (depth > 4 || !isRecord(value)) return undefined;
  for (const key of keys) {
    const found = stringValue(value[key]);
    if (found) return found;
  }
  for (const nested of Object.values(value)) {
    const found = findStringDeep(nested, keys, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function stringifyOutput(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function numberStringValue(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}
