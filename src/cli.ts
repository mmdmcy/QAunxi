#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, writeStarterConfig } from "./config.ts";
import { handleCodexHook, installCodexHooks, uninstallCodexHooks } from "./codex/hooks.ts";
import type { CodexHistoryResult } from "./codex/historyAnalysis.ts";
import type { RestoreCodexHistoryResult, VerifyCodexHistoryResult } from "./codex/historyArchive.ts";
import type { ReadAccountRateLimitsResult } from "./codex/accountRateLimits.ts";
import type { ResetCreditsResult } from "./codex/resetCredits.ts";
import type { ManualResetObservation, ResetPrediction } from "./codex/resetPrediction.ts";
import type { ManagedSocialPost, SocialPlatform } from "./codex/socialManager.ts";
import { DEFAULT_CHATGPT_TOKEN_ENV, DEFAULT_OPENAI_STATUS_URL, DEFAULT_OPENAI_STATUS_HISTORY_URL, defaultCodexHistoryDir } from "./codex/defaults.ts";
import { watchCodexSessions } from "./codex/watch.ts";
import { runQa } from "./core/runQa.ts";
import type { QAReport, ReviewMode, ReviewProfile, RunOptions, SessionAgentChoice } from "./core/types.ts";
import { claudeProjectSlug, findLatestClaudeSession, resolveClaudeHome } from "./evidence/claudeSession.ts";
import { addMemoryEntry, cleanMemoryEntries, listMemoryEntries, unusableMemoryEntries } from "./learning/memory.ts";
import { DEFAULT_OPENAI_MODEL, DEFAULT_OPENAI_MODEL_ENV } from "./llm/defaults.ts";
import { defaultGlobalMemoryPath, defaultRepoMemoryPath, defaultRunOutputDir } from "./paths.ts";
import { browserAdvice } from "./utils/browserAdvice.ts";
import { pc } from "./utils/colors.ts";
import { runCommand, type CommandSpec } from "./utils/commands.ts";
import { ValidationError } from "./utils/validate.ts";

const aboutLines = [
  "QAunxi is an outside QA layer for AI coding agents (Codex, Claude Code) and AI-built software.",
  "The primary workflow is post-run review: use your agent normally, then run QAunxi to inspect what the agent produced.",
  "The CLI captures agent session (Codex or Claude Code, read-only), repo, document, or web UI evidence and checks whether the work makes sense for the product and user. Reports are written only when --report or --out is used.",
  "qaunxi review picks the agent that ran most recently in the current folder; --agent codex|claude chooses one.",
  "Review profiles keep daily use cheap: quick is the default for session/repo review, auto routes relevant modules for hooks and web targets, and deep/release/web are explicit.",
  "Visual QA mode is a fast web path that captures screenshots while scrolling and skips the heavier interaction/performance crawl.",
  "The Codex plugin, skill, hooks, and watcher are integration plumbing around that review workflow. They are not separate products, hosted services, or publishing steps.",
  "Document QA is an opt-in local target for files and folders. Deterministic checks stay local; captured evidence may leave the machine only when AI review is enabled with --ai, --llm, or llm.enabled."
];

const helpFooter = `
What QAunxi is:
  ${aboutLines.join("\n  ")}

Common starts:
  qaunxi review
  qaunxi review --url http://localhost:3000 --after-codex --ai
  qaunxi review --url http://localhost:3000 --ai
  qaunxi review --url http://localhost:3000 --visual --ai --report
  qaunxi review --code
  qaunxi review --documents ./deliverable
  qaunxi trace scan
  qaunxi trace analyze <session-id>
  qaunxi trace verify
  qaunxi hook antigravity
  qaunxi status
`;

interface RunCommandRaw {
  config?: string;
  url?: string;
  documents?: string;
  productContext?: string;
  audience?: string;
  out?: string;
  mode?: string;
  profile?: string;
  session?: string;
  agent?: string;
  codexHome?: string;
  claudeHome?: string;
  llm?: boolean;
  ai?: boolean;
  learning?: boolean;
  headful?: boolean;
  report?: boolean;
  autoWeb?: boolean;
  autoWebAi?: boolean;
  visual?: boolean;
}

interface ReviewCommandRaw extends Omit<RunCommandRaw, "mode"> {
  code?: boolean;
  afterCodex?: boolean;
}

const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

