import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadMemoryContext, formatMemoryForPrompt } from "../learning/memory.ts";
import type { ReviewProfile } from "../core/types.ts";
import { ensureDir, writeJson } from "../utils/files.ts";
import { detectAutoWebTarget } from "./autoWeb.ts";
import { runCodexSessionQa } from "./sessionQa.ts";

export interface CodexHookOptions {
  event?: string;
  cwd?: string;
  url?: string;
  productContext?: string;
  audience?: string;
  sessionId?: string;
  codexHome?: string;
  profile?: ReviewProfile;
  outDir?: string;
  llm?: boolean;
  headful?: boolean;
  learning?: boolean;
  report?: boolean;
  autoWeb?: boolean;
  autoWebAi?: boolean;
  payload?: unknown;
}

export interface InstallHooksOptions {
  scope: "user" | "project";
  command: string;
  profile?: ReviewProfile;
  cwd: string;
  codexHome?: string;
  url?: string;
  productContext?: string;
  audience?: string;
  llm?: boolean;
  headful?: boolean;
  report?: boolean;
  autoWeb?: boolean;
  autoWebAi?: boolean;
  includePromptContext: boolean;
  includePostToolUse: boolean;
}

export interface UninstallHooksOptions {
  scope: "user" | "project";
  command: string;
  cwd: string;
  codexHome?: string;
}

interface HookConfig {
  hooks?: Record<string, HookMatcher[]>;
  [key: string]: unknown;
}

interface HookMatcher {
  matcher?: string | null;
  hooks: HookHandler[];
}

interface HookHandler {
  type: "command";
  command: string;
  commandWindows?: string | null;
  timeoutSec?: number;
  async?: boolean;
  statusMessage?: string | null;
}

export async function handleCodexHook(options: CodexHookOptions): Promise<void> {
  const event = normalizeEventName(options.event ?? findStringDeep(options.payload, ["eventName", "event_name"]));
  const cwd = path.resolve(options.cwd ?? findStringDeep(options.payload, ["cwd", "working_directory", "workspaceRoot"]) ?? process.cwd());
  const sessionId = options.sessionId ?? findStringDeep(options.payload, ["sessionId", "session_id", "session"]);

  if (event === "userpromptsubmit" || event === "sessionstart") {
    const memory = await loadMemoryContext(
      { enabled: true, autoPromoteExplicit: true },
      cwd
    );
    const prompt = findStringDeep(options.payload, ["prompt", "message"]);
    const additionalContext = formatMemoryForPrompt(memory.entries, { prompt, maxEntries: 3 });
    if (additionalContext) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: event === "sessionstart" ? "SessionStart" : "UserPromptSubmit",
          additionalContext
        }
      }));
    }
    return;
  }

  if (event === "stop" || event === "posttooluse" || event === "post_tool_use") {
    let url = options.url;
    let llm = options.llm;

    if (!url && options.autoWeb) {
      const detected = await detectAutoWebTarget({ cwd });
      if (detected.url) {
        url = detected.url;
        if (options.autoWebAi) {
          if (process.env.OPENAI_API_KEY) {
            llm = true;
          } else {
            console.error("QAunxi auto-web AI: OPENAI_API_KEY is not set; running deterministic browser QA only");
          }
        }
        console.error(`QAunxi auto-web: ${detected.framework ?? "web app"} at ${detected.url}`);
      } else {
        console.error(`QAunxi auto-web: ${detected.reason}; running session/repo QA only`);
      }
    }

    const report = await runCodexSessionQa({
      cwd,
      sessionId,
      agent: "codex",
      codexHome: options.codexHome,
      profile: options.profile ?? "auto",
      url,
      productContext: options.productContext,
      audience: options.audience,
      outDir: options.outDir,
      llm,
      headful: options.headful,
      learning: options.learning,
      report: options.report,
      hookEvent: options.event,
      hookPayload: options.payload
    });
    const reportSuffix = report.reportPath ? ` report: ${report.reportPath}` : "";
    const checkModules = report.checkModules ?? [];
    const profile = report.profile ?? "quick";
    const modules = checkModules.length > 0 ? ` ${profile}/${checkModules.join("+")}` : ` ${profile}`;
    console.error(`QAunxi ${report.summary.status.toUpperCase()}${modules}: ${findingSummary(report)}${reportSuffix}`);
    return;
  }

  console.error(`QAunxi hook ignored unsupported event: ${options.event ?? "unknown"}`);
}

export async function installCodexHooks(options: InstallHooksOptions): Promise<string> {
  const hookPath = options.scope === "user"
    ? path.join(resolveCodexHome(options.codexHome), "hooks.json")
    : path.join(path.resolve(options.cwd), ".codex", "hooks.json");
  const config = await readHookConfig(hookPath);
  config.hooks = config.hooks ?? {};

  removeQaunxiHook(config, "Stop", "Stop", options.command);
  addHook(config, "Stop", {
    command: buildHookCommand(options.command, "Stop", options),
    timeoutSec: 180,
    statusMessage: "QAunxi post-run review"
  });

  if (options.includePromptContext) {
    removeQaunxiHook(config, "UserPromptSubmit", "UserPromptSubmit", options.command);
    addHook(config, "UserPromptSubmit", {
      command: buildHookCommand(options.command, "UserPromptSubmit", options),
      timeoutSec: 10,
      statusMessage: "QAunxi loading learned standards"
    });
  } else {
    removeQaunxiHook(config, "UserPromptSubmit", "UserPromptSubmit", options.command);
  }

  if (options.includePostToolUse) {
    removeQaunxiHook(config, "PostToolUse", "PostToolUse", options.command);
    addHook(
      config,
      "PostToolUse",
      {
        command: buildHookCommand(options.command, "PostToolUse", options),
        timeoutSec: 60,
        statusMessage: "QAunxi live advisory"
      },
      "Write|Edit|apply_patch|exec_command|unified_exec"
    );
  }

  await ensureDir(path.dirname(hookPath));
  await writeJson(hookPath, config);
  return hookPath;
}

