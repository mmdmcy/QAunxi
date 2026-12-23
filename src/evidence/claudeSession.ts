import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CodexCommandEvent, CodexFileChangeEvent, CodexSessionMeta, CodexToolCallEvent } from "../core/types.ts";
import {
  commandSample,
  emptyParseState,
  isRecord,
  pushBounded,
  pushTextBounded,
  redact,
  sample,
  stringValue,
  type ParseState
} from "./sessionShared.ts";

/**
 * Claude Code keeps one JSONL transcript per session under
 * <claude home>/projects/<folder slug>/<session id>.jsonl, with subagent
 * transcripts in <session id>/subagents/. QAunxi only reads these files.
 */

export interface ClaudeSessionCandidate {
  path: string;
  mtimeMs: number;
  meta?: CodexSessionMeta;
}

const headChunkBytes = 65_536;
const maxHeadBytes = 1_048_576;
const shortenedSlugLength = 200;
const commandTools = new Set(["Bash", "PowerShell"]);
const editTools = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const planTools = new Set(["TodoWrite", "ExitPlanMode"]);
const ignoredUserTextPrefixes = [
  "<local-command-",
  "<bash-input>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<task-notification>",
  "<user-prompt-submit-hook>",
  "[Request interrupted",
  "Caveat:",
  "Base directory for this skill"
];

export function resolveClaudeHome(configured?: string): string {
  return path.resolve(configured ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"));
}

/** The folder name Claude Code uses for a working directory. */
export function claudeProjectSlug(cwd: string): string {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * The newest top-level Claude Code session started in `cwd`. Folder names
 * can collide (`a-b` and `a/b` share one), so the cwd each session records
 * decides. Very long paths get a shortened folder name with a suffix, so
 * folders that start with the shortened name are searched as well.
 */
export async function findLatestClaudeSession(claudeHome: string, cwd: string): Promise<ClaudeSessionCandidate | undefined> {
  const projectsDir = path.join(claudeHome, "projects");
  const resolvedCwd = path.resolve(cwd);
  const slug = claudeProjectSlug(resolvedCwd);
  const dirs = [path.join(projectsDir, slug)];
  if (slug.length > shortenedSlugLength) {
    const prefix = slug.slice(0, shortenedSlugLength);
    dirs.push(...(await listProjectDirs(projectsDir)).filter((dir) => path.basename(dir).startsWith(prefix) && path.basename(dir) !== slug));
  }
  const candidates = (await Promise.all(dirs.map(listSessionFiles))).flat().sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const candidate of candidates) {
    const meta = await readClaudeSessionMeta(candidate.path);
    const matches = meta?.cwd ? path.resolve(meta.cwd) === resolvedCwd : path.basename(path.dirname(candidate.path)) === slug;
    if (matches) return { ...candidate, meta };
  }
  return undefined;
}

/** A top-level Claude Code session by its id, in any project folder. */
export async function findClaudeSessionById(claudeHome: string, sessionId: string): Promise<ClaudeSessionCandidate | undefined> {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  for (const projectDir of await listProjectDirs(path.join(claudeHome, "projects"))) {
    const filePath = path.join(projectDir, `${sessionId}.jsonl`);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) return { path: filePath, mtimeMs: stat.mtimeMs, meta: await readClaudeSessionMeta(filePath) };
    } catch {
      // Not in this project folder.
    }
  }
  return undefined;
}

