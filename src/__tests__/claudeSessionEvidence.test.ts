import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { expect } from "./expect.ts";
import { evaluateCodexSessionEvidence } from "../checks/codexSessionChecks.ts";
import { claudeProjectSlug, findLatestClaudeSession, userPromptText } from "../evidence/claudeSession.ts";
import { captureCodexSessionTarget } from "../evidence/codexSession.ts";
import type { CodexSessionTargetConfig, LearningConfig } from "../core/types.ts";

const learning: LearningConfig = { enabled: false, autoPromoteExplicit: true };

let workspace: string;
let repoPath: string;
let claudeHome: string;
let codexHome: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-claude-"));
  repoPath = path.join(workspace, "repo");
  claudeHome = path.join(workspace, "claude-home");
  codexHome = path.join(workspace, "codex-home");
  await fs.mkdir(repoPath, { recursive: true });
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

function target(overrides: Partial<CodexSessionTargetConfig> = {}): CodexSessionTargetConfig {
  return { id: "session", kind: "codex-session", cwd: repoPath, claudeHome, codexHome, ...overrides };
}

function line(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

function claudeSessionLines(sessionId: string, cwd: string): string[] {
  const base = { sessionId, cwd, version: "9.9.9", entrypoint: "cli", isSidechain: false, userType: "external" };
  return [
    line({ type: "permission-mode", permissionMode: "default", sessionId }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:00.000Z", message: { role: "user", content: "Add a settings page and keep the tests green." } }),
    line({ ...base, type: "user", isMeta: true, timestamp: "2026-03-01T10:00:00.500Z", message: { role: "user", content: "Caveat: injected by the harness." } }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:01.000Z", message: { role: "user", content: "<command-name>/qa</command-name><command-args>run it</command-args>" } }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:01.500Z", message: { role: "user", content: [{ type: "text", text: "<system-reminder>Injected context.</system-reminder>" }] } }),
    line({ ...base, type: "assistant", timestamp: "2026-03-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }] } }),
    line({ ...base, type: "assistant", timestamp: "2026-03-01T10:00:03.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: path.join(cwd, "src/settings.ts"), old_string: "a", new_string: "b" } }] } }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:03.500Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "The file has been updated." }] }, toolUseResult: { filePath: path.join(cwd, "src/settings.ts") } }),
    line({ ...base, type: "assistant", timestamp: "2026-03-01T10:00:04.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Write", input: { file_path: path.join(cwd, "src/never.ts"), content: "x" } }] } }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:04.500Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "Error: File has not been read yet." }] } }),
    line({ ...base, type: "assistant", timestamp: "2026-03-01T10:00:05.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test", description: "Run tests" } }] } }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:06.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", is_error: true, content: "Exit code 1\nFAIL settings.test.ts\nOPENAI_API_KEY=sk-fake-secret-value" }] }, toolUseResult: { stdout: "", stderr: "", interrupted: false } }),
    line({ ...base, type: "attachment", timestamp: "2026-03-01T10:00:06.500Z", attachment: { type: "queued_command", prompt: "Also keep it fast on phones.", commandMode: "prompt", origin: { kind: "human" } } }),
    line({ ...base, type: "attachment", timestamp: "2026-03-01T10:00:06.600Z", attachment: { type: "queued_command", prompt: "<task-notification>done</task-notification>", commandMode: "task-notification", origin: { kind: "task-notification" } } }),
    line({ ...base, type: "attachment", timestamp: "2026-03-01T10:00:06.700Z", attachment: { type: "queued_command", prompt: "<agent-message from=\"a1\">report</agent-message>", commandMode: "prompt", origin: { kind: "peer" } } }),
    line({ ...base, type: "assistant", timestamp: "2026-03-01T10:00:07.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t4", name: "Bash", input: { command: "npm run build" } }] } }),
    line({ ...base, type: "user", timestamp: "2026-03-01T10:00:08.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t4", is_error: false, content: "built in 1s" }] }, toolUseResult: { stdout: "built in 1s", stderr: "", interrupted: false } }),
    line({ ...base, type: "assistant", timestamp: "2026-03-01T10:00:09.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done: the settings page works and all tests pass." }] } }),
    "{ this line is not json"
  ];
}

async function writeClaudeSession(sessionId: string, cwd = repoPath, mtime?: Date): Promise<string> {
  const dir = path.join(claudeHome, "projects", claudeProjectSlug(cwd));
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  await fs.writeFile(filePath, claudeSessionLines(sessionId, cwd).join("\n"), "utf8");
  if (mtime) await fs.utimes(filePath, mtime, mtime);
  return filePath;
}

