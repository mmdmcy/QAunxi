import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ReviewProfile } from "../core/types.ts";
import { runCodexSessionQa } from "./sessionQa.ts";

const execFileAsync = promisify(execFile);

export interface WatchCodexOptions {
  cwd: string[];
  codexHome?: string;
  outDir?: string;
  intervalMs: number;
  once: boolean;
  profile?: ReviewProfile;
  llm?: boolean;
  learning?: boolean;
  report?: boolean;
}

interface WatchState {
  key?: string;
}

export async function watchCodexSessions(options: WatchCodexOptions): Promise<void> {
  const state = new Map<string, WatchState>();
  const roots = options.cwd.length > 0 ? options.cwd.map((cwd) => path.resolve(cwd)) : [process.cwd()];

  do {
    for (const cwd of roots) {
      const key = await createWatchKey(cwd, resolveCodexHome(options.codexHome));
      const previous = state.get(cwd);
      if (previous?.key === key) continue;

      state.set(cwd, { key });
      const report = await runCodexSessionQa({
        cwd,
        agent: "codex",
        codexHome: options.codexHome,
        profile: options.profile,
        outDir: options.outDir,
        llm: options.llm,
        learning: options.learning,
        report: Boolean(options.report || options.outDir),
        hookEvent: "watch"
      });
      const reportSuffix = report.reportPath ? ` ${report.reportPath}` : "";
      console.log(`QAunxi watch ${path.basename(cwd)}: ${report.summary.status.toUpperCase()} ${report.runId}${reportSuffix}`);
    }

    if (options.once) break;
    await sleep(options.intervalMs);
  } while (true);
}

async function createWatchKey(cwd: string, codexHome: string): Promise<string> {
  const [sessionKey, gitKey] = await Promise.all([latestSessionKey(codexHome, cwd), gitStateKey(cwd)]);
  return `${sessionKey}|${gitKey}`;
}

async function latestSessionKey(codexHome: string, cwd: string): Promise<string> {
  const sessionsDir = path.join(codexHome, "sessions");
  const files: string[] = [];
  await walk(sessionsDir, files).catch(() => undefined);
  const resolvedCwd = path.resolve(cwd);
  let best = "";
  let bestMtimeMs = -1;

  for (const filePath of files) {
    try {
      const firstLine = await readFirstLine(filePath);
      if (!firstLine.includes(resolvedCwd)) continue;
      const stat = await fs.stat(filePath);
      if (stat.mtimeMs > bestMtimeMs) {
        bestMtimeMs = stat.mtimeMs;
        best = `${filePath}:${stat.mtimeMs}`;
      }
    } catch {
      // Ignore partially written session files.
    }
  }

  return best || "no-session";
}

async function readFirstLine(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(16_384);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, result.bytesRead).split("\n")[0] ?? "";
  } finally {
    await handle.close();
  }
}

async function walk(dirPath: string, files: string[]): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const absolutePath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walk(absolutePath, files);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.startsWith("rollout-")) {
      files.push(absolutePath);
    }
  }
}

async function gitStateKey(cwd: string): Promise<string> {
  try {
    const [status, diffStat] = await Promise.all([
      execFileAsync("git", ["-C", cwd, "status", "--short"], { maxBuffer: 1024 * 1024 }),
      execFileAsync("git", ["-C", cwd, "diff", "--stat"], { maxBuffer: 1024 * 1024 })
    ]);
    return `${status.stdout.trim()}|${diffStat.stdout.trim()}`;
  } catch {
    return "no-git";
  }
}

function resolveCodexHome(codexHome?: string): string {
  return path.resolve(codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