const program: CommandSpec = {
  name: "qaunxi",
  description: "Outside QA layer for AI coding agents and AI-built software.",
  version: "0.2.2",
  helpAfter: helpFooter,
  commands: [
    {
      name: "about",
      description: "Explain QAunxi's CLI, Codex plugin, skill, reports, memory, and privacy model.",
      action: () => {
        printAbout();
      }
    },
    {
      name: "status",
      description: "Show local QAunxi plugin, skill, CLI, hooks, agent sessions, reports, memory, and AI-review state.",
      options: [
        { flags: "--cwd <dir>", description: "Project directory to inspect.", default: process.cwd() },
        { flags: "--codex-home <dir>", description: "Codex home directory." },
        { flags: "--claude-home <dir>", description: "Claude Code home directory (default: CLAUDE_CONFIG_DIR or ~/.claude)." }
      ],
      action: async (_args, options) => {
        const raw = options as { cwd: string; codexHome?: string; claudeHome?: string };
        await runCli(async () => {
          await printStatus(raw);
        });
      }
    },
    {
      name: "review",
      description: "Post-run QA review of what a coding agent (Codex or Claude Code) produced.",
      options: [
        { flags: "-c, --config <path>", description: "Path to qaunxi config JSON." },
        { flags: "-u, --url <url>", description: "Review a running web app instead of the current agent session." },
        { flags: "--documents <path>", description: "Review a local document file or folder." },
        { flags: "--visual", description: "Fast screenshot-only visual QA for a running web app URL." },
        { flags: "--after-codex", description: "With --url, also review the latest agent session (Codex or Claude Code) and repo evidence." },
        { flags: "--product-context <text>", description: "Product context for AI web/product judgement." },
        { flags: "--audience <text>", description: "Target audience for AI web/product judgement." },
        { flags: "--code", description: "Review repository changes only instead of the current agent session." },
        { flags: "--profile <profile>", description: "Review profile: quick, auto, deep, release, web, or document." },
        { flags: "-o, --out <dir>", description: "Output directory for QA runs." },
        { flags: "--report", description: "Write JSON/Markdown report files. Also enabled automatically by --out." },
        { flags: "--session <id>", description: "Session id to inspect (Codex session/thread id or Claude Code session id)." },
        { flags: "--agent <agent>", description: "Agent whose session to review: auto (default; the one that ran here most recently), codex, or claude." },
        { flags: "--codex-home <dir>", description: "Codex home directory for session evidence." },
        { flags: "--claude-home <dir>", description: "Claude Code home directory for session evidence (default: CLAUDE_CONFIG_DIR or ~/.claude)." },
        { flags: "--llm", description: "Enable LLM judge for this review." },
        { flags: "--ai", description: "Enable AI product QA judge for this review." },
        { flags: "--no-learning", description: "Disable QAunxi memory updates for this review." },
        { flags: "--headful", description: "Run browser visibly instead of headless." }
      ],
      action: async (_args, options, given) => {
        const raw = options as ReviewCommandRaw;
        await runCli(async () => {
          if (raw.documents && raw.config) {
            throw new Error("Choose either --documents for an ad-hoc document review or --config for configured targets, not both.");
          }
          if (raw.url && raw.code) {
            throw new Error("Choose either --url for web review or --code for repo-only review, not both.");
          }
          if (raw.documents && (raw.url || raw.code || raw.visual || raw.afterCodex)) {
            throw new Error("Document QA is a local file/folder review. Use --documents by itself, not with --url, --code, --visual, or --after-codex.");
          }
          if (raw.visual && raw.code) {
            throw new Error("Choose either --visual for web screenshot review or --code for repo-only review, not both.");
          }
          if (raw.visual && !raw.url) {
            throw new Error("Visual QA mode needs a web URL. Pass --url with --visual.");
          }
          if (raw.visual && raw.afterCodex) {
            throw new Error("Choose either --visual for fast screenshot-only web QA or --after-codex for combined post-run QA.");
          }

          const defaultMode: ReviewMode | undefined = raw.documents
            ? "document-qa"
            : raw.url
              ? raw.visual ? "visual-qa" : raw.afterCodex ? "post-run" : undefined
              : raw.code ? "code-review" : raw.config ? undefined : "codex-session";
          const options = buildRunOptions(raw, given, defaultMode);
          const config = loadConfig(options);
          const report = await runQa(config, options);
          printRunSummary(report);
          process.exitCode = report.summary.status === "fail" ? 1 : 0;
        });
      }
    },
    {
      name: "run",
      description: "Advanced: run QA against a specific configured target or mode.",
      options: [
        { flags: "-c, --config <path>", description: "Path to qaunxi config JSON." },
        { flags: "-u, --url <url>", description: "Ad-hoc web URL to inspect." },
        { flags: "--documents <path>", description: "Review a local document file or folder." },
        { flags: "--visual", description: "Fast screenshot-only visual QA for a running web app URL." },
        { flags: "--product-context <text>", description: "Product context for AI web/product judgement." },
        { flags: "--audience <text>", description: "Target audience for AI web/product judgement." },
        { flags: "-o, --out <dir>", description: "Output directory for QA runs." },
        { flags: "--report", description: "Write JSON/Markdown report files. Also enabled automatically by --out." },
        { flags: "--mode <mode>", description: "Review mode: web-ui-ux, visual-qa, code-review, codex-session, post-run, or document-qa." },
        { flags: "--profile <profile>", description: "Review profile: quick, auto, deep, release, web, or document." },
        { flags: "--session <id>", description: "Session id to inspect in codex-session mode (Codex or Claude Code)." },
        { flags: "--agent <agent>", description: "Agent whose session to review: auto, codex, or claude." },
        { flags: "--codex-home <dir>", description: "Codex home directory for session evidence." },
        { flags: "--claude-home <dir>", description: "Claude Code home directory for session evidence." },
        { flags: "--llm", description: "Enable LLM judge for this run." },
        { flags: "--ai", description: "Enable AI product QA judge for this run." },
        { flags: "--no-learning", description: "Disable QAunxi memory updates for this run." },
        { flags: "--headful", description: "Run browser visibly instead of headless." }
      ],
      action: async (_args, options, given) => {
        const raw = options as RunCommandRaw;
        await runCli(async () => {
          if (raw.documents && raw.config) {
            throw new Error("Choose either --documents for an ad-hoc document review or --config for configured targets, not both.");
          }
          if (raw.visual && raw.mode && raw.mode !== "visual-qa") {
            throw new Error("Choose either --visual or a different --mode, not both.");
          }
          if (raw.visual && !raw.url) {
            throw new Error("Visual QA mode needs a web URL. Pass --url with --visual.");
          }
          if (raw.documents && (raw.url || raw.visual || (raw.mode && raw.mode !== "document-qa"))) {
            throw new Error("Document QA requires --documents with document-qa mode (or no --mode), and cannot be combined with --url or --visual.");
          }
          const options = buildRunOptions(raw, given, raw.documents ? "document-qa" : raw.visual ? "visual-qa" : parseMode(raw.mode));
          const config = loadConfig(options);
          const report = await runQa(config, options);
          printRunSummary(report);
          process.exitCode = report.summary.status === "fail" ? 1 : 0;
        });
      }
    },
    {
      name: "codex",
      description: "Integrate QAunxi with Codex CLI sessions, hooks, and learned standards.",
      commands: [
        {
          name: "hook",
          description: "Run QAunxi as a Codex hook entrypoint.",
          options: [
            { flags: "--event <event>", description: "Codex hook event name." },
            { flags: "--cwd <dir>", description: "Working directory for the Codex session." },
            { flags: "-u, --url <url>", description: "Also review a running web app after Codex stops." },
            { flags: "--product-context <text>", description: "Product context for AI web/product judgement." },
            { flags: "--audience <text>", description: "Target audience for AI web/product judgement." },
            { flags: "--session <id>", description: "Codex session/thread id." },
            { flags: "--codex-home <dir>", description: "Codex home directory." },
            { flags: "--profile <profile>", description: "Review profile: quick, auto, deep, release, or web.", default: "auto" },
            { flags: "-o, --out <dir>", description: "Output directory for post-run QA reports." },
            { flags: "--report", description: "Write JSON/Markdown report files for this hook run. Also enabled automatically by --out." },
            { flags: "--auto-web", description: "When --url is omitted, detect a running local frontend dev server and include browser QA." },
            { flags: "--auto-web-ai", description: "With --auto-web, enable AI product judgement only when a running frontend is detected." },
            { flags: "--llm", description: "Enable LLM judge for post-run hook review." },
            { flags: "--ai", description: "Enable AI product QA judge for post-run hook review." },
            { flags: "--no-learning", description: "Disable QAunxi memory updates for this hook run." }
          ],
          action: async (_args, options, given) => {
            const raw = options as {
              event?: string;
              cwd?: string;
              url?: string;
              productContext?: string;
              audience?: string;
              session?: string;
              codexHome?: string;
              profile?: string;
              out?: string;
              llm?: boolean;
              ai?: boolean;
              learning?: boolean;
              report?: boolean;
              autoWeb?: boolean;
              autoWebAi?: boolean;
            };
            await runCli(async () => {
              const payload = await readStdinJson();
              await handleCodexHook({
                event: raw.event,
                cwd: raw.cwd,
                url: raw.url,
                productContext: raw.productContext,
                audience: raw.audience,
                sessionId: raw.session,
                codexHome: raw.codexHome,
                profile: parseProfile(raw.profile),
                outDir: raw.out,
                llm: raw.llm || raw.ai ? true : undefined,
                learning: optionOverride(given, "learning", raw.learning),
                report: Boolean(raw.report || raw.out),
                autoWeb: Boolean(raw.autoWeb),
                autoWebAi: Boolean(raw.autoWebAi),
                payload
              });
            });
          }
        },
        {
          name: "install-hooks",
          description: "Advanced opt-in: install automatic QAunxi Codex hook entries into user or project hooks.json.",
          options: [
            { flags: "--scope <scope>", description: "Hook scope: user or project.", default: "project" },
            { flags: "--command <command>", description: "Command prefix used by hooks.", default: "qaunxi" },
            { flags: "--profile <profile>", description: "Review profile installed for Stop hooks: quick, auto, deep, release, or web.", default: "auto" },
            { flags: "--cwd <dir>", description: "Project directory for project-scoped hooks.", default: process.cwd() },
            { flags: "--codex-home <dir>", description: "Codex home directory for user-scoped hooks." },
            { flags: "-u, --url <url>", description: "Also review a running web app after Codex stops." },
            { flags: "--product-context <text>", description: "Product context for AI web/product judgement." },
            { flags: "--audience <text>", description: "Target audience for AI web/product judgement." },
            { flags: "--llm", description: "Enable LLM judge for post-run hook review." },
            { flags: "--ai", description: "Enable AI product QA judge for post-run hook review." },
            { flags: "--headful", description: "Run browser visibly instead of headless during hook web review." },
            { flags: "--report", description: "Persist post-run report files from installed hooks." },
            { flags: "--auto-web", description: "Install hooks that detect running Vite/Next/Astro/SvelteKit/Nuxt/etc. dev servers automatically." },
            { flags: "--auto-web-ai", description: "Install hooks that enable AI product judgement only when auto-web detects a running frontend." },
            { flags: "--prompt-context", description: "Also inject learned standards before each user prompt." },
            { flags: "--post-tool-use", description: "Also install an advisory PostToolUse hook." }
          ],
          action: async (_args, options) => {
            const raw = options as {
              scope: string;
              command: string;
              profile: string;
              cwd: string;
              codexHome?: string;
              url?: string;
              productContext?: string;
              audience?: string;
              llm?: boolean;
              ai?: boolean;
              headful?: boolean;
              promptContext?: boolean;
              postToolUse?: boolean;
              report?: boolean;
              autoWeb?: boolean;
              autoWebAi?: boolean;
            };
            await runCli(async () => {
              const scope = parseHookScope(raw.scope);
              const hookPath = await installCodexHooks({
                scope,
                command: raw.command,
                profile: parseProfile(raw.profile),
                cwd: raw.cwd,
                codexHome: raw.codexHome,
                url: raw.url,
                productContext: raw.productContext,
                audience: raw.audience,
                llm: raw.llm || raw.ai ? true : undefined,
                headful: raw.headful,
                report: Boolean(raw.report),
                autoWeb: Boolean(raw.autoWeb),
                autoWebAi: Boolean(raw.autoWebAi),
                includePromptContext: Boolean(raw.promptContext),
                includePostToolUse: Boolean(raw.postToolUse)
              });
              console.log(`Installed QAunxi hooks in ${pc.cyan(hookPath)}`);
              console.log(pc.dim("Automatic hooks run after Codex sessions. Use `qaunxi codex uninstall-hooks` to return to explicit on-demand QAunxi usage."));
              console.log(pc.dim("Restart existing Codex sessions so hooks are loaded."));
            });
          }
        },
        {
          name: "uninstall-hooks",
          description: "Remove QAunxi Codex hook entries so QAunxi only runs when invoked explicitly.",
          options: [
            { flags: "--scope <scope>", description: "Hook scope: user or project.", default: "project" },
            { flags: "--command <command>", description: "Command prefix used by hooks.", default: "qaunxi" },
            { flags: "--cwd <dir>", description: "Project directory for project-scoped hooks.", default: process.cwd() },
            { flags: "--codex-home <dir>", description: "Codex home directory for user-scoped hooks." }
          ],
          action: async (_args, options) => {
            const raw = options as {
              scope: string;
              command: string;
              cwd: string;
              codexHome?: string;
            };
            await runCli(async () => {
              const scope = parseHookScope(raw.scope);
              const hookPath = await uninstallCodexHooks({
                scope,
                command: raw.command,
                cwd: raw.cwd,
                codexHome: raw.codexHome
              });
              console.log(`Removed QAunxi hooks from ${pc.cyan(hookPath)}`);
              console.log(pc.dim("QAunxi will now run only when you call `qaunxi review` or invoke it through the plugin/skill."));
            });
          }
        },
        {
          name: "watch",
          description: "Watch Codex sessions and repo state, then run focused QA when they change.",
          options: [
            { flags: "--cwd <dir...>", description: "Project directory or directories to watch." },
            { flags: "--codex-home <dir>", description: "Codex home directory." },
            { flags: "-o, --out <dir>", description: "Output directory for watch QA reports." },
            { flags: "--report", description: "Write JSON/Markdown report files for watch runs. Also enabled automatically by --out." },
            { flags: "--interval-ms <ms>", description: "Polling interval in milliseconds.", default: "60000" },
            { flags: "--once", description: "Run one watch pass and exit." },
            { flags: "--profile <profile>", description: "Review profile for watch runs: quick, auto, deep, release, or web.", default: "auto" },
            { flags: "--llm", description: "Enable LLM judge for watch reviews." },
            { flags: "--ai", description: "Enable AI product QA judge for watch reviews." },
            { flags: "--no-learning", description: "Disable QAunxi memory updates for watch runs." }
          ],
          action: async (_args, options, given) => {
            const raw = options as {
              cwd?: string[];
              codexHome?: string;
              out?: string;
              intervalMs: string;
              profile?: string;
              once?: boolean;
              llm?: boolean;
              ai?: boolean;
              learning?: boolean;
              report?: boolean;
            };
            await runCli(async () => {
              await watchCodexSessions({
                cwd: raw.cwd ?? [],
                codexHome: raw.codexHome,
                outDir: raw.out,
                intervalMs: parsePositiveInt(raw.intervalMs, "interval-ms"),
                once: Boolean(raw.once),
                profile: parseProfile(raw.profile),
                llm: raw.llm || raw.ai ? true : undefined,
                learning: optionOverride(given, "learning", raw.learning),
                report: Boolean(raw.report || raw.out)
              });
            });
          }
        },
        {
          name: "resets",
          description: "Fetch ChatGPT Codex reset-credit expiry dates into local ignored QAunxi state.",
          options: [
            { flags: "--token-env <name>", description: "Environment variable containing the ChatGPT bearer token.", default: DEFAULT_CHATGPT_TOKEN_ENV },
            { flags: "-o, --out <dir>", description: "Directory for local reset-credit snapshots." },
            { flags: "--json", description: "Print the normalized JSON snapshot." },
            { flags: "--no-save", description: "Print only; do not write a local snapshot." }
          ],
          action: async (_args, options) => {
            const raw = options as { tokenEnv: string; out?: string; json?: boolean; save?: boolean };
            await runCli(async () => {
              const { fetchResetCredits } = await import("./codex/resetCredits.ts");
              const result = await fetchResetCredits({
                tokenEnv: raw.tokenEnv,
                outDir: raw.out,
                save: raw.save !== false
              });
              if (raw.json) {
                console.log(JSON.stringify(result.snapshot, null, 2));
                return;
              }
              printResetCredits(result);
            });
          }
        },
        {
          name: "reset-prediction",
          description: "Log reset observations, collect public signals, and estimate future reset windows locally.",
          commands: [
            {
              name: "log",
              description: "Log one observed reset without claiming who caused it.",
              options: [
                { flags: "--at <timestamp>", description: "ISO timestamp for the observed reset, including an offset when possible.", mandatory: true },
                { flags: "--source <source>", description: "Observation source: user-report, account-check, or support-confirmation.", default: "user-report" },
                { flags: "--mode <mode>", description: "Reset certainty: manual-reported, manual-confirmed, or unknown.", default: "manual-reported" },
                { flags: "--note <text>", description: "Short local note." },
                { flags: "-o, --observations <path>", description: "Private observations JSON path." }
              ],
              action: async (_args, options) => {
                const raw = options as {
                  at: string;
                  source: string;
                  mode: string;
                  note?: string;
                  observations?: string;
                };
                await runCli(async () => {
                  const { createManualResetObservation, appendResetObservations } = await import("./codex/resetPrediction.ts");
                  const observation = createManualResetObservation({
                    observedAt: raw.at,
                    source: parseResetObservationSource(raw.source),
                    resetMode: parseResetMode(raw.mode),
                    note: raw.note
                  });
                  const result = await appendResetObservations({
                    observationsPath: raw.observations,
                    observations: [observation]
                  });
                  console.log(`Logged reset observation at ${pc.cyan(observation.observedAt)}.`);
                  console.log(`observations: ${pc.cyan(result.observationsPath)} (${result.total} total; ${result.added} added, ${result.updated} updated)`);
                  console.log(pc.dim("Attribution is intentionally not recorded as fact."));
                });
              }
            },
            {
              name: "account-check",
              description: "Read authenticated Codex rate limits and log banked reset availability without consuming a reset.",
              options: [
                { flags: "--out <dir>", description: "Directory for the private account snapshot." },
                { flags: "--timeout-ms <ms>", description: "Maximum app-server wait time.", default: "30000" },
                { flags: "-o, --observations <path>", description: "Private observations JSON path." },
                { flags: "--no-save", description: "Do not save the account snapshot." },
                { flags: "--json", description: "Print the sanitized account snapshot and prediction as JSON." }
              ],
              action: async (_args, options) => {
                const raw = options as {
                  out?: string;
                  timeoutMs: string;
                  observations?: string;
                  save?: boolean;
                  json?: boolean;
                };
                await runCli(async () => {
                  const { readAccountRateLimits } = await import("./codex/accountRateLimits.ts");
                  const { createBankedCreditObservation, appendResetObservations, predictReset } = await import("./codex/resetPrediction.ts");
                  const account = await readAccountRateLimits({
                    outDir: raw.out,
                    timeoutMs: parsePositiveInt(raw.timeoutMs, "timeout-ms"),
                    save: raw.save
                  });
                  const observation = createBankedCreditObservation(account.snapshot);
                  const logged = await appendResetObservations({
                    observationsPath: raw.observations,
                    observations: [observation]
                  });
                  const prediction = await predictReset({ observationsPath: logged.observationsPath });
                  if (raw.json) {
                    console.log(JSON.stringify({
                      snapshot: account.snapshot,
                      snapshotPath: account.savedPath,
                      latestSnapshotPath: account.latestPath,
                      observation,
                      observationsPath: logged.observationsPath,
                      prediction
                    }, null, 2));
                    return;
                  }
                  printAccountRateLimits(account);
                  console.log(`banked-credit observation: ${pc.cyan(logged.observationsPath)} (${logged.added} added, ${logged.updated} updated)`);
                  printResetPrediction(prediction);
                });
              }
            },
            {
              name: "collect",
              description: "Scrape X, a public X mirror, and OpenAI status pages with Playwright.",
              options: [
                { flags: "--x-url <url>", description: "Optional public X profile URL." },
                { flags: "--x-mirror-url <url>", description: "Optional public fallback mirror for the same X profile." },
                { flags: "--status-url <url>", description: "OpenAI current-status URL.", default: DEFAULT_OPENAI_STATUS_URL },
                { flags: "--status-history-url <url>", description: "OpenAI status-history URL.", default: DEFAULT_OPENAI_STATUS_HISTORY_URL },
                { flags: "--max-x-posts <n>", description: "Maximum visible X posts to keep.", default: "30" },
                { flags: "--max-status-incidents <n>", description: "Maximum status incidents per page to keep.", default: "80" },
                { flags: "--timezone <zone>", description: "Timezone used while interpreting status-page dates.", default: localTimezone },
                { flags: "-o, --observations <path>", description: "Private observations JSON path." },
                { flags: "--skip-x", description: "Skip the X profile scrape." },
                { flags: "--skip-status", description: "Skip both OpenAI status-page scrapes." },
                { flags: "--json", description: "Print the complete collection result as JSON." }
              ],
              action: async (_args, options) => {
                const raw = options as {
                  xUrl?: string;
                  xMirrorUrl?: string;
                  statusUrl: string;
                  statusHistoryUrl: string;
                  maxXPosts: string;
                  maxStatusIncidents: string;
                  timezone: string;
                  observations?: string;
                  skipX?: boolean;
                  skipStatus?: boolean;
                  json?: boolean;
                };
                await runCli(async () => {
                  const { collectPublicResetSignals } = await import("./codex/resetPrediction.ts");
                  const result = await collectPublicResetSignals({
                    xUrl: raw.skipX ? undefined : raw.xUrl,
                    xMirrorUrl: raw.skipX ? undefined : raw.xMirrorUrl,
                    statusUrl: raw.skipStatus ? "" : raw.statusUrl,
                    statusHistoryUrl: raw.skipStatus ? "" : raw.statusHistoryUrl,
                    maxXPosts: parsePositiveInt(raw.maxXPosts, "max-x-posts"),
                    maxStatusIncidents: parsePositiveInt(raw.maxStatusIncidents, "max-status-incidents"),
                    timezone: raw.timezone,
                    observationsPath: raw.observations
                  });
                  if (raw.json) {
                    console.log(JSON.stringify(result, null, 2));
                    return;
                  }
                  console.log(pc.bold("Reset prediction signal collection"));
                  console.log(`X posts captured: ${result.xPostsCaptured} unique; ${result.xMirrorPostsCaptured} seen on mirror (${result.xRelevantSignals} predictive signals)`);
                  console.log(`Status incidents captured: ${result.statusIncidentsCaptured} (${result.statusRelevantSignals} tagged signals)`);
                  console.log(`observations: ${pc.cyan(result.observationsPath)} (${result.added} added, ${result.updated} updated)`);
                  for (const error of result.errors) console.log(`- ${pc.yellow(error)}`);
                  if (result.errors.length === 0) console.log(pc.dim("Public pages were read locally; no credentials were used."));
                });
              }
            },
            {
              name: "predict",
              description: "Print the transparent reset-window baseline and public-signal score.",
              options: [
                { flags: "-o, --observations <path>", description: "Private observations JSON path." },
                { flags: "--lookback-days <n>", description: "Public-signal lookback window.", default: "30" },
                { flags: "--json", description: "Print the complete prediction as JSON." }
              ],
              action: async (_args, options) => {
                const raw = options as { observations?: string; lookbackDays: string; json?: boolean };
                await runCli(async () => {
                  const { predictReset } = await import("./codex/resetPrediction.ts");
                  const result = await predictReset({
                    observationsPath: raw.observations,
                    signalLookbackDays: parsePositiveInt(raw.lookbackDays, "lookback-days")
                  });
                  if (raw.json) {
                    console.log(JSON.stringify(result, null, 2));
                    return;
                  }
                  printResetPrediction(result);
                });
              }
            }
          ]
        },
        {
          name: "history",
          description: "Archive and analyze local Codex conversation history.",
          commands: [
            {
              name: "analyze",
              description: "Analyze Codex sessions by day/time and generate local social-post drafts.",
              options: [
                { flags: "--codex-home <dir>", description: "Codex home directory." },
                { flags: "-o, --out <dir>", description: "Output directory for local history analysis." },
                { flags: "--timezone <zone>", description: "IANA timezone used for day/time grouping.", default: localTimezone },
                { flags: "--days <days>", description: "Only analyze sessions whose rollout filename is within this many days." },
                { flags: "--archive-raw", description: "Copy raw Codex session logs into ignored local history state." },
                { flags: "--database <path>", description: "Path for the private SQLite history archive." },
                { flags: "--no-sqlite", description: "Skip the exact SQLite archive refresh." },
                { flags: "--no-findings", description: "Skip the quantitative Markdown findings report." },
                {
                  flags: "--private-term <term>",
                  description: "Repeatable project, account, or profile term to exclude from social output.",
                  default: [],
                  repeatable: true
                },
                { flags: "--no-social", description: "Skip all social scanning, asset copying, draft generation, visuals, and dashboard output." }
              ],
              action: async (_args, options) => {
                const raw = options as {
                  codexHome?: string;
                  out?: string;
                  timezone: string;
                  days?: string;
                  archiveRaw?: boolean;
                  database?: string;
                  sqlite?: boolean;
                  findings?: boolean;
                  social?: boolean;
                  privateTerm?: string[];
                };
                await runCli(async () => {
                  const { analyzeCodexHistory } = await import("./codex/historyAnalysis.ts");
                  const result = await analyzeCodexHistory({
                    codexHome: raw.codexHome,
                    outDir: raw.out,
                    timezone: raw.timezone,
                    days: raw.days ? parsePositiveInt(raw.days, "days") : undefined,
                    archiveRaw: Boolean(raw.archiveRaw),
                    databasePath: raw.database,
                    sqlite: raw.sqlite,
                    findings: raw.findings,
                    social: raw.social,
                    privateTerms: raw.privateTerm
                  });
                  printCodexHistoryResult(result);
                });
              }
            },
            {
              name: "restore",
              description: "Restore exact Codex JSONL source files from a QAunxi SQLite archive.",
              options: [
                { flags: "--database <path>", description: "SQLite archive to restore.", default: path.join(defaultCodexHistoryDir(), "history.sqlite3") },
                { flags: "-o, --out <dir>", description: "Empty or disposable destination directory.", mandatory: true },
                { flags: "--overwrite", description: "Overwrite files that already exist in the destination." }
              ],
              action: async (_args, options) => {
                const raw = options as { database: string; out: string; overwrite?: boolean };
                await runCli(async () => {
                  const { restoreCodexHistoryFromSqlite } = await import("./codex/historyArchive.ts");
                  const result = await restoreCodexHistoryFromSqlite({
                    databasePath: raw.database,
                    outDir: raw.out,
                    overwrite: Boolean(raw.overwrite)
                  });
                  printCodexHistoryRestoreResult(result);
                });
              }
            },
            {
              name: "verify",
              description: "Verify SQLite integrity and every compressed Codex source checksum.",
              options: [
                { flags: "--database <path>", description: "SQLite archive to verify.", default: path.join(defaultCodexHistoryDir(), "history.sqlite3") }
              ],
              action: async (_args, options) => {
                const raw = options as { database: string };
                await runCli(async () => {
                  const { verifyCodexHistorySqlite } = await import("./codex/historyArchive.ts");
                  const result = await verifyCodexHistorySqlite(raw.database);
                  printCodexHistoryVerifyResult(result);
                  if (!result.valid) process.exitCode = 1;
                });
              }
            }
          ]
        },
        {
          name: "socials",
          description: "Browse and track generated Codex social-post drafts.",
          commands: [
            {
              name: "list",
              description: "List generated social-post drafts from the local catalogue.",
              options: [
                { flags: "--catalogue <path>", description: "Path to social-catalogue.json." },
                { flags: "--status-path <path>", description: "Path to local social-post status JSON." },
                { flags: "--platform <platform>", description: "Platform variant: x, generic, linkedin, or mastodon.", default: "x" },
                { flags: "--date <yyyy-mm-dd>", description: "Filter by local date." },
                { flags: "--status <status>", description: "Filter by status: draft, planned, posted, or skipped." },
                { flags: "--limit <n>", description: "Maximum posts to print.", default: "20" }
              ],
              action: async (_args, options) => {
                const raw = options as {
                  catalogue?: string;
                  statusPath?: string;
                  platform: string;
                  date?: string;
                  status?: string;
                  limit: string;
                };
                await runCli(async () => {
                  const { listSocialPosts, parseSocialPlatform, parseSocialWorkflowStatus } = await import("./codex/socialManager.ts");
                  const posts = await listSocialPosts({
                    cataloguePath: raw.catalogue,
                    statusPath: raw.statusPath,
                    platform: parseSocialPlatform(raw.platform),
                    date: raw.date,
                    status: raw.status ? parseSocialWorkflowStatus(raw.status) : undefined,
                    limit: parsePositiveInt(raw.limit, "limit")
                  });
                  printSocialPostList(posts, parseSocialPlatform(raw.platform));
                });
              }
            },
            {
              name: "show",
              description: "Print one social-post draft for copy/paste.",
              arguments: [{ name: "id", description: "Post ID from `qaunxi codex socials list`." }],
              options: [
                { flags: "--catalogue <path>", description: "Path to social-catalogue.json." },
                { flags: "--status-path <path>", description: "Path to local social-post status JSON." },
                { flags: "--platform <platform>", description: "Platform variant: x, generic, linkedin, or mastodon.", default: "x" }
              ],
              action: async ([id], options) => {
                const raw = options as { catalogue?: string; statusPath?: string; platform: string };
                await runCli(async () => {
                  const { getSocialPost, parseSocialPlatform } = await import("./codex/socialManager.ts");
                  const platform = parseSocialPlatform(raw.platform);
                  const post = await getSocialPost(id!, {
                    cataloguePath: raw.catalogue,
                    statusPath: raw.statusPath,
                    platform
                  });
                  printSocialPost(post, platform);
                });
              }
            },
            {
              name: "status",
              description: "Mark a generated social-post draft as draft, planned, posted, or skipped.",
              arguments: [{ name: "id", description: "Post ID from `qaunxi codex socials list`." }],
              options: [
                { flags: "--status <status>", description: "New status: draft, planned, posted, or skipped.", mandatory: true },
                { flags: "--catalogue <path>", description: "Path to social-catalogue.json." },
                { flags: "--status-path <path>", description: "Path to local social-post status JSON." },
                { flags: "--platform <platform>", description: "Platform variant: x, generic, linkedin, or mastodon.", default: "x" },
                { flags: "--url <url>", description: "Published post URL." },
                { flags: "--note <text>", description: "Local note for this platform/status." }
              ],
              action: async ([id], options) => {
                const raw = options as {
                  status: string;
                  catalogue?: string;
                  statusPath?: string;
                  platform: string;
                  url?: string;
                  note?: string;
                };
                await runCli(async () => {
                  const { updateSocialPostStatus, parseSocialPlatform, parseSocialWorkflowStatus } = await import("./codex/socialManager.ts");
                  const platform = parseSocialPlatform(raw.platform);
                  const result = await updateSocialPostStatus(id!, {
                    cataloguePath: raw.catalogue,
                    statusPath: raw.statusPath,
                    platform,
                    status: parseSocialWorkflowStatus(raw.status),
                    url: raw.url,
                    note: raw.note
                  });
                  console.log(`Updated ${pc.cyan(result.post.id)} ${platform} status to ${pc.green(result.post.status)}`);
                  console.log(`status file: ${pc.cyan(result.statusPath)}`);
                });
              }
            }
          ]
        },
        {
          name: "memory",
          description: "Manage QAunxi learned standards.",
          commands: [
            {
              name: "list",
              description: "List active learned standards for the current project.",
              options: [{ flags: "--cwd <dir>", description: "Project directory.", default: process.cwd() }],
              action: async (_args, options) => {
                const raw = options as { cwd: string };
                await runCli(async () => {
                  const context = await listMemoryEntries({}, raw.cwd);
                  const unusable = await unusableMemoryEntries({}, raw.cwd);
                  if (context.entries.length === 0) {
                    console.log("No active QAunxi memory entries.");
                  }
                  for (const entry of context.entries) {
                    console.log(`- [${entry.scope}] ${entry.text}`);
                  }
                  if (unusable.length > 0) {
                    console.log(pc.yellow(`${unusable.length} active entr${unusable.length === 1 ? "y is" : "ies are"} not used: not short, generic rules about QA or engineering. Run qaunxi codex memory clean.`));
                  }
                });
              }
            },
            {
              name: "add",
              description: "Add an active learned standard.",
              arguments: [{ name: "text", description: "Standard text to remember." }],
              options: [
                { flags: "--scope <scope>", description: "Memory scope: global or repo.", default: "global" },
                { flags: "--cwd <dir>", description: "Project directory for repo-scoped memory.", default: process.cwd() }
              ],
              action: async ([text], options) => {
                const raw = options as { scope: string; cwd: string };
                await runCli(async () => {
                  const scope = raw.scope === "repo" ? "repo" : raw.scope === "global" ? "global" : undefined;
                  if (!scope) throw new Error("Invalid memory scope. Expected global or repo.");
                  const result = await addMemoryEntry(text!, { scope, cwd: raw.cwd });
                  console.log(`Remembered in ${pc.cyan(result.path)}`);
                });
              }
            },
            {
              name: "clean",
              description: "Reject entries that came from injected context or are not short, generic QA/engineering rules, and drop stored prompt text.",
              options: [
                { flags: "--cwd <dir>", description: "Project directory for repo-scoped memory.", default: process.cwd() },
                { flags: "--prune", description: "Also remove rejected entries, after copying each file to NAME.bak-YYYY-MM-DD." }
              ],
              action: async (_args, options) => {
                const raw = options as { cwd: string; prune?: boolean };
                await runCli(async () => {
                  const result = await cleanMemoryEntries({}, raw.cwd, { prune: Boolean(raw.prune) });
                  console.log(`Checked ${result.checked} memory entries; rejected ${result.rejected}; removed prompt text from ${result.scrubbed}${raw.prune ? `; pruned ${result.pruned}` : ""}.`);
                  for (const memoryPath of result.paths) console.log(`- ${pc.cyan(memoryPath)}`);
                  for (const backup of result.backups) console.log(`  backup: ${pc.cyan(backup)}`);
                  if (!raw.prune && result.rejected > 0) console.log(pc.dim("Rejected entries stay in the file; add --prune to remove them (a .bak copy is kept)."));
                });
              }
            }
          ]
        }
      ]
    },
    {
      name: "init",
      description: "Create a starter qaunxi.config.json.",
      options: [{ flags: "-o, --out <path>", description: "Destination config path.", default: "qaunxi.config.json" }],
      action: async (_args, options) => {
        const raw = options as { out: string };
        await runCli(async () => {
          const written = writeStarterConfig(raw.out);
          console.log(`Created ${pc.cyan(written)}`);
        });
      }
    },
    {
      name: "doctor",
      description: "Check local QAunxi prerequisites.",
      action: async () => {
        await runCli(async () => {
          console.log(`${pc.bold("QAunxi doctor")}`);
          printAbout({ title: false });
          console.log("");
          console.log(`node: ${process.version}`);
          console.log(`platform: ${process.platform} ${process.arch}`);
          await checkPlaywright();
          checkOptionalEnv("OPENAI_API_KEY");
          checkModelEnv();
        });
      }
    }
  ]
};