export async function uninstallCodexHooks(options: UninstallHooksOptions): Promise<string> {
  const hookPath = options.scope === "user"
    ? path.join(resolveCodexHome(options.codexHome), "hooks.json")
    : path.join(path.resolve(options.cwd), ".codex", "hooks.json");
  const config = await readHookConfig(hookPath);
  config.hooks = config.hooks ?? {};

  removeQaunxiHook(config, "Stop", "Stop", options.command);
  removeQaunxiHook(config, "UserPromptSubmit", "UserPromptSubmit", options.command);
  removeQaunxiHook(config, "PostToolUse", "PostToolUse", options.command);

  await ensureDir(path.dirname(hookPath));
  await writeJson(hookPath, config);
  return hookPath;
}

function buildHookCommand(commandPrefix: string, eventName: string, options: InstallHooksOptions): string {
  const args = ["codex", "hook", "--event", eventName];
  if (eventName !== "UserPromptSubmit") args.push("--profile", options.profile ?? "auto");
  if (options.url) args.push("--url", options.url);
  if (options.productContext) args.push("--product-context", options.productContext);
  if (options.audience) args.push("--audience", options.audience);
  if (options.llm) args.push("--ai");
  if (options.headful) args.push("--headful");
  if (options.report) args.push("--report");
  if (options.autoWeb) args.push("--auto-web");
  if (options.autoWebAi) args.push("--auto-web-ai");
  return [commandPrefix, ...args.map(shellQuote)].join(" ");
}

function findingSummary(report: { summary: { findingCounts: Record<string, number> }; runId: string }): string {
  const counts = report.summary.findingCounts;
  const important = (counts.critical ?? 0) + (counts.high ?? 0) + (counts.medium ?? 0);
  if (important === 0) return `no blocking findings (${report.runId})`;
  return `${important} important finding(s) (${report.runId})`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function readHookConfig(filePath: string): Promise<HookConfig> {
  try {
    const text = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed as HookConfig : {};
  } catch {
    return {};
  }
}

function addHook(config: HookConfig, eventName: string, handler: Omit<HookHandler, "type">, matcher: string | null = null): void {
  const hooks = config.hooks ?? {};
  const groups = hooks[eventName] ?? [];
  const existingGroup = groups.find((group) => (group.matcher ?? null) === matcher);
  const normalizedHandler: HookHandler = {
    type: "command",
    command: handler.command,
    timeoutSec: handler.timeoutSec,
    statusMessage: handler.statusMessage ?? null
  };
  if (handler.async !== undefined) normalizedHandler.async = handler.async;

  if (existingGroup) {
    const existingIndex = existingGroup.hooks.findIndex((item) => item.type === "command" && item.command === handler.command);
    if (existingIndex >= 0) {
      existingGroup.hooks[existingIndex] = normalizedHandler;
    } else {
      existingGroup.hooks.push(normalizedHandler);
    }
  } else {
    groups.push({
      matcher,
      hooks: [normalizedHandler]
    });
  }

  hooks[eventName] = groups;
  config.hooks = hooks;
}

function removeQaunxiHook(config: HookConfig, eventName: string, hookEvent: string, commandPrefix: string): void {
  const hooks = config.hooks ?? {};
  const groups = hooks[eventName];
  if (!groups) return;

  const remainingGroups = groups
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((hook) => !isQaunxiHookCommand(hook.command, hookEvent, commandPrefix))
    }))
    .filter((group) => group.hooks.length > 0);

  if (remainingGroups.length > 0) {
    hooks[eventName] = remainingGroups;
  } else {
    delete hooks[eventName];
  }

  config.hooks = hooks;
}

function isQaunxiHookCommand(command: string, hookEvent: string, commandPrefix: string): boolean {
  const eventPattern = new RegExp(`codex hook --event ${hookEvent}\\b`, "i");
  if (!eventPattern.test(command)) return false;
  return (
    command.startsWith(`${commandPrefix} codex hook --event ${hookEvent}`) ||
    /\bqaunxi\b/i.test(command) ||
    /(?:^|\s)(?:node\s+)?\S*(?:dist\/cli\.js|src\/cli\.ts)/i.test(command)
  );
}

function resolveCodexHome(codexHome?: string): string {
  return path.resolve(codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
}

function normalizeEventName(value?: string): string {
  return (value ?? "").replace(/[_\s-]+/g, "").toLowerCase();
}

function findStringDeep(value: unknown, keys: string[], depth = 0): string | undefined {
  if (depth > 4 || !isRecord(value)) return undefined;
  for (const key of keys) {
    const found = value[key];
    if (typeof found === "string" && found.trim().length > 0) return found;
  }
  for (const nested of Object.values(value)) {
    const found = findStringDeep(nested, keys, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
