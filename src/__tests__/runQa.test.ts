import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { expect } from "./expect.ts";
import { runQa } from "../core/runQa.ts";
import type { QAunxiConfig } from "../core/types.ts";

const notOnWindows = { skip: process.platform === "win32" };

describe("runQa", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("does not write report files by default", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-run-"));

    try {
      const repoPath = path.join(workspace, "repo");
      const outputDir = path.join(workspace, "runs");
      await fs.mkdir(repoPath, { recursive: true });
      await fs.writeFile(path.join(repoPath, "package.json"), JSON.stringify({ name: "sample" }), "utf8");

      const report = await runQa(buildConfig(repoPath, outputDir));

      expect(report.reportPath).toBeUndefined();
      await expect(fs.stat(outputDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("creates a unique output directory for every persisted report", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-run-"));

    try {
      const repoPath = path.join(workspace, "repo");
      const outputDir = path.join(workspace, "runs");
      await fs.mkdir(repoPath, { recursive: true });
      await fs.writeFile(path.join(repoPath, "package.json"), JSON.stringify({ name: "sample" }), "utf8");
      mock.method(Date, "now", () => 1_700_000_000_000);

      const first = await runQa(buildConfig(repoPath, outputDir), { report: true });
      const second = await runQa(buildConfig(repoPath, outputDir), { report: true });

      expect(first.runId).not.toBe(second.runId);
      expect(first.reportPath).toBe(path.join(outputDir, first.runId, "report.md"));
      expect(second.reportPath).toBe(path.join(outputDir, second.runId, "report.md"));
      expect((await fs.stat(path.join(outputDir, first.runId, "report.md"))).isFile()).toBe(true);
      expect((await fs.stat(path.join(outputDir, second.runId, "report.md"))).isFile()).toBe(true);
      if (process.platform !== "win32") {
        expect((await fs.stat(path.join(outputDir, first.runId))).mode & 0o777).toBe(0o700);
        expect((await fs.stat(path.join(outputDir, first.runId, "evidence"))).mode & 0o777).toBe(0o700);
        expect((await fs.stat(path.join(outputDir, first.runId, "report.json"))).mode & 0o777).toBe(0o600);
        expect((await fs.stat(path.join(outputDir, first.runId, "report.md"))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("runs a local document target and renders document evidence", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-run-document-"));

    try {
      const documentPath = path.join(workspace, "deliverable");
      const outputDir = path.join(workspace, "runs");
      await fs.mkdir(documentPath, { recursive: true });
      await fs.writeFile(path.join(documentPath, "report.txt"), "Final report", "utf8");

      const report = await runQa({
        ...buildConfig(documentPath, outputDir),
        mode: "document-qa",
        profile: "document",
        targets: [{
          id: "deliverable",
          kind: "document",
          path: documentPath,
          requiredText: ["Final report"],
          render: "none"
        }]
      }, { report: true });

      expect(report.targets[0]?.documentEvidence?.files[0]?.path).toBe("report.txt");
      expect(report.targets[0]?.findings).toEqual([]);
      expect(report.reportPath).toBe(path.join(outputDir, report.runId, "report.md"));
      await expect(fs.readFile(report.reportPath!, "utf8")).resolves.toContain("document root");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("keeps render artifacts separate for sanitization-colliding target ids", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-run-target-collision-"));
    const previousPath = process.env.PATH;
    try {
      const binDir = await installFakePdfTools(workspace);
      process.env.PATH = binDir;
      const firstDir = path.join(workspace, "first");
      const secondDir = path.join(workspace, "second");
      const outputDir = path.join(workspace, "runs");
      await fs.mkdir(firstDir);
      await fs.mkdir(secondDir);
      await fs.writeFile(path.join(firstDir, "deliverable.pdf"), "%PDF-1.7\nfixture", "utf8");
      await fs.writeFile(path.join(secondDir, "deliverable.pdf"), "%PDF-1.7\nfixture", "utf8");

      const config = buildConfig(workspace, outputDir);
      config.mode = "document-qa";
      config.profile = "document";
      config.targets = [
        { id: "-", kind: "document", path: firstDir, render: "samples" },
        { id: "item", kind: "document", path: secondDir, render: "samples" }
      ];
      const report = await runQa(config, { report: true });
      const artifactPaths = report.targets.flatMap((target) =>
        target.documentEvidence?.files.flatMap((file) => file.pdfRender?.artifacts.map((artifact) => artifact.artifactPath) ?? []) ?? []
      );

      expect(artifactPaths).toHaveLength(2);
      expect(new Set(artifactPaths).size).toBe(2);
      expect(artifactPaths[0]).toContain(`${path.sep}0001-item${path.sep}`);
      expect(artifactPaths[1]).toContain(`${path.sep}0002-item${path.sep}`);
      for (const artifactPath of artifactPaths) {
        await expect(fs.stat(artifactPath)).resolves.toMatchObject({});
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("surfaces failure to remove a private temporary run", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-run-cleanup-"));
    try {
      const repoPath = path.join(workspace, "repo");
      await fs.mkdir(repoPath);
      await fs.writeFile(path.join(repoPath, "package.json"), "{}", "utf8");
      mock.method(fs, "rm").mock.mockImplementationOnce(async () => {
        throw Object.assign(new Error("locked"), { code: "EACCES" });
      });

      await expect(runQa(buildConfig(repoPath, path.join(workspace, "runs"))))
        .rejects.toThrow(/could not remove private temporary run directory .*EACCES/);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("escapes an untrusted project name in persisted Markdown", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-run-markdown-project-"));
    try {
      const repoPath = path.join(workspace, "repo");
      const outputDir = path.join(workspace, "runs");
      await fs.mkdir(repoPath);
      await fs.writeFile(path.join(repoPath, "package.json"), "{}", "utf8");
      const config = buildConfig(repoPath, outputDir);
      config.projectName = "Report\n## injected <script>alert(1)</script>";

      const report = await runQa(config, { report: true });
      const markdown = await fs.readFile(report.reportPath!, "utf8");

      expect(markdown).not.toContain("\n## injected");
      expect(markdown).not.toContain("<script>");
      expect(markdown).toContain(String.raw`Report \#\# injected \<script\>alert\(1\)\</script\>`);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});

async function installFakePdfTools(workspace: string): Promise<string> {
  const binDir = path.join(workspace, "bin");
  await fs.mkdir(binDir);
  const tools: Record<string, string> = {
    pdfinfo: "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then exit 0; fi\nprintf 'Pages: 1\\nPage size: 595.28 x 841.89 pts (A4)\\n'\n",
    pdftotext: "#!/bin/sh\nexit 0\n",
    pdftoppm: "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then exit 0; fi\nfor last do :; done\nprintf '\\211PNG\\r\\n\\032\\nfixture' > \"${last}.png\"\n"
  };
  for (const [name, contents] of Object.entries(tools)) {
    const toolPath = path.join(binDir, name);
    await fs.writeFile(toolPath, contents, "utf8");
    await fs.chmod(toolPath, 0o755);
  }
  return binDir;
}

function buildConfig(repoPath: string, outputDir: string): QAunxiConfig {
  return {
    mode: "code-review",
    projectName: "Run Test",
    outputDir,
    targets: [{ id: "repo", kind: "repo", path: repoPath }],
    checks: {
      viewports: [],
      minTapTargetSize: 32,
      maxConsoleErrors: 0,
      maxFailedRequests: 0,
      maxSafeInteractions: 0,
      maxJourneySeeds: 0,
      maxJourneySteps: 1,
      maxHoverCandidates: 0,
      maxMenuToggles: 0,
      maxVisualScrollScreenshots: 8
    },
    llm: {
      enabled: false,
      provider: "openai",
      apiKeyEnv: "OPENAI_API_KEY",
      model: "gpt-5-mini"
    },
    learning: {
      enabled: true,
      autoPromoteExplicit: true
    }
  } as unknown as QAunxiConfig;
}