await runCommand(program, process.argv.slice(2));

async function runCli(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof ValidationError) {
      console.error(pc.red("Invalid QAunxi config:"));
      for (const issue of error.issues) {
        console.error(`- ${issue.path.join(".") || "<root>"}: ${issue.message}`);
      }
    } else {
      console.error(pc.red(error instanceof Error ? error.message : String(error)));
    }
    process.exitCode = 1;
  }
}

function buildRunOptions(raw: RunCommandRaw | ReviewCommandRaw, given: ReadonlySet<string>, mode?: ReviewMode): RunOptions {
  return {
    configPath: raw.config,
    url: raw.url,
    documents: raw.documents,
    productContext: raw.productContext,
    audience: raw.audience,
    outDir: raw.out,
    mode,
    profile: parseProfile(raw.profile, true),
    sessionId: raw.session,
    agent: parseAgent(raw.agent),
    codexHome: raw.codexHome,
    claudeHome: raw.claudeHome,
    llm: raw.llm || raw.ai ? true : undefined,
    learning: optionOverride(given, "learning", raw.learning),
    headful: raw.headful,
    report: Boolean(raw.report || raw.out),
    progress: (message) => console.error(pc.dim(message))
  };
}

async function checkPlaywright(): Promise<void> {
  try {
    const { launchChromium } = await import("./utils/chromium.ts");
    const browser = await launchChromium();
    await browser.close();
    console.log(`playwright chromium: ${pc.green("ok")}`);
  } catch (error) {
    console.log(`playwright chromium: ${pc.yellow("not ready")}`);
    const message = error instanceof Error ? error.message : String(error);
    console.log(`  ${message}`);
    console.log(`  ${browserAdvice(message)}`);
  }
}

