import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import type { QAReport } from "../core/types.ts";
import { renderMarkdownReport } from "../report/markdown.ts";

describe("renderMarkdownReport", () => {
  it("adds a visual review section for inspectable findings", () => {
    const report = {
      runId: "run-1",
      mode: "web-ui-ux",
      projectName: "Example",
      startedAt: "2026-06-01T00:00:00.000Z",
      finishedAt: "2026-06-01T00:00:01.000Z",
      durationMs: 1000,
      summary: {
        status: "fail",
        findingCounts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }
      },
      targets: [
        {
          target: { id: "web", kind: "web", url: "https://example.com" },
          browserEvidence: [
            {
              targetId: "web",
              viewport: { name: "mobile", width: 390, height: 844, isMobile: true },
              screenshotPath: "/tmp/mobile.png",
              consoleEvents: [],
              pageErrors: [],
              flowErrors: [],
              failedRequests: [],
              riskyResponses: [],
              dom: {
                title: "Example",
                finalUrl: "https://example.com",
                h1: [],
                textLength: 0,
                visibleTextSample: "",
                imageCount: 0,
                imagesMissingAlt: 0,
                buttonCount: 0,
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
                copySurfaces: [],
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
                attempted: [],
                hoverStabilityIssues: [],
                skipped: []
              },
              customerJourneyExploration: {
                journeys: [],
                skipped: []
              },
              durationMs: 1
            }
          ],
          findings: [
            {
              id: "web:mobile:text-overlap",
              targetId: "web",
              viewport: "mobile",
              severity: "high",
              category: "visual",
              title: "Visible text overlaps",
              detail: "Text overlaps on the mobile viewport.",
              recommendation: "Fix sticky header spacing.",
              evidence: ['"Learn" overlaps "ExampleLearn"', "/tmp/mobile.png"]
            }
          ]
        }
      ],
      llmFindings: []
    } as unknown as QAReport;

    const markdown = renderMarkdownReport(report);

    expect(markdown).toContain("## Visual Review");
    expect(markdown).toContain("- mobile: [screenshot](/tmp/mobile.png)");
    expect(markdown).toContain("[HIGH] Visible text overlaps");
    expect(markdown).toContain('Inspect: "Learn" overlaps "ExampleLearn"');
  });
});