/** Session id, start time, folder and version from the first records of a transcript. */
export async function readClaudeSessionMeta(filePath: string): Promise<CodexSessionMeta | undefined> {
  const meta: CodexSessionMeta = { originator: "claude-code" };
  try {
    const handle = await fs.open(filePath, "r");
    try {
      // The first record with a cwd usually sits in the first few kilobytes; read in chunks until it appears.
      let head = Buffer.alloc(0);
      let offset = 0;
      while (offset < maxHeadBytes) {
        const chunk = Buffer.alloc(headChunkBytes);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        head = Buffer.concat([head, chunk.subarray(0, bytesRead)]);
        const text = head.toString("utf8");
        const lines = text.split("\n");
        if (bytesRead === headChunkBytes) lines.pop();
        for (const line of lines) {
          const record = parseLine(line);
          if (!record) continue;
          meta.id ??= stringValue(record.sessionId);
          if (stringValue(record.cwd)) {
            meta.cwd = stringValue(record.cwd);
            meta.timestamp = stringValue(record.timestamp);
            meta.cliVersion = stringValue(record.version);
            meta.source = stringValue(record.entrypoint);
            return meta;
          }
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  return meta.id ? meta : undefined;
}

export async function parseClaudeSessionFile(filePath: string, maxEvents: number): Promise<ParseState> {
  const text = await fs.readFile(filePath, "utf8");
  const state = emptyParseState();
  const pendingTools = new Map<string, CodexToolCallEvent>();
  const pendingCommands = new Map<string, CodexCommandEvent>();
  const pendingEdits = new Map<string, CodexFileChangeEvent>();

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const record = parseLine(line);
    if (!record) {
      state.truncated = true;
      continue;
    }
    if (record.isSidechain === true) continue;
    const timestamp = stringValue(record.timestamp);
    // A message the person typed while the agent was busy is kept only as a
    // queued command; other queued items are notices and agents' messages.
    if (record.type === "attachment" && isRecord(record.attachment) && record.attachment.type === "queued_command") {
      const queued = record.attachment;
      if (isRecord(queued.origin) && queued.origin.kind === "human") {
        const prompt = queued.prompt;
        const texts = typeof prompt === "string" ? [prompt]
          : Array.isArray(prompt) ? prompt.filter(isRecord).map((item) => stringValue(item.text) ?? "") : [];
        for (const text of texts) addUserText(text, timestamp, state, maxEvents);
      }
      continue;
    }
    const message = isRecord(record.message) ? record.message : undefined;
    if (!message) continue;

    if (record.type === "user") {
      if (record.isMeta === true || record.isCompactSummary === true) continue;
      const content = message.content;
      if (typeof content === "string") {
        addUserText(content, timestamp, state, maxEvents);
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const item of content) {
        if (!isRecord(item)) continue;
        if (item.type === "text") {
          addUserText(stringValue(item.text) ?? "", timestamp, state, maxEvents);
        } else if (item.type === "tool_result") {
          resolveToolResult(item, record, state, maxEvents, pendingTools, pendingCommands, pendingEdits);
        }
      }
      continue;
    }

    if (record.type === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "text") {
          const assistantText = stringValue(block.text);
          if (assistantText) pushTextBounded(state.assistantMessages, { timestamp, text: redact(assistantText) ?? assistantText }, maxEvents, state);
        } else if (block.type === "tool_use") {
          recordToolUse(block, record, timestamp, state, maxEvents, pendingTools, pendingCommands, pendingEdits);
        }
      }
    }
  }

  // Calls without a result yet (an interrupted or still-running session).
  for (const command of pendingCommands.values()) pushBounded(state.commands, command, maxEvents, state);
  for (const edit of pendingEdits.values()) pushBounded(state.fileChanges, edit, maxEvents, state);
  return state;
}

function addUserText(raw: string, timestamp: string | undefined, state: ParseState, maxEvents: number): void {
  const text = userPromptText(raw);
  if (text) pushTextBounded(state.userPrompts, { timestamp, text: redact(text) ?? text }, maxEvents, state);
}

/** The human's words from a user record, or undefined for injected or tool text. */
export function userPromptText(raw: string): string | undefined {
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (!text) return undefined;
  if (text.startsWith("<command-name>") || text.startsWith("<command-message>")) {
    const name = text.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1]?.trim();
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
    if (!name) return undefined;
    return [name.startsWith("/") ? name : `/${name}`, args].filter(Boolean).join(" ");
  }
  if (ignoredUserTextPrefixes.some((prefix) => text.startsWith(prefix))) return undefined;
  return text;
}

