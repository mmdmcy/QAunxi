import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureRepoTarget } from "../evidence/repo.ts";
import { captureCodexSessionTarget } from "../evidence/codexSession.ts";
import { captureDocumentTarget } from "../evidence/documents.ts";
import { evaluateVisualEvidence, evaluateWebEvidence } from "../checks/webChecks.ts";
import { reviewSession } from "../checks/codexSessionChecks.ts";
import { evaluateDocumentEvidence } from "../checks/documentChecks.ts";
import { createOpenAIJudgeFromEnv } from "../llm/openaiJudge.ts";
import { learnFromCodexSession, loadMemoryContext } from "../learning/memory.ts";
import { renderMarkdownReport } from "../report/markdown.ts";
import {
  ensureDir,
  ensurePrivateDir,
  sanitizeFilePart,
  securePrivateTree,
  writePrivateFile,
  writePrivateJson
} from "../utils/files.ts";
import { sortFindings, summarizeFindings } from "../utils/severity.ts";
import type { Finding, QAReport, QAunxiConfig, RunOptions, TargetResult } from "./types.ts";
import { filterFindingsForModules, selectCheckModules } from "./profiles.ts";
import { evaluateRepoEvidence } from "../checks/repoChecks.ts";

export async function runQa(config: QAunxiConfig, options: RunOptions = {}): Promise<QAReport> {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const shouldWriteReport = Boolean(options.report);
  const { runId, runDir, temporary } = shouldWriteReport
    ? await createUniqueRunDirectory(config.outputDir, started)
    : await createTemporaryRunDirectory(started);
  const evidenceDir = path.join(runDir, "evidence");
  await ensurePrivateDir(evidenceDir);

  try {
    const targetResults: TargetResult[] = [];
    for (const [targetIndex, target] of config.targets.entries()) {
      const targetEvidenceDir = path.join(evidenceDir, targetEvidenceDirectoryName(target.id, targetIndex));
      if (target.kind === "web") {
        const { captureVisualScrollTarget, captureWebTarget } = await import("../evidence/browser.ts");
        const browserEvidence = await (config.mode === "visual-qa" ? captureVisualScrollTarget : captureWebTarget)({
          target,
          checks: config.checks,
          evidenceDir: targetEvidenceDir,
          headful: options.headful,
          progress: options.progress
        });
        const findings = sortFindings(
          config.mode === "visual-qa"
            ? evaluateVisualEvidence(browserEvidence)
            : evaluateWebEvidence(target, browserEvidence, config.checks)
        );
        targetResults.push({ target, browserEvidence, findings });
      } else {
        if (target.kind === "repo") {
          const repoEvidence = await captureRepoTarget(target);
          targetResults.push({ target, browserEvidence: [], repoEvidence, findings: sortFindings(evaluateRepoEvidence(repoEvidence)) });
        } else if (target.kind === "document") {
          const documentEvidence = await captureDocumentTarget(target, targetEvidenceDir);
          const findings = sortFindings(evaluateDocumentEvidence(target, documentEvidence));
          targetResults.push({ target, browserEvidence: [], documentEvidence, findings });
        } else {
          const codexSessionEvidence = await captureCodexSessionTarget({
            target,
            learning: config.learning,
            hookEventName: options.codexHookEvent,
            hookPayload: options.codexHookPayload
          });
          const repoEvidence = await captureRepoTarget({
            id: `${target.id}-repo`,
            kind: "repo",
            path: codexSessionEvidence.cwd
          });
          const { findings, verification } = reviewSession(codexSessionEvidence, repoEvidence);
          targetResults.push({ target, browserEvidence: [], repoEvidence, codexSessionEvidence, verification, findings: sortFindings(findings) });
        }
      }
    }

    const checkModules = selectCheckModules(config.profile, targetResults);
    for (const targetResult of targetResults) {
      targetResult.findings = sortFindings(filterFindingsForModules(targetResult.findings, checkModules));
    }

    const deterministicFindings = targetResults.flatMap((target) => target.findings);
    const partialSummary = summarizeFindings(deterministicFindings);
    let llmFindings: Finding[] = [];
    const activeStandards = config.learning.enabled && config.llm.enabled
      ? await loadActiveStandards(config, targetResults)
      : [];

    if (config.llm.enabled) {
      const judge = createOpenAIJudgeFromEnv(config.llm.apiKeyEnv, config.llm.modelEnv, config.llm.model);
      llmFindings = sortFindings(
        await judge.review({
          config,
          activeStandards,
          checkModules,
          partialReport: {
            runId,
            mode: config.mode,
            projectName: config.projectName,
            startedAt,
            summary: partialSummary
          },
          targetResults
        })
      );
    }

    const allFindings = [...deterministicFindings, ...llmFindings];

    if ((config.mode === "codex-session" || config.mode === "post-run") && config.learning.enabled) {
      await Promise.all(
        targetResults
          .filter((targetResult) => Boolean(targetResult.codexSessionEvidence))
          .map((targetResult) =>
            learnFromCodexSession(
              targetResult.codexSessionEvidence!,
              [...targetResult.findings, ...llmFindings],
              config.learning
            )
          )
      );
    }

    const finished = Date.now();
    const report: QAReport = {
      runId,
      mode: config.mode,
      profile: config.profile,
      checkModules,
      projectName: config.projectName,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      summary: summarizeFindings(allFindings),
      targets: targetResults,
      llmFindings
    };

    if (shouldWriteReport) {
      report.runDir = runDir;
      report.reportPath = path.join(runDir, "report.md");
      report.reportJsonPath = path.join(runDir, "report.json");
      await writePrivateJson(report.reportJsonPath, report);
      await writePrivateFile(report.reportPath, renderMarkdownReport(report));
      await securePrivateTree(runDir);
    }

    return report;
  } finally {
    if (temporary) {
      try {
        await fs.rm(runDir, { recursive: true, force: true });
      } catch (error) {
        throw new Error(
          `QAunxi could not remove private temporary run directory ${runDir}: ${errorCode(error)}. Remove it manually before sharing this machine.`,
          { cause: error }
        );
      }
    }
  }
}

