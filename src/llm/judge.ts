import type {
  DocumentEvidence,
  Finding,
  QAReport,
  QAunxiConfig,
  QaCheckModule,
  TargetResult
} from "../core/types.ts";

export interface LlmJudge {
  review(input: LlmReviewInput): Promise<Finding[]>;
}

export interface LlmReviewInput {
  config: QAunxiConfig;
  activeStandards?: string[];
  checkModules?: QaCheckModule[];
  partialReport: Pick<QAReport, "runId" | "mode" | "projectName" | "startedAt" | "summary">;
  targetResults: TargetResult[];
}

export function compactForJudge(input: LlmReviewInput): unknown {
  const hasDocumentTarget = input.partialReport.mode === "document-qa" ||
    input.targetResults.some((targetResult) => targetResult.target.kind === "document" || targetResult.documentEvidence);

  return {
    mode: input.partialReport.mode,
    profile: input.config.profile,
    checkModules: input.checkModules ?? [],
    projectName: hasDocumentTarget ? "Document review" : input.partialReport.projectName,
    runId: hasDocumentTarget ? "document-run" : input.partialReport.runId,
    activeStandards: hasDocumentTarget ? [] : input.activeStandards ?? [],
    deterministicSummary: input.partialReport.summary,
    targets: input.targetResults.map((targetResult, targetIndex) => {
      const isDocumentTarget = targetResult.target.kind === "document" || Boolean(targetResult.documentEvidence);
      return {
      id: isDocumentTarget ? `document-target-${targetIndex + 1}` : targetResult.target.id,
      kind: targetResult.target.kind,
      url: targetResult.target.kind === "web" ? targetResult.target.url : undefined,
      productContext: targetResult.target.kind === "web" ? targetResult.target.productContext : undefined,
      audience: targetResult.target.kind === "web" ? targetResult.target.audience : undefined,
      path: targetResult.target.kind === "repo" && !isDocumentTarget ? targetResult.target.path : undefined,
      deterministicFindings: targetResult.findings.map((finding) => isDocumentTarget
        ? {
            severity: finding.severity,
            category: finding.category
          }
        : {
            severity: finding.severity,
            category: finding.category,
            title: finding.title,
            detail: finding.detail,
            evidence: finding.evidence
          }),
      observations: isDocumentTarget ? [] : targetResult.browserEvidence.map((evidence) => ({
        viewport: evidence.viewport,
        screenshotPath: evidence.screenshotPath,
        finalUrl: evidence.dom.finalUrl,
        title: evidence.dom.title,
        h1: evidence.dom.h1,
        textLength: evidence.dom.textLength,
        visibleTextSample: evidence.dom.visibleTextSample.slice(0, 4_000),
        copySurfaces: evidence.dom.copySurfaces.map((surface) => ({
          role: surface.role,
          label: surface.label,
          text: surface.text.slice(0, 1_200),
          actions: surface.actions,
          links: surface.links,
          rect: surface.rect,
          areaRatio: surface.areaRatio,
          aboveFold: surface.aboveFold
        })),
        visual: evidence.visual,
        consoleErrorCount: evidence.consoleEvents.filter((event) => event.type === "error").length,
        flowErrors: evidence.flowErrors,
        failedRequestCount: evidence.failedRequests.length,
        riskyResponseCount: evidence.riskyResponses.length,
        accessibility: {
          unnamedButtons: evidence.dom.unnamedButtons,
          unlabeledInputs: evidence.dom.unlabeledInputs,
          imagesMissingAlt: evidence.dom.imagesMissingAlt,
          tinyTapTargets: evidence.dom.tinyTapTargets
        },
        responsive: {
          hasHorizontalOverflow: evidence.dom.hasHorizontalOverflow,
          documentWidth: evidence.dom.documentWidth,
          viewportWidth: evidence.dom.viewportWidth
        },
        interactionOutcomes: evidence.interactionExploration.attempted.map((attempt) => ({
          label: attempt.label,
          tag: attempt.tag,
          href: attempt.href,
          ok: attempt.ok,
          changedUrl: attempt.changedUrl,
          changedText: attempt.changedText,
          beforeUrl: attempt.beforeUrl,
          afterUrl: attempt.afterUrl,
          primaryActionShift: attempt.primaryActionShift
        })),
        customerJourneys: evidence.customerJourneyExploration.journeys.map((journey) => ({
          entryLabel: journey.entryLabel,
          inferredGoal: journey.inferredGoal,
          ok: journey.ok,
          endedReason: journey.endedReason,
          steps: journey.steps.map((step) => ({
            actionLabel: step.actionLabel,
            beforeUrl: step.beforeUrl,
            afterUrl: step.afterUrl,
            changedUrl: step.changedUrl,
            changedText: step.changedText,
            continuationActions: step.continuationActions,
            pageErrors: step.pageErrors
          }))
        }))
      })),
      repoEvidence: !isDocumentTarget && targetResult.repoEvidence
        ? {
            rootPath: targetResult.repoEvidence.rootPath,
            gitAvailable: targetResult.repoEvidence.gitAvailable,
            status: targetResult.repoEvidence.status,
            diff: targetResult.repoEvidence.diff,
            excerpts: targetResult.repoEvidence.excerpts,
            truncated: targetResult.repoEvidence.truncated,
            ignoredDirs: targetResult.repoEvidence.ignoredDirs
          }
        : undefined,
      codexSessionEvidence: !isDocumentTarget && targetResult.codexSessionEvidence
        ? {
            codexHome: targetResult.codexSessionEvidence.codexHome,
            cwd: targetResult.codexSessionEvidence.cwd,
            sessionId: targetResult.codexSessionEvidence.sessionId,
            threadId: targetResult.codexSessionEvidence.threadId,
            sourcePath: targetResult.codexSessionEvidence.sourcePath,
            sourceFound: targetResult.codexSessionEvidence.sourceFound,
            hookEvent: targetResult.codexSessionEvidence.hookEvent,
            sessionMeta: targetResult.codexSessionEvidence.sessionMeta,
            activeStandards: targetResult.codexSessionEvidence.activeStandards,
            userPrompts: targetResult.codexSessionEvidence.userPrompts.slice(-12),
            assistantMessages: targetResult.codexSessionEvidence.assistantMessages.slice(-12),
            plans: targetResult.codexSessionEvidence.plans.slice(-8),
            commands: targetResult.codexSessionEvidence.commands.slice(-40),
            toolCalls: targetResult.codexSessionEvidence.toolCalls.slice(-40),
            fileChanges: targetResult.codexSessionEvidence.fileChanges.slice(-40),
            truncated: targetResult.codexSessionEvidence.truncated
          }
        : undefined,
      documentEvidence: targetResult.documentEvidence
        ? compactDocumentEvidence(targetResult.documentEvidence)
        : undefined
      };
    })
  };
}