function checkOptionalEnv(name: string): void {
  const value = process.env[name];
  console.log(`${name}: ${value ? pc.green("set") : pc.dim("not set")}`);
}

function checkModelEnv(): void {
  const value = process.env[DEFAULT_OPENAI_MODEL_ENV];
  if (value) {
    console.log(`OpenAI model: ${pc.green(value)} (${DEFAULT_OPENAI_MODEL_ENV})`);
  } else {
    console.log(`OpenAI model: ${pc.green(DEFAULT_OPENAI_MODEL)} ${pc.dim("(default)")}`);
  }
}

function parseMode(value?: string): ReviewMode | undefined {
  if (!value) return undefined;
  if (value === "web-ui-ux" || value === "visual-qa" || value === "code-review" || value === "codex-session" || value === "post-run" || value === "document-qa") return value;
  throw new Error(`Invalid review mode: ${value}. Expected web-ui-ux, visual-qa, code-review, codex-session, post-run, or document-qa.`);
}

function parseAgent(value?: string): SessionAgentChoice | undefined {
  if (!value) return undefined;
  if (value === "auto" || value === "codex" || value === "claude") return value;
  throw new Error(`Invalid agent: ${value}. Expected auto, codex, or claude.`);
}

function parseProfile(value?: string, allowDocument = false): ReviewProfile | undefined {
  if (!value) return undefined;
  if (value === "quick" || value === "auto" || value === "deep" || value === "release" || value === "web") return value;
  if (allowDocument && value === "document") return value;
  const expected = allowDocument
    ? "quick, auto, deep, release, web, or document"
    : "quick, auto, deep, release, or web";
  throw new Error(`Invalid review profile: ${value}. Expected ${expected}.`);
}

