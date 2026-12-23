import { describe, it } from "node:test";
import { each, expect } from "./expect.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { codexFindingModules, filterFindingsForModules, selectCheckModules } from "../core/profiles.ts";
import type { Finding, TargetResult } from "../core/types.ts";

describe("review profiles", () => {
  it("maps every session finding the checks emit to a module, so no profile drops it by its category", () => {
    const dir = join(import.meta.dirname, "..", "checks");
    const emitted = new Set<string>();
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
      for (const match of readFileSync(join(dir, file), "utf8").matchAll(/`\$\{evidence\.targetId\}:([a-z-]+)`/g)) emitted.add(match[1]);
    }
    const mapped = new Set(codexFindingModules.map((item) => item.suffix));
    expect(emitted.size > 15).toBe(true);
    expect([...emitted].filter((suffix) => !mapped.has(suffix))).toEqual([]);
  });

  each(["ship-past-failed-check", "untried-command-for-user", "publish-after-no-publish-instruction"] as const, "keeps %s under the quick profile", (suffix) => {
    const kept = filterFindingsForModules([finding(`claude-session:${suffix}`, "code")], selectCheckModules("quick", []));
    expect(kept.length).toBe(1);
  });

  it("routes auto profile to release and privacy checks for publish-sensitive sessions", () => {
    const modules = selectCheckModules("auto", [
      {
        target: { id: "codex-session", kind: "codex-session", cwd: "." },
        browserEvidence: [],
        findings: [],
        repoEvidence: {
          targetId: "repo",
          rootPath: "/tmp/repo",
          gitAvailable: true,
          status: " M README.md",
          diff: "Update docs before commit and push, make sure no private data leaks.",
          excerpts: [],
          truncated: false,
          ignoredDirs: [],
          durationMs: 1
        },
        codexSessionEvidence: {
          targetId: "codex-session",
          codexHome: "/tmp/codex",
          cwd: "/tmp/repo",
          sourceFound: true,
          userPrompts: [{ text: "Commit and push this, but make sure no private data leaks." }],
          assistantMessages: [],
          plans: [],
          commands: [],
          toolCalls: [],
          fileChanges: [],
          hookPrompts: [],
          activeStandards: [],
          truncated: false,
          durationMs: 1
        }
      } satisfies TargetResult
    ]);

    expect(modules).toEqual(["core", "privacy", "release", "code", "memory"]);
  });

  it("keeps quick profile focused on core, privacy, and memory findings", () => {
    const findings: Finding[] = [
      finding("codex-session:missing-verification"),
      finding("codex-session:local-context-public-surface"),
      finding("codex-session:secret-like-session-signal"),
      finding("web:visible-text-overlap", "visual")
    ];

    expect(filterFindingsForModules(findings, ["core", "privacy", "memory"]).map((item) => item.id)).toEqual([
      "codex-session:missing-verification",
      "codex-session:secret-like-session-signal"
    ]);
  });

  each(["quick", "release", "web"] as const, "keeps document findings active under an explicit %s profile", (profile) => {
    const documentFinding = finding("documents:invalid-pdf", "document");
    const result = {
      target: { id: "documents", kind: "document", path: "." },
      browserEvidence: [],
      documentEvidence: {
        targetId: "documents",
        rootPath: "/documents",
        sourceType: "directory",
        files: [],
        totalBytes: 0,
        requiredFilesMissing: [],
        requiredFilesUnverified: [],
        forbiddenFilesPresent: [],
        forbiddenFilesPresentCount: 0,
        forbiddenFilesPresentSamplesTruncated: false,
        forbiddenFileMatchingComplete: true,
        forbiddenFilesUnverified: [],
        requiredTextMissing: [],
        requiredTextUnverified: [],
        forbiddenTextHits: [],
        forbiddenTextUnverified: [],
        placeholderHits: [],
        discoveryErrors: [],
        discoveryLimitations: [],
        discoveryLimitationCount: 0,
        captureLimitations: [],
        captureLimitationCount: 0,
        incomplete: false,
        budgetUsage: {
          directoriesVisited: 1,
          hashBytesRead: 0,
          extractedTextChars: 0,
          toolCalls: 0,
          toolElapsedMs: 0
        },
        tools: { pdfinfo: false, pdftotext: false, pdftoppm: false, unzip: false },
        durationMs: 1,
        truncated: false
      },
      findings: [documentFinding]
    } satisfies TargetResult;

    const modules = selectCheckModules(profile, [result]);

    expect(modules).toEqual(expect.arrayContaining(["documents", "privacy"]));
    expect(filterFindingsForModules(result.findings, modules)).toEqual([documentFinding]);
  });
});

function finding(id: string, category: Finding["category"] = "code"): Finding {
  return {
    id,
    severity: "medium",
    category,
    title: id,
    detail: id,
    recommendation: id
  };
}
