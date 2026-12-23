import { afterEach, describe, it, mock } from "node:test";
import { expect } from "./expect.ts";
import type { BrowserEvidence, QAunxiConfig, TargetResult } from "../core/types.ts";
import { compactForJudge } from "../llm/judge.ts";
import { createOpenAIJudgeFromEnv, createResponse, OpenAIJudge, responseOutputText, systemPrompt } from "../llm/openaiJudge.ts";
import { DEFAULT_OPENAI_MODEL, DEFAULT_OPENAI_MODEL_ENV } from "../llm/defaults.ts";

describe("createOpenAIJudgeFromEnv", () => {
  it("uses the default model when the model env var is unset", () => {
    const previousApiKey = process.env.OPENAI_API_KEY;
    const previousModel = process.env[DEFAULT_OPENAI_MODEL_ENV];

    process.env.OPENAI_API_KEY = "test-key";
    delete process.env[DEFAULT_OPENAI_MODEL_ENV];

    try {
      const judge = createOpenAIJudgeFromEnv("OPENAI_API_KEY", DEFAULT_OPENAI_MODEL_ENV);
      expect((judge as unknown as { model: string }).model).toBe(DEFAULT_OPENAI_MODEL);
    } finally {
      restoreEnv("OPENAI_API_KEY", previousApiKey);
      restoreEnv(DEFAULT_OPENAI_MODEL_ENV, previousModel);
    }
  });

  it("instructs web review to judge contextual product relevance instead of phrase lists", () => {
    const prompt = systemPrompt("web-ui-ux");

    expect(prompt).toContain("not a phrase blacklist");
    expect(prompt).toContain("Inspect every public surface");
    expect(prompt).toContain("Do not require an exact forbidden phrase");
    expect(prompt).toContain("judge contextual product relevance");
    expect(prompt).toContain("outside product QA perspective");
    expect(prompt).toContain("not only whether it is technically valid");
    expect(prompt).toContain("irrelevant browser/local storage or implementation details");
    expect(prompt).toContain("flag them only when they affect the visible journey");
  });

  it("instructs session reviews to match each completion claim to the evidence it needs", () => {
    for (const mode of ["codex-session", "post-run"] as const) {
      const prompt = systemPrompt(mode);
      expect(prompt).toContain("Check every completion claim against the evidence it needs");
      expect(prompt).toContain("a visual change needs a screenshot");
      expect(prompt).toContain("'live' needs a visit or fetch of the live result");
      expect(prompt).toContain("judge fit for the reader");
    }
    expect(systemPrompt("codex-session")).toContain("Codex or Claude Code");
  });

  it("instructs post-run review to compare agent intent with rendered output", () => {
    const prompt = systemPrompt("post-run");

    expect(prompt).toContain("completed coding-agent run");
    expect(prompt).toContain("actual rendered output");
    expect(prompt).toContain("what the user asked for");
    expect(prompt).toContain("what the agent claimed or changed");
    expect(prompt).toContain("browser evidence from the real app/site");
    expect(prompt).toContain("visible result misses the mark");
  });

  it("instructs visual QA review to judge ordered screenshots without assuming interaction evidence", () => {
    const prompt = systemPrompt("visual-qa");

    expect(prompt).toContain("screenshot-only visual QA pass");
    expect(prompt).toContain("ordered screenshots");
    expect(prompt).toContain("Do not assume interaction");
    expect(prompt).toContain("which screenshot or viewport");
  });

  it("passes product context, learned standards, copy surfaces, and interactions to the judge", () => {
    const compact = compactForJudge({
      config: buildConfig(),
      activeStandards: ["Public copy must support the paid product vision."],
      partialReport: {
        runId: "run-1",
        mode: "web-ui-ux",
        projectName: "Surface Test",
        startedAt: "2026-01-01T00:00:00.000Z",
        summary: {
          status: "pass",
          findingCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 }
        }
      },
      targetResults: [
        {
          target: {
            id: "web",
            kind: "web",
            url: "https://example.com",
            productContext: "AI language-learning product with multiple languages planned.",
            audience: "Consumers evaluating a paid learning product."
          },
          browserEvidence: [buildBrowserEvidence()],
          findings: []
        } satisfies TargetResult
      ]
    }) as {
      activeStandards: string[];
      targets: Array<{
        productContext?: string;
        audience?: string;
        observations: Array<{
          copySurfaces: Array<{ role: string; text: string; actions: string[] }>;
          interactionOutcomes: Array<{ label: string; primaryActionShift?: { deltaY: number } }>;
        }>;
      }>;
    };

    expect(compact.activeStandards).toContain("Public copy must support the paid product vision.");
    expect(compact.targets[0].productContext).toContain("multiple languages");
    expect(compact.targets[0].audience).toContain("paid learning product");
    expect(compact.targets[0].observations[0].copySurfaces[0]).toMatchObject({
      role: "footer",
      actions: ["Start trial"]
    });
    expect(compact.targets[0].observations[0].copySurfaces[0].text).toContain("Internal launch note");
    expect(compact.targets[0].observations[0].interactionOutcomes[0]).toMatchObject({
      label: "Explain with AI",
      primaryActionShift: { deltaY: 120 }
    });
  });

  it("sends only anonymous structural document metadata to the judge", () => {
    const sensitive = {
      project: "SENSITIVE_DOCUMENT_PROJECT",
      runId: "SENSITIVE_DOCUMENT_RUN_ID",
      outputDir: "/private/customer/SENSITIVE_DOCUMENT_OUTPUT_DIR",
      targetId: "SENSITIVE_DOCUMENT_TARGET_ID",
      root: "/private/customer/SENSITIVE_DOCUMENT_ROOT",
      filename: "SENSITIVE_CLIENT_FILENAME.pdf",
      hash: "SENSITIVE_DOCUMENT_SHA256",
      requiredFileRule: "SENSITIVE_REQUIRED_FILE_RULE",
      requiredFileMissing: "SENSITIVE_REQUIRED_FILE_MISSING",
      requiredFileUnverified: "SENSITIVE_REQUIRED_FILE_UNVERIFIED",
      forbiddenFileRule: "SENSITIVE_FORBIDDEN_FILE_RULE",
      forbiddenFileMatch: "SENSITIVE_FORBIDDEN_FILE_MATCH",
      forbiddenFileUnverified: "SENSITIVE_FORBIDDEN_FILE_UNVERIFIED",
      allowedExtensionRule: "SENSITIVE_ALLOWED_EXTENSION_RULE",
      requiredTextRule: "SENSITIVE_REQUIRED_TEXT_RULE",
      requiredTextHit: "SENSITIVE_REQUIRED_TEXT_HIT",
      requiredTextMissing: "SENSITIVE_REQUIRED_TEXT_MISSING",
      requiredTextUnverified: "SENSITIVE_REQUIRED_TEXT_UNVERIFIED",
      forbiddenTextRule: "SENSITIVE_FORBIDDEN_TEXT_RULE",
      forbiddenTextHit: "SENSITIVE_FORBIDDEN_TEXT_HIT",
      forbiddenTextUnverified: "SENSITIVE_FORBIDDEN_TEXT_UNVERIFIED",
      placeholder: "SENSITIVE_PLACEHOLDER_HIT",
      discoveryError: "SENSITIVE_DISCOVERY_ERROR",
      discoveryLimitation: "SENSITIVE_DISCOVERY_LIMITATION",
      captureLimitation: "SENSITIVE_CAPTURE_LIMITATION",
      extractionLimitation: "SENSITIVE_EXTRACTION_LIMITATION",
      renderArtifactOne: "/private/customer/SENSITIVE_RENDER_ARTIFACT_ONE.png",
      renderArtifactTwo: "/private/customer/SENSITIVE_RENDER_ARTIFACT_TWO.png",
      renderUnavailableReason: "SENSITIVE_RENDER_UNAVAILABLE_REASON",
      fileError: "SENSITIVE_FILE_ERROR",
      targetError: "SENSITIVE_TARGET_ERROR",
      findingTitle: "SENSITIVE_FINDING_TITLE",
      findingDetail: "SENSITIVE_FINDING_DETAIL",
      findingRecommendation: "SENSITIVE_FINDING_RECOMMENDATION",
      findingEvidence: "SENSITIVE_FINDING_EVIDENCE",
      standard: "SENSITIVE_LEARNED_STANDARD",
      pdfPageSize: "SENSITIVE_PDF_PAGE_SIZE",
      repoRoot: "/private/customer/SENSITIVE_REPO_ROOT",
      repoStatus: "SENSITIVE_REPO_STATUS",
      repoDiff: "SENSITIVE_REPO_DIFF",
      repoExcerptPath: "SENSITIVE_REPO_EXCERPT_PATH",
      repoExcerptContent: "SENSITIVE_REPO_EXCERPT_CONTENT",
      codexHome: "/private/customer/SENSITIVE_CODEX_HOME",
      codexCwd: "/private/customer/SENSITIVE_CODEX_CWD",
      codexPrompt: "SENSITIVE_CODEX_PROMPT",
      browserScreenshot: "/private/customer/SENSITIVE_BROWSER_SCREENSHOT.png",
      browserText: "SENSITIVE_BROWSER_TEXT"
    };
    const sensitiveRuleNumbers = [9_876_543_210_123, 8_765_432_101_234, 7_654_321_012_345, 6_543_210_123_456];
    const target = {
      id: sensitive.targetId,
      kind: "document" as const,
      path: sensitive.root,
      requiredFiles: [sensitive.requiredFileRule],
      forbiddenFiles: [sensitive.forbiddenFileRule],
      requiredText: [sensitive.requiredTextRule],
      forbiddenText: [sensitive.forbiddenTextRule],
      allowedExtensions: [sensitive.allowedExtensionRule],
      maxTotalBytes: sensitiveRuleNumbers[0],
      maxFileBytes: sensitiveRuleNumbers[1],
      minPdfPages: sensitiveRuleNumbers[2],
      maxPdfPages: sensitiveRuleNumbers[3],
      requireA4: true,
      render: "samples" as const
    };
    const browserEvidence = buildBrowserEvidence();
    browserEvidence.screenshotPath = sensitive.browserScreenshot;
    browserEvidence.dom.visibleTextSample = sensitive.browserText;
    const compact = compactForJudge({
      config: {
        ...buildConfig(),
        mode: "document-qa",
        profile: "document",
        projectName: sensitive.project,
        outputDir: sensitive.outputDir,
        targets: [target]
      },
      activeStandards: [sensitive.standard],
      partialReport: {
        runId: sensitive.runId,
        mode: "document-qa",
        projectName: sensitive.project,
        startedAt: "2026-01-01T00:00:00.000Z",
        summary: {
          status: "fail",
          findingCounts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }
        }
      },
      targetResults: [{
        target,
        browserEvidence: [browserEvidence],
        repoEvidence: {
          targetId: sensitive.targetId,
          rootPath: sensitive.repoRoot,
          gitAvailable: true,
          status: sensitive.repoStatus,
          diff: sensitive.repoDiff,
          excerpts: [{
            path: sensitive.repoExcerptPath,
            content: sensitive.repoExcerptContent,
            truncated: false
          }],
          truncated: false,
          ignoredDirs: [],
          durationMs: 1
        },
        codexSessionEvidence: {
          targetId: sensitive.targetId,
          codexHome: sensitive.codexHome,
          cwd: sensitive.codexCwd,
          sourceFound: true,
          userPrompts: [{ text: sensitive.codexPrompt }],
          assistantMessages: [],
          plans: [],
          commands: [],
          toolCalls: [],
          fileChanges: [],
          hookPrompts: [],
          activeStandards: [sensitive.standard],
          truncated: false,
          durationMs: 1
        },
        documentEvidence: {
          targetId: sensitive.targetId,
          rootPath: sensitive.root,
          sourceType: "directory",
          files: [{
            path: sensitive.filename,
            extension: ".pdf",
            kind: "pdf",
            sizeBytes: 4_096,
            sha256: sensitive.hash,
            hashStatus: "skipped-budget",
            hashBytes: 2_048,
            readable: false,
            extractionAvailable: true,
            textExtractionStatus: "partial",
            textExtractionLimitations: [sensitive.extractionLimitation],
            textLength: 321,
            textTruncated: true,
            requiredTextHits: [sensitive.requiredTextHit],
            forbiddenTextHits: [sensitive.forbiddenTextHit],
            placeholderHits: [sensitive.placeholder],
            pdfPageCount: 3,
            pdfPageSize: sensitive.pdfPageSize,
            pdfA4: false,
            pdfMetadata: "fail",
            pdfRender: {
              mode: "samples",
              pageCap: 24,
              eligiblePageCount: 3,
              attemptedPages: [1, 2, 3],
              artifacts: [
                { page: 1, artifactPath: sensitive.renderArtifactOne },
                { page: 3, artifactPath: sensitive.renderArtifactTwo }
              ],
              failures: [{ page: 2, reason: "tool-failed" }],
              truncated: true,
              unavailableReason: sensitive.renderUnavailableReason
            },
            archiveIntegrity: "fail",
            error: sensitive.fileError
          }],
          totalBytes: 4_096,
          requiredFilesMissing: [sensitive.requiredFileMissing],
          requiredFilesUnverified: [sensitive.requiredFileUnverified],
          forbiddenFilesPresent: [sensitive.forbiddenFileMatch],
          forbiddenFilesPresentCount: 17,
          forbiddenFilesPresentSamplesTruncated: true,
          forbiddenFileMatchingComplete: true,
          forbiddenFilesUnverified: [sensitive.forbiddenFileUnverified],
          requiredTextMissing: [sensitive.requiredTextMissing],
          requiredTextUnverified: [sensitive.requiredTextUnverified],
          forbiddenTextHits: [sensitive.forbiddenTextHit],
          forbiddenTextUnverified: [sensitive.forbiddenTextUnverified],
          placeholderHits: [sensitive.placeholder],
          discoveryErrors: [sensitive.discoveryError],
          discoveryLimitations: [sensitive.discoveryLimitation],
          discoveryLimitationCount: 5,
          captureLimitations: [sensitive.captureLimitation],
          captureLimitationCount: 6,
          incomplete: true,
          budgetUsage: {
            directoriesVisited: 7,
            hashBytesRead: 8_192,
            extractedTextChars: 321,
            toolCalls: 4,
            toolElapsedMs: 55
          },
          tools: { pdfinfo: true, pdftotext: true, pdftoppm: true, unzip: false },
          durationMs: 9,
          truncated: true,
          error: sensitive.targetError
        },
        findings: [{
          id: "documents:invalid",
          targetId: sensitive.targetId,
          severity: "high",
          category: "document",
          title: sensitive.findingTitle,
          detail: sensitive.findingDetail,
          recommendation: sensitive.findingRecommendation,
          evidence: [sensitive.findingEvidence]
        }]
      } satisfies TargetResult]
    }) as {
      runId: string;
      projectName: string;
      activeStandards: string[];
      targets: Array<{
        id: string;
        observations: unknown[];
        repoEvidence?: unknown;
        codexSessionEvidence?: unknown;
        deterministicFindings: Array<Record<string, unknown>>;
        documentEvidence: {
          fileCount: number;
          totalBytes: number;
          requiredFilesMissingCount: number;
          requiredFilesUnverifiedCount: number;
          forbiddenFilesPresentCount: number;
          forbiddenFilesPresentSamplesTruncated: boolean;
          forbiddenFileMatchingComplete: boolean;
          forbiddenFilesUnverifiedCount: number;
          requiredTextMissingCount: number;
          requiredTextUnverifiedCount: number;
          forbiddenTextHitCount: number;
          forbiddenTextUnverifiedCount: number;
          placeholderHitCount: number;
          discoveryErrorCount: number;
          discoveryLimitationCount: number;
          captureLimitationCount: number;
          captureFailed: boolean;
          incomplete: boolean;
          truncated: boolean;
          budgetUsage: Record<string, number>;
          hashStatusCounts: Record<string, number>;
          renderCounts: Record<string, number>;
          files: Array<Record<string, unknown>>;
        };
      }>;
    };

    const serialized = JSON.stringify(compact);
    for (const value of [...Object.values(sensitive), ...sensitiveRuleNumbers]) {
      expect(serialized).not.toContain(String(value));
    }
    expect(compact).toMatchObject({
      runId: "document-run",
      projectName: "Document review",
      activeStandards: [],
      targets: [{
        id: "document-target-1",
        deterministicFindings: [{
          severity: "high",
          category: "document"
        }],
        observations: [],
        documentEvidence: {
          fileCount: 1,
          totalBytes: 4_096,
          requiredFilesMissingCount: 1,
          requiredFilesUnverifiedCount: 1,
          forbiddenFilesPresentCount: 17,
          forbiddenFilesPresentSamplesTruncated: true,
          forbiddenFileMatchingComplete: true,
          forbiddenFilesUnverifiedCount: 1,
          requiredTextMissingCount: 1,
          requiredTextUnverifiedCount: 1,
          forbiddenTextHitCount: 1,
          forbiddenTextUnverifiedCount: 1,
          placeholderHitCount: 1,
          discoveryErrorCount: 1,
          discoveryLimitationCount: 5,
          captureLimitationCount: 6,
          captureFailed: true,
          incomplete: true,
          truncated: true,
          budgetUsage: {
            directoriesVisited: 7,
            hashBytesRead: 8_192,
            extractedTextChars: 321,
            toolCalls: 4,
            toolElapsedMs: 55
          },
          hashStatusCounts: {
            complete: 0,
            skippedFileLimit: 0,
            skippedBudget: 1,
            unavailable: 0
          },
          renderCounts: {
            requestedFileCount: 1,
            artifactCount: 2,
            failureCount: 1,
            unavailableFileCount: 1,
            truncatedFileCount: 1
          },
          files: [{
            extension: ".pdf",
            kind: "pdf",
            sizeBytes: 4_096,
            hashStatus: "skipped-budget",
            hashBytes: 2_048,
            readable: false,
            hasInspectionError: true,
            extractionAvailable: true,
            textExtractionStatus: "partial",
            textExtractionLimitationCount: 1,
            textLength: 321,
            textTruncated: true,
            pdfPageCount: 3,
            pdfA4: false,
            pdfMetadata: "fail",
            pdfRender: {
              mode: "samples",
              pageCap: 24,
              eligiblePageCount: 3,
              attemptedPageCount: 3,
              artifactCount: 2,
              failureCount: 1,
              truncated: true,
              unavailable: true
            },
            archiveIntegrity: "fail"
          }]
        }
      }]
    });
    expect(compact.targets[0]?.repoEvidence).toBeUndefined();
    expect(compact.targets[0]?.codexSessionEvidence).toBeUndefined();
    expect(Object.keys(compact.targets[0]!.deterministicFindings[0]!)).toEqual(["severity", "category"]);
    expect(Object.keys(compact.targets[0]!.documentEvidence.files[0]!)).toEqual([
      "extension",
      "kind",
      "sizeBytes",
      "hashStatus",
      "hashBytes",
      "readable",
      "hasInspectionError",
      "extractionAvailable",
      "textExtractionStatus",
      "textExtractionLimitationCount",
      "textLength",
      "textTruncated",
      "pdfPageCount",
      "pdfA4",
      "pdfMetadata",
      "pdfRender",
      "archiveIntegrity"
    ]);
  });
});