function printRunSummary(report: QAReport): void {
  const color = report.summary.status === "pass" ? pc.green : report.summary.status === "warn" ? pc.yellow : pc.red;
  console.log(`${pc.bold("QAunxi")} ${color(report.summary.status.toUpperCase())}`);
  console.log(`run: ${report.runId}`);
  console.log(`profile: ${report.profile} (${report.checkModules.join(", ") || "no modules"})`);
  const counts = report.summary.findingCounts;
  console.log(`findings: critical ${counts.critical}, high ${counts.high}, medium ${counts.medium}, low ${counts.low}, info ${counts.info}`);
  if (report.reportPath) {
    console.log(`report: ${report.reportPath}`);
  } else {
    console.log(pc.dim("report: not written (use --report or --out to persist JSON/Markdown evidence)"));
  }
  const findings = report.targets
    .flatMap((target) => target.findings)
    .concat(report.llmFindings);
  for (const finding of findings.slice(0, 5)) {
    console.log(`- [${finding.severity.toUpperCase()}] ${finding.title}`);
  }
  if (findings.length > 5) {
    console.log(`- ...and ${findings.length - 5} more finding(s)`);
  }
}

function printResetCredits(result: ResetCreditsResult): void {
  console.log(pc.bold("ChatGPT Codex reset credits"));
  console.log(`available: ${result.snapshot.availableCount}`);
  if (result.snapshot.credits.length === 0) {
    console.log(pc.dim("credits: none returned"));
  }
  for (const credit of result.snapshot.credits) {
    const type = credit.resetType ?? "unknown";
    const status = credit.status ?? "unknown";
    const expiry = credit.expiresAt ?? "unknown expiry";
    const remaining = credit.expiresInLabel ? ` (${credit.expiresInLabel})` : "";
    console.log(`- ${type}: ${status}; expires ${expiry}${remaining}`);
  }
  if (result.savedPath) {
    console.log(`snapshot: ${pc.cyan(result.savedPath)}`);
    if (result.latestPath) console.log(`latest: ${pc.cyan(result.latestPath)}`);
  } else {
    console.log(pc.dim("snapshot: not written (--no-save)"));
  }
}