function compactDocumentEvidence(evidence: DocumentEvidence): unknown {
  const renders = evidence.files.flatMap((file) => file.pdfRender ? [file.pdfRender] : []);

  return {
    sourceType: evidence.sourceType,
    fileCount: evidence.files.length,
    totalBytes: evidence.totalBytes,
    requiredFilesMissingCount: evidence.requiredFilesMissing.length,
    requiredFilesUnverifiedCount: evidence.requiredFilesUnverified.length,
    forbiddenFilesPresentCount: evidence.forbiddenFilesPresentCount ?? evidence.forbiddenFilesPresent.length,
    forbiddenFilesPresentSamplesTruncated: evidence.forbiddenFilesPresentSamplesTruncated ?? false,
    forbiddenFileMatchingComplete: evidence.forbiddenFileMatchingComplete ?? true,
    forbiddenFilesUnverifiedCount: evidence.forbiddenFilesUnverified.length,
    requiredTextMissingCount: evidence.requiredTextMissing.length,
    requiredTextUnverifiedCount: evidence.requiredTextUnverified.length,
    forbiddenTextHitCount: evidence.forbiddenTextHits.length,
    forbiddenTextUnverifiedCount: evidence.forbiddenTextUnverified.length,
    placeholderHitCount: evidence.placeholderHits.length,
    discoveryErrorCount: evidence.discoveryErrors.length,
    discoveryLimitationCount: evidence.discoveryLimitationCount,
    captureLimitationCount: evidence.captureLimitationCount,
    captureFailed: Boolean(evidence.error),
    incomplete: evidence.incomplete,
    truncated: evidence.truncated,
    tools: evidence.tools,
    budgetUsage: {
      directoriesVisited: evidence.budgetUsage.directoriesVisited,
      hashBytesRead: evidence.budgetUsage.hashBytesRead,
      extractedTextChars: evidence.budgetUsage.extractedTextChars,
      toolCalls: evidence.budgetUsage.toolCalls,
      toolElapsedMs: evidence.budgetUsage.toolElapsedMs
    },
    hashStatusCounts: {
      complete: evidence.files.filter((file) => file.hashStatus === "complete").length,
      skippedFileLimit: evidence.files.filter((file) => file.hashStatus === "skipped-file-limit").length,
      skippedBudget: evidence.files.filter((file) => file.hashStatus === "skipped-budget").length,
      unavailable: evidence.files.filter((file) => file.hashStatus === "unavailable").length
    },
    renderCounts: {
      requestedFileCount: renders.length,
      artifactCount: renders.reduce((count, render) => count + render.artifacts.length, 0),
      failureCount: renders.reduce((count, render) => count + render.failures.length, 0),
      unavailableFileCount: renders.filter((render) => Boolean(render.unavailableReason)).length,
      truncatedFileCount: renders.filter((render) => render.truncated).length
    },
    files: evidence.files.map((file) => ({
      extension: file.extension,
      kind: file.kind,
      sizeBytes: file.sizeBytes,
      hashStatus: file.hashStatus,
      hashBytes: file.hashBytes,
      readable: file.readable,
      hasInspectionError: Boolean(file.error),
      extractionAvailable: file.extractionAvailable,
      textExtractionStatus: file.textExtractionStatus,
      textExtractionLimitationCount: file.textExtractionLimitations.length,
      textLength: file.textLength,
      textTruncated: file.textTruncated,
      pdfPageCount: file.pdfPageCount,
      pdfA4: file.pdfA4,
      pdfMetadata: file.pdfMetadata,
      pdfRender: file.pdfRender
        ? {
            mode: file.pdfRender.mode,
            pageCap: file.pdfRender.pageCap,
            eligiblePageCount: file.pdfRender.eligiblePageCount,
            attemptedPageCount: file.pdfRender.attemptedPages.length,
            artifactCount: file.pdfRender.artifacts.length,
            failureCount: file.pdfRender.failures.length,
            truncated: file.pdfRender.truncated,
            unavailable: Boolean(file.pdfRender.unavailableReason)
          }
        : undefined,
      archiveIntegrity: file.archiveIntegrity
    }))
  };
}