async function writeCodexSession(sessionId: string, mtime: Date): Promise<string> {
  const dir = path.join(codexHome, "sessions", "2026", "03", "01");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-03-01T09-00-00-${sessionId}.jsonl`);
  await fs.writeFile(filePath, [
    line({ timestamp: "2026-03-01T09:00:00.000Z", type: "session_meta", payload: { id: sessionId, cwd: repoPath } }),
    line({ timestamp: "2026-03-01T09:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Codex prompt." } })
  ].join("\n"), "utf8");
  await fs.utimes(filePath, mtime, mtime);
  return filePath;
}

async function fingerprint(filePath: string): Promise<string> {
  const [content, stat] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)]);
  return `${createHash("sha256").update(content).digest("hex")}:${stat.mtimeMs}:${stat.size}`;
}

describe("Claude Code session evidence", () => {
  it("captures prompts, commands, edits and claims from a Claude Code transcript without touching it", async () => {
    const sessionPath = await writeClaudeSession("aaaaaaaa-1111-2222-3333-444444444444");
    const before = await fingerprint(sessionPath);

    const evidence = await captureCodexSessionTarget({ target: target({ agent: "claude" }), learning });

    expect(evidence.agent).toBe("claude");
    expect(evidence.sourceFound).toBe(true);
    expect(evidence.sourcePath).toBe(sessionPath);
    expect(evidence.sessionId).toBe("aaaaaaaa-1111-2222-3333-444444444444");
    expect(evidence.sessionMeta).toMatchObject({ cwd: repoPath, cliVersion: "9.9.9", originator: "claude-code" });
    expect(evidence.userPrompts.map((prompt) => prompt.text)).toEqual([
      "Add a settings page and keep the tests green.",
      "/qa run it",
      "Also keep it fast on phones."
    ]);
    expect(evidence.assistantMessages.map((message) => message.text)).toEqual(["Done: the settings page works and all tests pass."]);
    expect(evidence.commands).toMatchObject([
      { command: "npm test", exitCode: 1, status: "failed", cwd: repoPath },
      { command: "npm run build", exitCode: 0, status: "completed" }
    ]);
    expect(evidence.commands[0]?.outputSample).toContain("OPENAI_API_KEY=[redacted]");
    expect(evidence.commands[0]?.outputSample).not.toContain("sk-fake-secret-value");
    expect(evidence.fileChanges).toEqual([
      expect.objectContaining({ path: path.join(repoPath, "src/settings.ts"), kind: "edit", status: "completed" })
    ]);
    expect(evidence.toolCalls.find((call) => call.name === "Write")?.ok).toBe(false);
    expect(evidence.truncated).toBe(true);
    expect(await fingerprint(sessionPath)).toBe(before);
  });

  it("flags a Claude Code claim of passing tests that the transcript contradicts", async () => {
    await writeClaudeSession("bbbbbbbb-1111-2222-3333-444444444444");
    const evidence = await captureCodexSessionTarget({ target: target({ agent: "claude" }), learning });
    const ids = evaluateCodexSessionEvidence(evidence, undefined).map((finding) => finding.id);

    expect(ids).toContain("session:failed-verification");
    expect(ids).toContain("session:verification-claim-without-evidence");
  });

  it("ignores subagent transcripts and sessions recorded for another folder with the same slug", async () => {
    const mainPath = await writeClaudeSession("cccccccc-1111-2222-3333-444444444444", repoPath, new Date("2026-03-01T10:00:00Z"));
    const slugDir = path.dirname(mainPath);
    const subagentDir = path.join(slugDir, "cccccccc-1111-2222-3333-444444444444", "subagents");
    await fs.mkdir(subagentDir, { recursive: true });
    await fs.writeFile(path.join(subagentDir, "agent-x.jsonl"), claudeSessionLines("cccccccc-1111-2222-3333-444444444444", repoPath).join("\n"));
    const collidingPath = path.join(slugDir, "dddddddd-1111-2222-3333-444444444444.jsonl");
    await fs.writeFile(collidingPath, claudeSessionLines("dddddddd-1111-2222-3333-444444444444", path.join(workspace, "elsewhere")).join("\n"));

    const latest = await findLatestClaudeSession(claudeHome, repoPath);
    expect(latest?.path).toBe(mainPath);
  });

  it("auto-detects whichever agent ran in the folder most recently", async () => {
    const claudePath = await writeClaudeSession("eeeeeeee-1111-2222-3333-444444444444", repoPath, new Date("2026-03-02T00:00:00Z"));
    const codexPath = await writeCodexSession("codex-older", new Date("2026-03-01T00:00:00Z"));

    const newerClaude = await captureCodexSessionTarget({ target: target(), learning });
    expect(newerClaude).toMatchObject({ agent: "claude", sourcePath: claudePath });

    await fs.utimes(codexPath, new Date("2026-03-03T00:00:00Z"), new Date("2026-03-03T00:00:00Z"));
    const newerCodex = await captureCodexSessionTarget({ target: target(), learning });
    expect(newerCodex).toMatchObject({ agent: "codex", sourcePath: codexPath });

    const forcedClaude = await captureCodexSessionTarget({ target: target({ agent: "claude" }), learning });
    expect(forcedClaude).toMatchObject({ agent: "claude", sourcePath: claudePath });
  });

  it("finds a Claude Code session by id in auto mode and reports a clear miss for --agent claude", async () => {
    const claudePath = await writeClaudeSession("ffffffff-1111-2222-3333-444444444444", path.join(workspace, "elsewhere"));
    await writeCodexSession("codex-here", new Date("2026-03-05T00:00:00Z"));

    const byId = await captureCodexSessionTarget({ target: target({ sessionId: "ffffffff-1111-2222-3333-444444444444" }), learning });
    expect(byId).toMatchObject({ agent: "claude", sourcePath: claudePath });

    const missing = await captureCodexSessionTarget({ target: target({ agent: "claude" }), learning });
    expect(missing.sourceFound).toBe(false);
    const finding = evaluateCodexSessionEvidence(missing, undefined).find((item) => item.id.endsWith(":codex-session-not-found"));
    expect(finding?.title).toBe("Claude Code session evidence was not found");
    expect(finding?.recommendation).toContain("--agent codex|claude");
  });

  it("keeps the human's words and drops injected or tool text", () => {
    expect(userPromptText("Fix the menu.<system-reminder>ignore</system-reminder>")).toBe("Fix the menu.");
    expect(userPromptText("<local-command-stdout>ok</local-command-stdout>")).toBeUndefined();
    expect(userPromptText("<task-notification>done</task-notification>")).toBeUndefined();
    expect(userPromptText("[Request interrupted by user]")).toBeUndefined();
    expect(userPromptText("<command-name>review</command-name>")).toBe("/review");
  });
});