describe("OpenAI Responses API over fetch", () => {
  afterEach(() => {
    mock.restoreAll();
    mock.timers.reset();
  });

  it("posts the review to /v1/responses with the key, model and input, and parses the findings", async () => {
    const previousBase = process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_BASE_URL;
    const fetchMock = mock.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      id: "resp_1",
      object: "response",
      output: [
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"findings\":[{\"severity\":\"high\",\"title\":\"Broken CTA\"," }, { type: "output_text", text: "\"detail\":\"d\",\"recommendation\":\"r\"}]}" }] }
      ]
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    mock.method(globalThis, "fetch", fetchMock);

    try {
      const judge = new OpenAIJudge("test-key", "test-model");
      const findings = await judge.review({
        config: buildConfig(),
        partialReport: {
          runId: "run-1",
          mode: "web-ui-ux",
          projectName: "Fetch Test",
          startedAt: "2026-01-01T00:00:00.000Z",
          summary: { status: "pass", findingCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 } }
        },
        targetResults: []
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!.arguments;
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
      expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
      const body = JSON.parse(String(init?.body)) as { model: string; input: Array<{ role: string; content: Array<{ type: string; text?: string }> }> };
      expect(body.model).toBe("test-model");
      expect(body.input.map((message) => message.role)).toEqual(["system", "user"]);
      expect(body.input[0]?.content[0]?.text).toContain("You are QAunxi");
      expect(body.input[1]?.content[0]?.text).toContain("Return JSON as");
      expect(findings).toEqual([expect.objectContaining({ severity: "high", title: "Broken CTA", category: "llm" })]);
    } finally {
      restoreEnv("OPENAI_BASE_URL", previousBase);
    }
  });

  it("reports API errors without the key and retries rate limits", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const responses = [
      new Response("{}", { status: 429 }),
      new Response(JSON.stringify({ error: { message: "Incorrect API key provided." } }), { status: 401 })
    ];
    const fetchMock = mock.fn(async () => responses.shift()!);
    mock.method(globalThis, "fetch", fetchMock);

    const pending = createResponse("sk-secret-test-key", { model: "m", input: [] });
    const assertion = expect(pending).rejects.toThrow("OpenAI API request failed: 401 Incorrect API key provided.");
    await runAllTimers();
    await assertion;
    await pending.catch((error: Error) => expect(error.message).not.toContain("sk-secret-test-key"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reads output_text from either the SDK shorthand or the raw output array", () => {
    expect(responseOutputText({ output_text: "a" })).toBe("a");
    expect(responseOutputText({ output: [{ type: "message", content: [{ type: "output_text", text: "b" }, { type: "refusal", refusal: "no" }] }] })).toBe("b");
    expect(responseOutputText(undefined)).toBe("");
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function buildConfig(): QAunxiConfig {
  return {
    mode: "web-ui-ux",
    projectName: "Surface Test",
    outputDir: ".qaunxi/runs",
    targets: [],
    checks: {
      viewports: [{ name: "mobile", width: 390, height: 844, isMobile: true }],
      minTapTargetSize: 32,
      maxConsoleErrors: 0,
      maxFailedRequests: 0,
      maxSafeInteractions: 1,
      maxJourneySeeds: 1,
      maxJourneySteps: 1,
      maxHoverCandidates: 1,
      maxMenuToggles: 1,
      maxVisualScrollScreenshots: 8
    },
    llm: {
      enabled: true,
      provider: "openai",
      apiKeyEnv: "OPENAI_API_KEY",
      model: DEFAULT_OPENAI_MODEL,
      modelEnv: DEFAULT_OPENAI_MODEL_ENV
    },
    learning: {
      enabled: true,
      autoPromoteExplicit: true
    }
  } as unknown as QAunxiConfig;
}

function buildBrowserEvidence(): BrowserEvidence {
  return {
    targetId: "web",
    viewport: { name: "mobile", width: 390, height: 844, isMobile: true },
    screenshotPath: "/tmp/screenshot.png",
    consoleEvents: [],
    pageErrors: [],
    flowErrors: [],
    failedRequests: [],
    riskyResponses: [],
    dom: {
      title: "Example",
      finalUrl: "https://example.com",
      h1: ["Example"],
      textLength: 120,
      visibleTextSample: "Example Internal launch note for conversion path.",
      imageCount: 0,
      imagesMissingAlt: 0,
      buttonCount: 1,
      unnamedButtons: 0,
      inputCount: 0,
      unlabeledInputs: 0,
      tinyTapTargets: 0,
      tinyTapTargetDetails: [],
      textOverlaps: [],
      mutedImages: [],
      duplicateVisuals: [],
      heavyEffects: [],
      layoutImbalances: [],
      navigationClutter: [],
      navigationItems: [],
      menuToggleCandidates: [],
      confusingCopy: [],
      copySurfaces: [
        {
          role: "footer",
          label: "Footer",
          text: "Internal launch note for conversion path.",
          actions: ["Start trial"],
          links: ["Privacy -> /privacy"],
          rect: { x: 0, y: 720, width: 390, height: 124 },
          areaRatio: 0.15,
          aboveFold: true
        }
      ],
      interactionCandidates: [],
      hasHorizontalOverflow: false,
      documentWidth: 390,
      viewportWidth: 390
    },
    visual: {
      width: 390,
      height: 844,
      uniqueColorBuckets: 10,
      entropy: 1,
      mostlyBlank: false,
      darkRatio: 0,
      lightRatio: 0
    },
    performance: {
      scrollTested: false,
      cpuThrottleRate: 1,
      scrollDistance: 0,
      durationMs: 0,
      frameCount: 0,
      averageFps: 0,
      worstFrameMs: 0,
      longFramesOver50Ms: 0
    },
    interactionExploration: {
      attempted: [
        {
          label: "Explain with AI",
          tag: "button",
          action: "click",
          ok: true,
          beforeUrl: "https://example.com/practice",
          afterUrl: "https://example.com/practice",
          changedUrl: false,
          changedText: true,
          primaryActionShift: {
            labelBefore: "Continue",
            labelAfter: "Continue",
            tag: "button",
            beforeY: 600,
            afterY: 720,
            deltaY: 120,
            beforeHeight: 44,
            afterHeight: 44
          }
        }
      ],
      hoverStabilityIssues: [],
      skipped: []
    },
    customerJourneyExploration: {
      journeys: [],
      skipped: []
    },
    durationMs: 1
  };
}

/** Fires pending fake timers until the code under test stops setting new ones, letting promises settle in between. */
async function runAllTimers(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.runAll();
  }
}