function printAccountRateLimits(result: ReadAccountRateLimitsResult): void {
  console.log(pc.bold("Codex account rate limits (read-only)"));
  console.log(`banked resets available: ${result.snapshot.availableCount ?? "not returned"}`);
  for (const [limitId, bucket] of Object.entries(result.snapshot.rateLimits)) {
    const primary = bucket.primary;
    if (!primary) continue;
    console.log(`- ${limitId}: ${primary.usedPercent ?? "?"}% used; resets ${primary.resetsAt ?? "unknown"}`);
  }
  if (result.savedPath) {
    console.log(`snapshot: ${pc.cyan(result.savedPath)}`);
    if (result.latestPath) console.log(`latest: ${pc.cyan(result.latestPath)}`);
  } else {
    console.log(pc.dim("snapshot: not written (--no-save)"));
  }
  console.log(pc.dim("No reset credit was consumed."));
}

function printResetPrediction(result: ResetPrediction): void {
  console.log(pc.bold("Codex reset prediction"));
  console.log(`observations: ${result.resetObservations} reset event(s)`);
  console.log(`last reset: ${result.lastResetAt ?? "unknown"}`);
  console.log(`confidence: ${result.confidence}`);
  console.log(`status: ${result.status}`);
  console.log(`public signal score: ${result.signalScore} (${result.recentSignalCount} recent signal(s))`);
  if (result.imminentReset) {
    const reset = result.imminentReset;
    console.log(`announced reset: ${reset.phase}; ${reset.resetMode}/${reset.scope}; confidence ${reset.confidence}`);
    console.log(`arrival window: ${reset.expectedWindow.from} to ${reset.expectedWindow.to}`);
    if (reset.mostLikelyAt) console.log(`most likely arrival: ${reset.mostLikelyAt} (${reset.timingBasis}, ${reset.propagationSamples} observed sample(s))`);
    if (reset.announcedResetCount !== undefined) console.log(`announced reset count: ${reset.announcedResetCount}`);
    if (reset.sourceUrl) console.log(`announcement: ${pc.cyan(reset.sourceUrl)}`);
  }
  if (result.milestoneForecast) {
    const forecast = result.milestoneForecast;
    console.log(`next growth milestone: ${forecast.nextActiveUsersMillions}M; confidence ${forecast.confidence}; reset-action rate ${Math.round(forecast.resetActionRate * 100)}%`);
    console.log(`milestone window: ${forecast.expectedWindow.from} to ${forecast.expectedWindow.to} (center ${forecast.mostLikelyAt})`);
    console.log(`next reset-mode hint: ${forecast.nextResetModeHint} (${forecast.modeConfidence} confidence)`);
  }
  if (result.bankedCredits) {
    console.log(`banked resets: ${result.bankedCredits.availableCount} available (checked ${result.bankedCredits.checkedAt})`);
    if (result.bankedCredits.latestGrantAt) console.log(`latest banked grant: ${result.bankedCredits.latestGrantAt}`);
    if (result.bankedCredits.nextExpiryAt) console.log(`next banked expiry: ${result.bankedCredits.nextExpiryAt}`);
    if (result.bankedCredits.medianGrantIntervalDays !== undefined) {
      console.log(`median banked-grant interval: ${result.bankedCredits.medianGrantIntervalDays} day(s)`);
    }
    if (result.bankedCredits.expectedNextGrantWindow) {
      console.log(`expected next banked-grant window: ${result.bankedCredits.expectedNextGrantWindow.from} to ${result.bankedCredits.expectedNextGrantWindow.to}`);
    }
  }
  if (result.medianIntervalDays !== undefined) console.log(`median interval: ${result.medianIntervalDays} day(s)`);
  if (result.expectedWindow) console.log(`expected interval window: ${result.expectedWindow.from} to ${result.expectedWindow.to}`);
  if (result.probabilityNext7Days !== undefined) console.log(`probability in next 7 days: ${formatProbability(result.probabilityNext7Days)}`);
  if (result.probabilityNext30Days !== undefined) console.log(`probability in next 30 days: ${formatProbability(result.probabilityNext30Days)}`);
  console.log(`observations file: ${pc.cyan(result.observationsPath)}`);
  console.log(pc.bold("Reasons"));
  for (const reason of result.reasons) console.log(`- ${reason}`);
  console.log(pc.bold("Caveats"));
  for (const caveat of result.caveats) console.log(`- ${pc.dim(caveat)}`);
}

