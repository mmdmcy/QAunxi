import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { each, expect } from "./expect.ts";
import { DOCUMENT_RULE_LIMITS, loadConfig, writeStarterConfig } from "../config.ts";
import { DEFAULT_OPENAI_MODEL, DEFAULT_OPENAI_MODEL_ENV } from "../llm/defaults.ts";
import { defaultRunOutputDir, packageRootPath } from "../paths.ts";

describe("loadConfig", () => {
  it("builds an ad-hoc web target from --url", () => {
    const config = loadConfig({ url: "http://localhost:3000" });

    expect(config.mode).toBe("web-ui-ux");
    expect(config.profile).toBe("auto");
    expect(config.targets).toHaveLength(1);
    expect(config.targets[0]).toMatchObject({
      id: "ad-hoc-web",
      kind: "web",
      url: "http://localhost:3000"
    });
    expect(config.checks.viewports.map((viewport) => viewport.name)).toEqual(["desktop", "mobile"]);
    expect(config.checks).toMatchObject({
      maxSafeInteractions: 1,
      maxJourneySeeds: 1,
      maxJourneySteps: 1,
      maxHoverCandidates: 1,
      maxMenuToggles: 1,
      maxVisualScrollScreenshots: 8
    });
  });

  it("builds an ad-hoc visual QA target from --visual mode and --url", () => {
    const config = loadConfig({ mode: "visual-qa", url: "http://localhost:3000" });

    expect(config.mode).toBe("visual-qa");
    expect(config.profile).toBe("auto");
    expect(config.targets).toHaveLength(1);
    expect(config.targets[0]).toMatchObject({
      id: "ad-hoc-web",
      kind: "web",
      url: "http://localhost:3000"
    });
    expect(config.checks.maxVisualScrollScreenshots).toBe(8);
  });

  it("builds a default repo target for code review mode", () => {
    const config = loadConfig({ mode: "code-review" });

    expect(config.mode).toBe("code-review");
    expect(config.profile).toBe("quick");
    expect(config.targets).toEqual([{ id: "repo", kind: "repo", path: "." }]);
  });

  it("builds an ad-hoc local document target", () => {
    const documentPath = path.join(os.tmpdir(), "final-deliverable");
    const config = loadConfig({ documents: documentPath });

    expect(config.mode).toBe("document-qa");
    expect(config.profile).toBe("document");
    expect(config.targets).toEqual([
      {
        id: "documents",
        kind: "document",
        path: documentPath,
        requiredFiles: [],
        forbiddenFiles: [],
        requiredText: [],
        forbiddenText: [],
        allowedExtensions: [],
        requireA4: false,
        render: "samples"
      }
    ]);
  });

  it("rejects combining an ad-hoc document target with a config path", () => {
    expect(() => loadConfig({
      documents: "./deliverable",
      configPath: "./qaunxi.config.json"
    })).toThrow("Choose either --documents");
  });

  it("preserves the explicit document mode fallback to the current directory", () => {
    const config = loadConfig({ mode: "document-qa" });

    expect(config.mode).toBe("document-qa");
    expect(config.targets).toEqual([{ id: "documents", kind: "document", path: "." }]);
  });

  it("rejects configured document mode without a document target", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-document-config-"));
    try {
      const configPath = path.join(workspace, "qaunxi.config.json");
      fs.writeFileSync(configPath, JSON.stringify({
        mode: "document-qa",
        projectName: "Incomplete Document Config",
        targets: []
      }), "utf8");

      expect(() => loadConfig({ configPath })).toThrow("requires at least one document target");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("rejects duplicate target ids before evidence directories can collide", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-target-id-config-"));
    try {
      const configPath = path.join(workspace, "qaunxi.config.json");
      fs.writeFileSync(configPath, JSON.stringify({
        mode: "document-qa",
        projectName: "Duplicate target ids",
        targets: [
          { id: "documents", kind: "document", path: "./first" },
          { id: "documents", kind: "document", path: "./second" }
        ]
      }), "utf8");

      expect(() => loadConfig({ configPath })).toThrow("Target ids must be unique");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("rejects a document PDF page range whose minimum exceeds its maximum", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-document-config-"));
    try {
      const configPath = writeDocumentConfig(workspace, {
        minPdfPages: 12,
        maxPdfPages: 4
      });

      expect(() => loadConfig({ configPath })).toThrow("maxPdfPages must be greater than or equal to minPdfPages");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("rejects a web URL combined with document mode", () => {
    expect(() => loadConfig({
      url: "http://localhost:3000",
      mode: "document-qa"
    })).toThrow("Document QA reviews local files or folders, not a web URL");
  });

  it("rejects the document profile for a web review", () => {
    expect(() => loadConfig({
      url: "http://localhost:3000",
      profile: "document"
    })).toThrow("document review profile requires document-qa mode");
  });

  each(["requiredFiles", "forbiddenFiles", "requiredText", "forbiddenText", "allowedExtensions"] as const,
    "rejects too many document %s entries",
    (field) => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-document-config-"));
      try {
        const configPath = writeDocumentConfig(workspace, {
          [field]: Array.from({ length: DOCUMENT_RULE_LIMITS.maxEntriesPerField + 1 }, () => "value")
        });

        expect(() => loadConfig({ configPath })).toThrow();
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    }
  );

  each(["requiredFiles", "forbiddenFiles", "requiredText", "forbiddenText", "allowedExtensions"] as const,
    "rejects an overlong document %s value",
    (field) => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-document-config-"));
      try {
        const maxLength = field === "allowedExtensions"
          ? DOCUMENT_RULE_LIMITS.maxExtensionLength
          : DOCUMENT_RULE_LIMITS.maxRuleLength;
        const configPath = writeDocumentConfig(workspace, {
          [field]: ["x".repeat(maxLength + 1)]
        });

        expect(() => loadConfig({ configPath })).toThrow();
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    }
  );

  it("honors an explicit quick profile for web review budgets", () => {
    const config = loadConfig({ url: "http://localhost:3000", profile: "quick" });

    expect(config.profile).toBe("quick");
    expect(config.checks.viewports.map((viewport) => viewport.name)).toEqual(["desktop"]);
    expect(config.checks.maxSafeInteractions).toBe(0);
    expect(config.checks.maxJourneySeeds).toBe(0);
    expect(config.checks.maxHoverCandidates).toBe(0);
    expect(config.checks.maxMenuToggles).toBe(0);
    expect(config.checks.maxVisualScrollScreenshots).toBe(4);
  });

  it("defaults report output to the QAunxi package state directory", () => {
    const config = loadConfig({ mode: "code-review" });

    expect(config.outputDir).toBe(defaultRunOutputDir());
    expect(path.isAbsolute(config.outputDir)).toBe(true);
  });

  it("resolves relative config output directories under the QAunxi package root", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-config-"));

    try {
      const configPath = path.join(workspace, "qaunxi.config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          mode: "code-review",
          projectName: "test",
          outputDir: ".qaunxi/runs",
          targets: [{ id: "repo", kind: "repo", path: "." }]
        }),
        "utf8"
      );

      expect(loadConfig({ configPath }).outputDir).toBe(path.join(packageRootPath(), ".qaunxi", "runs"));
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("builds a default Codex session target", () => {
    const config = loadConfig({ mode: "codex-session", sessionId: "session-1", codexHome: "/tmp/codex-home" });

    expect(config.mode).toBe("codex-session");
    expect(config.targets).toEqual([
      {
        id: "codex-session",
        kind: "codex-session",
        cwd: ".",
        sessionId: "session-1",
        codexHome: "/tmp/codex-home"
      }
    ]);
    expect(config.learning.enabled).toBe(true);
  });

  it("builds a post-run target set from Codex session and web URL evidence", () => {
    const config = loadConfig({
      mode: "post-run",
      url: "http://localhost:3000",
      sessionId: "session-1",
      codexHome: "/tmp/codex-home",
      productContext: "Language learning app.",
      audience: "Consumers learning a language."
    });

    expect(config.mode).toBe("post-run");
    expect(config.targets).toHaveLength(2);
    expect(config.targets[0]).toMatchObject({
      id: "codex-session",
      kind: "codex-session",
      sessionId: "session-1",
      codexHome: "/tmp/codex-home"
    });
    expect(config.targets[1]).toMatchObject({
      id: "ad-hoc-web",
      kind: "web",
      url: "http://localhost:3000",
      productContext: "Language learning app.",
      audience: "Consumers learning a language."
    });
  });

  it("rejects mixing a web URL with code review mode", () => {
    expect(() => loadConfig({ mode: "code-review", url: "http://localhost:3000" })).toThrow(
      "Code review mode reviews a repository"
    );
  });

  it("rejects mixing a web URL with Codex session mode", () => {
    expect(() => loadConfig({ mode: "codex-session", url: "http://localhost:3000" })).toThrow(
      "Session mode reviews local agent output"
    );
  });

  it("defaults the OpenAI model while keeping the env override available", () => {
    const config = loadConfig({ url: "http://localhost:3000" });

    expect(config.llm.apiKeyEnv).toBe("OPENAI_API_KEY");
    expect(config.llm.model).toBe(DEFAULT_OPENAI_MODEL);
    expect(config.llm.modelEnv).toBe(DEFAULT_OPENAI_MODEL_ENV);
  });

  it("preserves configured web exploration budgets", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-config-"));

    try {
      const configPath = path.join(workspace, "qaunxi.config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          mode: "web-ui-ux",
          projectName: "test",
          targets: [{ id: "web", kind: "web", url: "https://example.com" }],
          checks: {
            maxSafeInteractions: 8,
            maxJourneySeeds: 5,
            maxJourneySteps: 4,
            maxHoverCandidates: 6,
            maxMenuToggles: 3,
            maxVisualScrollScreenshots: 12
          }
        }),
        "utf8"
      );

      expect(loadConfig({ configPath }).checks).toMatchObject({
        maxSafeInteractions: 8,
        maxJourneySeeds: 5,
        maxJourneySteps: 4,
        maxHoverCandidates: 6,
        maxMenuToggles: 3,
        maxVisualScrollScreenshots: 12
      });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("preserves web product context for AI surface judgement", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-config-"));

    try {
      const configPath = path.join(workspace, "qaunxi.config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          mode: "web-ui-ux",
          projectName: "test",
          targets: [
            {
              id: "web",
              kind: "web",
              url: "https://example.com",
              productContext: "AI language-learning product with a paid plan.",
              audience: "Consumers evaluating a paid learning product."
            }
          ]
        }),
        "utf8"
      );

      expect(loadConfig({ configPath }).targets[0]).toMatchObject({
        productContext: "AI language-learning product with a paid plan.",
        audience: "Consumers evaluating a paid learning product."
      });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("preserves disabled learning unless explicitly overridden", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-config-"));

    try {
      const configPath = path.join(workspace, "qaunxi.config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          mode: "code-review",
          projectName: "test",
          targets: [{ id: "repo", kind: "repo", path: "." }],
          learning: { enabled: false, autoPromoteExplicit: true }
        }),
        "utf8"
      );

      expect(loadConfig({ configPath }).learning.enabled).toBe(false);
      expect(loadConfig({ configPath, learning: true }).learning.enabled).toBe(true);
      expect(loadConfig({ configPath, learning: false }).learning.enabled).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("writes the starter config even when called outside the package root", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-init-"));
    const previousCwd = process.cwd();

    try {
      process.chdir(workspace);
      const written = writeStarterConfig();
      const parsed = JSON.parse(fs.readFileSync(written, "utf8"));
      expect(written).toBe(path.join(workspace, "qaunxi.config.json"));
      expect(parsed).toMatchObject({
        mode: "web-ui-ux",
        projectName: "My App"
      });
      expect(parsed).not.toHaveProperty("outputDir");
    } finally {
      process.chdir(previousCwd);
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

function writeDocumentConfig(workspace: string, targetOverrides: Record<string, unknown>): string {
  const configPath = path.join(workspace, "qaunxi.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    mode: "document-qa",
    projectName: "Document Config Test",
    targets: [{
      id: "documents",
      kind: "document",
      path: ".",
      ...targetOverrides
    }]
  }), "utf8");
  return configPath;
}
