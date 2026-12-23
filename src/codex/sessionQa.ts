import path from "node:path";
import { loadConfig } from "../config.ts";
import { runQa } from "../core/runQa.ts";
import type { QAReport, ReviewProfile, RunOptions, SessionAgentChoice } from "../core/types.ts";

export interface CodexQaOptions {
  cwd: string;
  sessionId?: string;
  /** Hooks and the watcher are Codex integrations and pass "codex". */
  agent?: SessionAgentChoice;
  codexHome?: string;
  claudeHome?: string;
  profile?: ReviewProfile;
  url?: string;
  productContext?: string;
  audience?: string;
  outDir?: string;
  llm?: boolean;
  headful?: boolean;
  learning?: boolean;
  report?: boolean;
  hookEvent?: string;
  hookPayload?: unknown;
}

export async function runCodexSessionQa(options: CodexQaOptions): Promise<QAReport> {
  const previousCwd = process.cwd();
  const cwd = path.resolve(options.cwd);
  process.chdir(cwd);
  try {
    const runOptions: RunOptions = {
      mode: options.url ? "post-run" : "codex-session",
      profile: options.profile,
      url: options.url,
      productContext: options.productContext,
      audience: options.audience,
      outDir: options.outDir,
      llm: options.llm,
      headful: options.headful,
      sessionId: options.sessionId,
      agent: options.agent,
      codexHome: options.codexHome,
      claudeHome: options.claudeHome,
      codexHookEvent: options.hookEvent,
      codexHookPayload: options.hookPayload,
      learning: options.learning,
      report: options.report
    };
    const config = loadConfig(runOptions);
    return await runQa(config, runOptions);
  } finally {
    process.chdir(previousCwd);
  }
}