function formatProbability(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function printCodexHistoryResult(result: CodexHistoryResult): void {
  console.log(pc.bold("Codex history analysis"));
  console.log(`sessions: ${result.totals.sessions}`);
  console.log(`date range: ${result.dateRange.first ?? "unknown"} to ${result.dateRange.last ?? "unknown"}`);
  console.log(`timezone: ${result.timezone}`);
  console.log(`daily analysis: ${pc.cyan(result.files.dailyAnalysisMarkdown)}`);
  if (result.files.findingsMarkdown) console.log(`findings: ${pc.cyan(result.files.findingsMarkdown)}`);
  if (result.files.sqliteDatabase) {
    const archive = result.archive;
    const detail = archive
      ? ` (${archive.archivedSessions} sessions; ${archive.addedFiles} added, ${archive.updatedFiles} updated)`
      : "";
    console.log(`SQLite archive: ${pc.cyan(result.files.sqliteDatabase)}${pc.dim(detail)}`);
  }
  if (result.files.socialCatalogue) console.log(`social catalogue: ${pc.cyan(result.files.socialCatalogue)}`);
  if (result.files.socialCatalogueJson) console.log(`social catalogue json: ${pc.cyan(result.files.socialCatalogueJson)}`);
  if (result.files.socialDashboard) console.log(`social dashboard: ${pc.cyan(result.files.socialDashboard)}`);
  if (result.files.socialGeneratedVisualsDir) console.log(`generated visuals: ${pc.cyan(result.files.socialGeneratedVisualsDir)}`);
  if (result.files.rawArchiveDir) console.log(`raw archive: ${pc.cyan(result.files.rawArchiveDir)} ${pc.dim("(ignored local state)")}`);
  console.log(`manifest: ${pc.cyan(result.files.manifest)}`);
  const recent = result.days.at(-1);
  if (recent) {
    console.log(
      `latest day: ${recent.date} ${recent.averageQualityScore}/100 (${recent.qualityLabel}), frustrated ${recent.frustrated ? "yes" : "no"}`
    );
  }
}

function printCodexHistoryRestoreResult(result: RestoreCodexHistoryResult): void {
  console.log(pc.bold("Codex history restore"));
  console.log(`database: ${pc.cyan(result.databasePath)}`);
  console.log(`destination: ${pc.cyan(result.outDir)}`);
  console.log(`restored: ${result.restoredFiles} file(s), ${result.restoredBytes} byte(s)`);
  if (result.skippedFiles > 0) console.log(`skipped existing: ${result.skippedFiles} file(s)`);
}

function printCodexHistoryVerifyResult(result: VerifyCodexHistoryResult): void {
  console.log(pc.bold("Codex history archive verification"));
  console.log(`database: ${pc.cyan(result.databasePath)}`);
  console.log(`SQLite integrity: ${result.integrityCheck === "ok" ? pc.green("ok") : pc.red(result.integrityCheck)}`);
  console.log(`source checksums: ${result.valid ? pc.green("ok") : pc.red("failed")} (${result.checkedFiles} files, ${result.checkedBytes} byte(s))`);
  for (const failure of result.failures) console.log(`- ${pc.red(failure)}`);
}

function printSocialPostList(posts: ManagedSocialPost[], platform: SocialPlatform): void {
  if (posts.length === 0) {
    console.log("No social-post drafts matched.");
    return;
  }
  console.log(pc.bold(`Social drafts (${platform})`));
  for (const post of posts) {
    const chars = post.characterCounts[platform];
    const topics = post.topics.slice(0, 3).join(", ") || "unknown";
    const status = post.status === "posted" ? pc.green(post.status) : post.status === "planned" ? pc.yellow(post.status) : post.status;
    console.log(`- ${pc.cyan(post.id)} [${status}] ${post.date} ${post.title} (${chars} chars, ${post.visualCandidates.length} visuals) ${pc.dim(topics)}`);
  }
  console.log(pc.dim("Show one: qaunxi codex socials show <id> --platform x"));
}

function printSocialPost(post: ManagedSocialPost, platform: SocialPlatform): void {
  const text = post.platforms[platform];
  console.log(pc.bold(`${post.title} (${post.id})`));
  console.log(`date: ${post.date}`);
  console.log(`platform: ${platform}`);
  console.log(`status: ${post.status}`);
  console.log(`characters: ${post.characterCounts[platform]}`);
  if (post.platformStatus?.url) console.log(`url: ${post.platformStatus.url}`);
  if (post.platformStatus?.note) console.log(`note: ${post.platformStatus.note}`);
  console.log("");
  console.log(text);
  if (post.visualCandidates.length > 0) {
    console.log("");
    console.log(pc.bold("Visual candidates"));
    for (const visual of post.visualCandidates) {
      console.log(`- ${visual}`);
    }
  }
}

function printAbout(options: { title?: boolean } = {}): void {
  if (options.title !== false) {
    console.log(pc.bold("QAunxi"));
  }
  for (const line of aboutLines) {
    console.log(line);
  }
  console.log(`Reports: opt-in with --report or --out; default destination is ${defaultRunOutputDir()}.`);
  console.log(`Memory: ${defaultGlobalMemoryPath()} and repo-scoped files under ${path.dirname(defaultRepoMemoryPath(process.cwd()))}`);
}

async function printStatus(raw: { cwd: string; codexHome?: string; claudeHome?: string }): Promise<void> {
  const cwd = path.resolve(raw.cwd);
  const codexHome = path.resolve(raw.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
  const claudeHome = resolveClaudeHome(raw.claudeHome);
  const latestClaude = await findLatestClaudeSession(claudeHome, cwd);
  const marketplacePath = path.join(os.homedir(), ".agents", "plugins", "marketplace.json");
  const pluginSourcePath = path.join(os.homedir(), "plugins", "qaunxi", ".codex-plugin", "plugin.json");
  const pluginCacheDir = path.join(codexHome, "plugins", "cache", "personal", "qaunxi");
  const pluginCachePath = findQaunxiPluginCache(pluginCacheDir);
  const projectHooksPath = path.join(cwd, ".codex", "hooks.json");
  const userHooksPath = path.join(codexHome, "hooks.json");
  const repoMemoryPath = defaultRepoMemoryPath(cwd);
  const globalMemoryPath = defaultGlobalMemoryPath();

  console.log(pc.bold("QAunxi status"));
  console.log(`project: ${cwd}`);
  console.log(`codex home: ${codexHome}`);
  console.log(`claude home: ${claudeHome}`);
  console.log("");
  console.log(pc.bold("Agent sessions (read-only)"));
  console.log(`latest Claude Code session here: ${latestClaude
    ? `${pc.green(path.basename(latestClaude.path, ".jsonl"))} ${pc.dim(`${new Date(latestClaude.mtimeMs).toISOString()} ${latestClaude.path}`)}`
    : pc.dim(`none under ${path.join(claudeHome, "projects", claudeProjectSlug(cwd))}`)}`);
  console.log("qaunxi review reviews whichever agent's session for this folder is newest; --agent codex|claude chooses one.");
  console.log("");
  console.log(pc.bold("State meanings"));
  console.log("- plugin available: Codex can show/load QAunxi; QAunxi is not running yet.");
  console.log("- skill active: Codex is using QAunxi instructions for a turn; QAunxi is not running yet.");
  console.log("- CLI running: a `qaunxi ...` command, hook, or watcher is executing.");
  console.log("");
  console.log(pc.bold("Local integration"));
  console.log(`personal marketplace: ${marketplaceStatusLabel(marketplacePath)}`);
  console.log(`plugin source: ${statusLabel(fileExists(pluginSourcePath), pluginSourcePath)}`);
  console.log(`cached plugin: ${pluginCachePath ? statusLabel(true, pluginCachePath) : statusLabel(false, pluginCacheDir)}`);
  console.log("");
  console.log(pc.bold("Hooks"));
  console.log(`project hooks: ${formatHookStatus(projectHooksPath)}`);
  console.log(`user hooks: ${formatHookStatus(userHooksPath)}`);
  console.log("");
  console.log(pc.bold("Watcher"));
  console.log("persistent watcher: not tracked by status; only active in the terminal/process that started `qaunxi codex watch`.");
  console.log("");
  console.log(pc.bold("Reports and memory"));
  console.log(`reports: ${pc.dim("not written by default; use --report or --out")}`);
  console.log(`default report path: ${defaultRunOutputDir()} ${pc.dim("(config or --out may override)")}`);
  console.log(`repo-scoped memory: ${statusLabel(fileExists(repoMemoryPath), repoMemoryPath)}`);
  console.log(`global memory: ${statusLabel(fileExists(globalMemoryPath), globalMemoryPath)}`);
  console.log("");
  console.log(pc.bold("AI review"));
  console.log("default: off unless `--ai`, `--llm`, `llm.enabled`, or `--auto-web-ai` with a detected frontend and OPENAI_API_KEY is used.");
}

function fileExists(filePath: string): boolean {
  return fs.existsSync(filePath);
}

function statusLabel(found: boolean, filePath: string): string {
  return found ? `${pc.green("found")} ${pc.dim(filePath)}` : `${pc.dim("not found")} ${pc.dim(filePath)}`;
}

function marketplaceStatusLabel(filePath: string): string {
  const parsed = readJsonRecord(filePath);
  if (!parsed) return statusLabel(false, filePath);
  return marketplaceHasQaunxi(parsed)
    ? `${pc.green("found qaunxi entry")} ${pc.dim(filePath)}`
    : `${pc.dim("qaunxi entry missing")} ${pc.dim(filePath)}`;
}

function marketplaceHasQaunxi(parsed: Record<string, unknown>): boolean {
  const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
  return plugins.some((plugin) => isRecord(plugin) && plugin.name === "qaunxi");
}

function findQaunxiPluginCache(cacheDir: string): string | undefined {
  let versions: string[];
  try {
    versions = fs
      .readdirSync(cacheDir, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name)
      .sort()
      .reverse();
  } catch {
    return undefined;
  }

  for (const version of versions) {
    const pluginJson = path.join(cacheDir, version, ".codex-plugin", "plugin.json");
    if (fileExists(pluginJson)) return pluginJson;
  }
  return undefined;
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function qaunxiHookEvents(filePath: string): string[] {
  const parsed = readJsonRecord(filePath);
  if (!parsed || !isRecord(parsed.hooks)) return [];
  const events: string[] = [];
  for (const [eventName, groups] of Object.entries(parsed.hooks)) {
    if (!Array.isArray(groups)) continue;
    const hasQaunxi = groups.some((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks)) return false;
      return group.hooks.some((hook) => isRecord(hook) && typeof hook.command === "string" && /\bqaunxi\b/i.test(hook.command));
    });
    if (hasQaunxi) events.push(eventName);
  }
  return events;
}

function formatHookStatus(filePath: string): string {
  const events = qaunxiHookEvents(filePath);
  if (events.length === 0) return `${pc.dim("not installed")} ${pc.dim(filePath)}`;
  return `${pc.green("installed")} ${events.join(", ")} ${pc.dim(filePath)}`;
}

function parseHookScope(value: string): "user" | "project" {
  if (value === "user" || value === "project") return value;
  throw new Error(`Invalid hook scope: ${value}. Expected user or project.`);
}

function parsePositiveInt(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: ${value}. Expected a positive integer.`);
  }
  return parsed;
}

function parseResetObservationSource(value: string): ManualResetObservation["source"] {
  if (value === "user-report" || value === "account-check" || value === "support-confirmation") return value;
  throw new Error(`Invalid reset observation source: ${value}. Expected user-report, account-check, or support-confirmation.`);
}

function parseResetMode(value: string): ManualResetObservation["resetMode"] {
  if (value === "manual-reported" || value === "manual-confirmed" || value === "unknown") return value;
  throw new Error(`Invalid reset mode: ${value}. Expected manual-reported, manual-confirmed, or unknown.`);
}

/** The value when it came from the command line, so a config file's setting is not overridden by a default. */
function optionOverride<T>(given: ReadonlySet<string>, name: string, value: T): T | undefined {
  return given.has(name) ? value : undefined;
}

async function readStdinJson(): Promise<unknown> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
