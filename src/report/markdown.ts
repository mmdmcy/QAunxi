import path from "node:path";
import type { Finding, QAReport } from "../core/types.ts";
import { sortFindings } from "../utils/severity.ts";

export function renderMarkdownReport(report: QAReport): string {
  const allFindings = sortFindings([
    ...report.targets.flatMap((target) => target.findings),
    ...report.llmFindings
  ]);
  const checkModules = report.checkModules ?? [];

  const lines = [
    `# QAunxi Report: ${escapeMarkdownText(singleLine(report.projectName, 500))}`,
    "",
    `- Run: \`${report.runId}\``,
    `- Mode: \`${report.mode}\``,
    `- Profile: \`${report.profile ?? "quick"}\``,
    `- Check modules: ${checkModules.map((module) => `\`${module}\``).join(", ") || "none"}`,
    `- Status: **${report.summary.status.toUpperCase()}**`,
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    `- Duration: ${report.durationMs}ms`,
    `- Findings: critical ${report.summary.findingCounts.critical}, high ${report.summary.findingCounts.high}, medium ${report.summary.findingCounts.medium}, low ${report.summary.findingCounts.low}, info ${report.summary.findingCounts.info}`,
    "",
    "## Findings",
    ""
  ];

  if (allFindings.length === 0) {
    lines.push("No findings were detected by the configured checks.");
  } else {
    for (const finding of allFindings) {
      lines.push(...renderFinding(finding), "");
    }
  }

  const visualReview = renderVisualReview(report);
  if (visualReview.length > 0) {
    lines.push("## Visual Review", "", ...visualReview, "");
  }

  lines.push("## Evidence", "");
  for (const target of report.targets) {
    lines.push(`### ${escapeMarkdownText(singleLine(target.target.id, 240))}`, "");
    if (target.repoEvidence) {
      lines.push(
        `- repo: ${toMarkdownPath(target.repoEvidence.rootPath)}`,
        `- git available: ${target.repoEvidence.gitAvailable ? "yes" : "no"}`,
        `- changed files/status lines: ${countLines(target.repoEvidence.status)}`,
        `- diff characters: ${target.repoEvidence.diff.length}`,
        `- source excerpts: ${target.repoEvidence.excerpts.length}`,
        `- truncated: ${target.repoEvidence.truncated ? "yes" : "no"}`
      );
    }
    if (target.codexSessionEvidence) {
      lines.push(
        `- agent: ${target.codexSessionEvidence.agent === "claude" ? "Claude Code" : "Codex"}`,
        `- session cwd: ${toMarkdownPath(target.codexSessionEvidence.cwd)}`,
        target.codexSessionEvidence.agent === "claude" && target.codexSessionEvidence.claudeHome
          ? `- claude home: ${toMarkdownPath(target.codexSessionEvidence.claudeHome)}`
          : `- codex home: ${toMarkdownPath(target.codexSessionEvidence.codexHome)}`,
        `- session id: ${target.codexSessionEvidence.sessionId ?? "unknown"}`,
        `- thread id: ${target.codexSessionEvidence.threadId ?? "unknown"}`,
        `- source: ${target.codexSessionEvidence.sourcePath ? toMarkdownPath(target.codexSessionEvidence.sourcePath) : "not found"}`,
        `- hook event: ${target.codexSessionEvidence.hookEvent?.eventName ?? "none"}`,
        `- user prompts captured: ${target.codexSessionEvidence.userPrompts.length}`,
        `- assistant messages captured: ${target.codexSessionEvidence.assistantMessages.length}`,
        `- commands captured: ${target.codexSessionEvidence.commands.length}`,
        `- tool calls captured: ${target.codexSessionEvidence.toolCalls.length}`,
        `- active learned standards: ${target.codexSessionEvidence.activeStandards.length}`,
        `- truncated: ${target.codexSessionEvidence.truncated ? "yes" : "no"}`
      );

      for (const decision of target.verification ?? []) {
        const scope = decision.suite ? " (" + decision.suite + ")" : "";
        lines.push(`- ${decision.kind}${scope} — ${decision.status}. ${decision.reason}`);
      }
      const lastPrompt = target.codexSessionEvidence.userPrompts.at(-1)?.text;
      if (lastPrompt) {
        lines.push(`- latest prompt: ${singleLine(lastPrompt, 240)}`);
      }

      const recentCommands = target.codexSessionEvidence.commands.slice(-6);
      if (recentCommands.length > 0) {
        lines.push("- recent commands:");
        for (const command of recentCommands) {
          const exit = typeof command.exitCode === "number" ? ` exit ${command.exitCode}` : "";
          lines.push(`  - \`${singleLine(command.command, 160)}\`${exit}`);
        }
      }
    }
    if (target.documentEvidence) {
      const document = target.documentEvidence;
      lines.push(
        `- document root: ${toMarkdownTextPath(document.rootPath)}`,
        `- source type: ${document.sourceType}`,
        `- files inspected: ${document.files.length}`,
        `- total size: ${formatBytes(document.totalBytes)}`,
        `- required files missing: ${document.requiredFilesMissing.length}`,
        `- required files unverified: ${document.requiredFilesUnverified?.length ?? 0}`,
        `- forbidden file matches: ${document.forbiddenFilesPresentCount ?? document.forbiddenFilesPresent.length}`,
        `- forbidden file samples: ${document.forbiddenFilesPresent.length}; truncated ${document.forbiddenFilesPresentSamplesTruncated ? "yes" : "no"}`,
        `- forbidden file matching complete: ${document.forbiddenFileMatchingComplete === false ? "no" : "yes"}`,
        `- forbidden files unverified: ${document.forbiddenFilesUnverified?.length ?? 0}`,
        `- required text missing: ${document.requiredTextMissing.length}`,
        `- required text unverified: ${document.requiredTextUnverified?.length ?? 0}`,
        `- forbidden text matches: ${document.forbiddenTextHits.length}`,
        `- forbidden text unverified: ${document.forbiddenTextUnverified?.length ?? 0}`,
        `- placeholder signals: ${document.placeholderHits.length}`,
        `- directory discovery errors: ${document.discoveryErrors.length}`,
        `- directory discovery limitations: ${document.discoveryLimitationCount ?? document.discoveryLimitations?.length ?? 0}`,
        `- capture limitations: ${document.captureLimitationCount ?? document.captureLimitations?.length ?? 0}`,
        `- evidence complete: ${document.incomplete ? "no" : "yes"}`,
        `- budget usage: ${document.budgetUsage?.directoriesVisited ?? 0} director(ies), ${document.budgetUsage?.hashBytesRead ?? 0} hash byte(s), ${document.budgetUsage?.extractedTextChars ?? 0} extracted character(s), ${document.budgetUsage?.toolCalls ?? 0} tool call(s), ${document.budgetUsage?.toolElapsedMs ?? 0}ms tool time`,
        `- tools: pdfinfo ${document.tools.pdfinfo ? "yes" : "no"}, pdftotext ${document.tools.pdftotext ? "yes" : "no"}, pdftoppm ${document.tools.pdftoppm ? "yes" : "no"}, unzip ${document.tools.unzip ? "yes" : "no"}`,
        `- truncated: ${document.truncated ? "yes" : "no"}`
      );
      if (document.error) lines.push(`- error: ${escapeMarkdownText(singleLine(document.error, 240))}`);
      if (document.discoveryLimitations && document.discoveryLimitations.length > 0) {
        lines.push("- inventory limitations:");
        for (const limitation of document.discoveryLimitations.slice(0, 12)) {
          lines.push(`  - ${escapeMarkdownText(singleLine(limitation, 240))}`);
        }
      }
      if (document.captureLimitations && document.captureLimitations.length > 0) {
        lines.push("- capture limitations:");
        for (const limitation of document.captureLimitations.slice(0, 12)) {
          lines.push(`  - ${escapeMarkdownText(singleLine(limitation, 240))}`);
        }
      }
      if (document.files.length > 0) {
        lines.push("- files:");
        for (const file of document.files) {
          const pages = file.pdfPageCount !== undefined ? `, ${file.pdfPageCount} page(s)` : "";
          const extraction = file.textExtractionStatus === "not-applicable"
            ? ""
            : `, text extraction ${file.textExtractionStatus}${file.extractionAvailable ? ` (${file.textLength} chars)` : ""}`;
          const hash = file.hashStatus === "complete" ? `sha256 ${file.sha256.slice(0, 16)}` : `hash ${file.hashStatus}`;
          lines.push(`  - ${toMarkdownTextPath(file.path)} (${file.kind}, ${formatBytes(file.sizeBytes)}${pages}${extraction}, ${hash})`);
          for (const limitation of file.textExtractionLimitations ?? []) {
            lines.push(`    - text extraction limitation: ${escapeMarkdownText(singleLine(limitation, 200))}`);
          }
          if (file.pdfMetadata !== "not-applicable") lines.push(`    - PDF metadata: ${file.pdfMetadata}`);
          if (file.pdfPageSize) lines.push(`    - PDF page size: ${escapeMarkdownText(singleLine(file.pdfPageSize, 200))}${file.pdfA4 === undefined ? "" : `; A4 ${file.pdfA4 ? "yes" : "no"}`}`);
          if (file.pdfRender) {
            lines.push(`    - PDF render: ${file.pdfRender.mode}; ${file.pdfRender.artifacts.length} artifact(s), ${file.pdfRender.failures.length} failure(s), truncated ${file.pdfRender.truncated ? "yes" : "no"}`);
            if (file.pdfRender.unavailableReason) lines.push(`    - PDF render unavailable: ${escapeMarkdownText(singleLine(file.pdfRender.unavailableReason, 200))}`);
            for (const artifact of file.pdfRender.artifacts) {
              lines.push(`    - rendered page ${artifact.page}: [artifact](${toReportArtifactLink(report, artifact.artifactPath)})`);
            }
            if (file.pdfRender.failures.length > 0) {
              lines.push(`    - failed render pages: ${file.pdfRender.failures.map((failure) => `${failure.page} (${failure.reason})`).join(", ")}`);
            }
          }
          if (file.archiveIntegrity !== "not-applicable") lines.push(`    - archive integrity: ${file.archiveIntegrity}`);
          if (file.error) lines.push(`    - inspection error: ${escapeMarkdownText(singleLine(file.error, 200))}`);
        }
      }
    }
    for (const evidence of target.browserEvidence) {
      lines.push(
        `- ${evidence.viewport.name}: [screenshot](${toMarkdownPath(evidence.screenshotPath)})`,
        `  - final URL: ${evidence.dom.finalUrl}`,
        `  - visual entropy: ${evidence.visual.entropy.toFixed(2)}`,
        `  - scroll FPS: ${evidence.performance.scrollTested ? `${evidence.performance.averageFps.toFixed(1)} at ${evidence.performance.cpuThrottleRate}x CPU` : "not tested"}`,
        `  - click transition FPS: ${formatTransitionSummary(evidence.interactionExploration.attempted)}`,
        `  - text overlaps: ${evidence.dom.textOverlaps.length}`,
        `  - muted images: ${evidence.dom.mutedImages.length}`,
        `  - duplicate visuals: ${evidence.dom.duplicateVisuals.length}`,
        `  - heavy effects: ${evidence.dom.heavyEffects.length}`,
        `  - layout imbalances: ${evidence.dom.layoutImbalances.length}`,
        `  - navigation clutter: ${evidence.dom.navigationClutter.length}`,
        `  - navigation items: ${evidence.dom.navigationItems.length}`,
        `  - menu toggles: ${evidence.dom.menuToggleCandidates.length}`,
        `  - menu revealed labels: ${formatMenuRevealSummary(evidence.dom.menuToggleCandidates)}`,
        `  - confusing copy phrases: ${evidence.dom.confusingCopy.length}`,
        `  - copy surfaces: ${evidence.dom.copySurfaces.length}`,
        `  - interactions tried: ${evidence.interactionExploration.attempted.length}`,
        `  - hover stability issues: ${evidence.interactionExploration.hoverStabilityIssues.length}`,
        `  - customer journeys tried: ${evidence.customerJourneyExploration.journeys.length}`,
        `  - customer journey endings: ${formatJourneySummary(evidence.customerJourneyExploration.journeys)}`,
        `  - console events: ${evidence.consoleEvents.length}`,
        `  - failed requests: ${evidence.failedRequests.length}`
      );
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

function renderVisualReview(report: QAReport): string[] {
  const lines: string[] = [];

  for (const target of report.targets) {
    const targetLines: string[] = [];

    for (const evidence of target.browserEvidence) {
      const inspectable = sortFindings(target.findings.filter((finding) =>
        finding.viewport === evidence.viewport.name && isInspectableVisualFinding(finding)
      ));

      if (inspectable.length === 0) continue;

      targetLines.push(`- ${evidence.viewport.name}: [screenshot](${toMarkdownPath(evidence.screenshotPath)})`);
      for (const finding of inspectable) {
        const sample = finding.evidence
          ?.filter((item) => item !== evidence.screenshotPath)
          .slice(0, 2)
          .map(toMarkdownPath)
          .join("; ");
        targetLines.push(`  - [${finding.severity.toUpperCase()}] ${finding.title}: ${finding.detail}`);
        if (sample) targetLines.push(`    - Inspect: ${sample}`);
      }
    }

    if (targetLines.length > 0) {
      lines.push(`### ${escapeMarkdownText(singleLine(target.target.id, 240))}`, "", ...targetLines, "");
    }
  }

  return lines;
}

function isInspectableVisualFinding(finding: Finding): boolean {
  if (finding.category === "visual" || finding.category === "responsive" || finding.category === "accessibility") {
    return true;
  }

  return finding.category === "performance" && /jank|visual/i.test(finding.title);
}

function formatTransitionSummary(attempts: QAReport["targets"][number]["browserEvidence"][number]["interactionExploration"]["attempted"]): string {
  const tested = attempts
    .map((attempt) => attempt.transitionPerformance)
    .filter((performance): performance is NonNullable<typeof performance> => Boolean(performance?.tested));

  if (tested.length === 0) return "not tested";

  const averageFps = Math.min(...tested.map((performance) => performance.averageFps));
  const worstFrame = Math.max(...tested.map((performance) => performance.worstFrameMs));
  const cpuThrottle = Math.max(...tested.map((performance) => performance.cpuThrottleRate));
  return `${averageFps.toFixed(1)} min average at ${cpuThrottle}x CPU, worst frame ${worstFrame}ms`;
}

function formatMenuRevealSummary(toggles: QAReport["targets"][number]["browserEvidence"][number]["dom"]["menuToggleCandidates"]): string {
  const labels = Array.from(new Set(toggles.flatMap((toggle) => toggle.revealedLabels ?? []))).slice(0, 10);
  return labels.length > 0 ? labels.join(", ") : "none detected";
}

function formatJourneySummary(journeys: QAReport["targets"][number]["browserEvidence"][number]["customerJourneyExploration"]["journeys"]): string {
  if (journeys.length === 0) return "none";

  const counts = journeys.reduce((summary, journey) => {
    summary.set(journey.endedReason, (summary.get(journey.endedReason) || 0) + 1);
    return summary;
  }, new Map<string, number>());

  return Array.from(counts.entries())
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.trimEnd().split("\n").length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function renderFinding(finding: Finding): string[] {
  const scope = [finding.targetId, finding.viewport].filter(Boolean).join(" / ");
  const lines = [
    `### [${finding.severity.toUpperCase()}] ${escapeMarkdownText(singleLine(finding.title, 500))}`,
    "",
    `- Category: ${finding.category}`,
    scope ? `- Scope: ${escapeMarkdownText(singleLine(scope, 240))}` : undefined,
    `- Detail: ${escapeMarkdownText(singleLine(finding.detail, 2_000))}`,
    `- Recommendation: ${escapeMarkdownText(singleLine(finding.recommendation, 2_000))}`
  ].filter((line): line is string => Boolean(line));

  if (finding.evidence && finding.evidence.length > 0) {
    lines.push(`- Evidence: ${finding.evidence.map((item) => escapeMarkdownText(singleLine(toMarkdownPath(item), 1_000))).join(", ")}`);
  }

  return lines;
}

function toMarkdownPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function toMarkdownTextPath(filePath: string): string {
  return escapeMarkdownText(singleLine(toMarkdownPath(filePath), 1_000));
}

function toReportArtifactLink(report: QAReport, artifactPath: string): string {
  const target = report.reportPath
    ? path.relative(path.dirname(report.reportPath), artifactPath)
    : artifactPath;
  return toMarkdownPath(target).split("/").map(encodeMarkdownPathSegment).join("/");
}

function encodeMarkdownPathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function escapeMarkdownText(value: string): string {
  return value.replace(/([\\`*_[\]{}()<>#!|])/g, "\\$1");
}

function singleLine(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, Math.max(0, maxLength - 3))}...` : normalized;
}