function targetEvidenceDirectoryName(targetId: string, targetIndex: number): string {
  return `${String(targetIndex + 1).padStart(4, "0")}-${sanitizeFilePart(targetId)}`;
}

async function loadActiveStandards(config: QAunxiConfig, targetResults: TargetResult[]): Promise<string[]> {
  if (targetResults.every((targetResult) => targetResult.target.kind === "document")) return [];
  const cwd =
    targetResults.find((targetResult) => targetResult.codexSessionEvidence)?.codexSessionEvidence?.cwd ??
    targetResults.find((targetResult) => targetResult.repoEvidence)?.repoEvidence?.rootPath ??
    process.cwd();
  const memory = await loadMemoryContext(config.learning, cwd);
  return memory.entries.map((entry) => entry.text).slice(0, 40);
}

async function createUniqueRunDirectory(outputDir: string, timestamp: number): Promise<{ runId: string; runDir: string; temporary: false }> {
  const resolvedOutputDir = path.resolve(outputDir);
  await ensureDir(resolvedOutputDir);

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const runId = createRunId(timestamp);
    const runDir = path.join(resolvedOutputDir, runId);

    try {
      await fs.mkdir(runDir, { mode: 0o700 });
      await ensurePrivateDir(runDir);
      return { runId, runDir, temporary: false };
    } catch (error) {
      if (isFileExistsError(error)) continue;
      throw error;
    }
  }

  throw new Error("Unable to allocate a unique QAunxi run output directory after 10 attempts.");
}

async function createTemporaryRunDirectory(timestamp: number): Promise<{ runId: string; runDir: string; temporary: true }> {
  const runId = createRunId(timestamp);
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), `${runId}-`));
  await ensurePrivateDir(runDir);
  return { runId, runDir, temporary: true };
}

function createRunId(timestamp: number): string {
  const iso = new Date(timestamp).toISOString().replace(/[:.]/g, "-");
  return `${iso}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

function isFileExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code);
  }
  return error instanceof Error ? error.name : "UNKNOWN";
}