function recordToolUse(
  block: Record<string, unknown>,
  record: Record<string, unknown>,
  timestamp: string | undefined,
  state: ParseState,
  maxEvents: number,
  pendingTools: Map<string, CodexToolCallEvent>,
  pendingCommands: Map<string, CodexCommandEvent>,
  pendingEdits: Map<string, CodexFileChangeEvent>
): void {
  const id = stringValue(block.id);
  const name = stringValue(block.name) ?? "tool";
  const input = isRecord(block.input) ? block.input : {};
  const toolCall: CodexToolCallEvent = { timestamp, name, argumentsSample: redact(sample(safeJson(input))) };
  pushBounded(state.toolCalls, toolCall, maxEvents, state);
  if (id) pendingTools.set(id, toolCall);

  if (commandTools.has(name)) {
    const command = stringValue(input.command);
    if (command && id) pendingCommands.set(id, { timestamp, command, cwd: stringValue(record.cwd) });
  } else if (editTools.has(name)) {
    const filePath = stringValue(input.file_path) ?? stringValue(input.notebook_path);
    if (id) pendingEdits.set(id, { timestamp, path: filePath, kind: name.toLowerCase() });
  } else if (planTools.has(name)) {
    const plan = stringValue(input.plan) ?? safeJson(input.todos ?? input);
    if (plan) pushBounded(state.plans, { timestamp, text: redact(sample(plan)) ?? plan }, maxEvents, state);
  }
}

function resolveToolResult(
  item: Record<string, unknown>,
  record: Record<string, unknown>,
  state: ParseState,
  maxEvents: number,
  pendingTools: Map<string, CodexToolCallEvent>,
  pendingCommands: Map<string, CodexCommandEvent>,
  pendingEdits: Map<string, CodexFileChangeEvent>
): void {
  const id = stringValue(item.tool_use_id);
  if (!id) return;
  const isError = item.is_error === true;
  const output = toolResultText(item.content);
  const structured = isRecord(record.toolUseResult) ? record.toolUseResult : {};

  const toolCall = pendingTools.get(id);
  if (toolCall) {
    toolCall.ok = !isError;
    toolCall.outputSample = redact(sample(output));
    pendingTools.delete(id);
  }

  const command = pendingCommands.get(id);
  if (command) {
    command.outputSample = commandSample(output);
    command.exitCode = commandExitCode(isError, output, structured);
    if (command.exitCode !== undefined) command.completedAt = stringValue(record.timestamp);
    command.status = command.exitCode === undefined ? (isError ? "failed" : "running") : command.exitCode === 0 ? "completed" : "failed";
    pushBounded(state.commands, command, maxEvents, state);
    pendingCommands.delete(id);
  }

  const edit = pendingEdits.get(id);
  if (edit) {
    // A refused or failed edit changed nothing.
    if (!isError) pushBounded(state.fileChanges, { ...edit, status: "completed" }, maxEvents, state);
    pendingEdits.delete(id);
  }
}

function commandExitCode(isError: boolean, output: string | undefined, structured: Record<string, unknown>): number | undefined {
  if (isError) {
    const match = output?.match(/^Exit code (-?\d+)/);
    return match ? Number(match[1]) : undefined;
  }
  if (structured.interrupted === true || stringValue(structured.backgroundTaskId)) return undefined;
  if (output && /^Command running in background\b/i.test(output)) return undefined;
  return 0;
}

function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part) => (isRecord(part) && part.type === "text" ? stringValue(part.text) : undefined))
    .filter((part): part is string => Boolean(part))
    .join("\n");
  return text || undefined;
}

async function listProjectDirs(projectsDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(projectsDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(projectsDir, entry.name));
  } catch {
    return [];
  }
}

async function listSessionFiles(projectDir: string): Promise<ClaudeSessionCandidate[]> {
  let names: string[];
  try {
    names = (await fs.readdir(projectDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const candidates: ClaudeSessionCandidate[] = [];
  for (const name of names) {
    const filePath = path.join(projectDir, name);
    try {
      candidates.push({ path: filePath, mtimeMs: (await fs.stat(filePath)).mtimeMs });
    } catch {
      // Ignore files that disappear while listing.
    }
  }
  return candidates;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
