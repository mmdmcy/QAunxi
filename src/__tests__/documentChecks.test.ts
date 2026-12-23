import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, mock } from "node:test";
import { expect } from "./expect.ts";
import { evaluateDocumentEvidence } from "../checks/documentChecks.ts";
import { captureDocumentTarget } from "../evidence/documents.ts";

const notOnWindows = { skip: process.platform === "win32" };

describe("evaluateDocumentEvidence", () => {
  it("reports configured submission risks", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-check-"));
    try {
      await fs.writeFile(path.join(workspace, "final.txt"), "Final report\nTODO: replace\n", "utf8");
      const target = {
        id: "deliverable",
        kind: "document" as const,
        path: workspace,
        requiredFiles: ["final.txt", "reflection.pdf"],
        forbiddenFiles: ["**/*.tmp"],
        requiredText: ["Final report", "Assessment declaration"],
        forbiddenText: ["internal only"],
        allowedExtensions: [".pdf"],
        maxTotalBytes: 1,
        render: "none" as const
      };
      const evidence = await captureDocumentTarget(target);
      const findings = evaluateDocumentEvidence(target, evidence);
      const ids = findings.map((finding) => finding.id);

      expect(ids).toEqual(expect.arrayContaining([
        "deliverable:document-required-file-missing",
        "deliverable:document-total-too-large",
        "deliverable:document-unsupported-extension",
        "deliverable:document-required-text-missing",
        "deliverable:document-placeholder-text"
      ]));
      expect(findings.find((finding) => finding.id === "deliverable:document-unsupported-extension")?.severity).toBe("high");
      expect(findings.every((finding) => finding.category === "document")).toBe(true);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports an invalid PDF even when pdfinfo is unavailable", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-pdf-"));
    const previousPath = process.env.PATH;
    try {
      const filePath = path.join(workspace, "invalid.pdf");
      await fs.writeFile(filePath, "not a PDF", "utf8");
      process.env.PATH = "";
      const target = {
        id: "pdf",
        kind: "document" as const,
        path: filePath,
        minPdfPages: 1,
        maxPdfPages: 10,
        requireA4: true,
        render: "samples" as const
      };

      const evidence = await captureDocumentTarget(target, path.join(workspace, "evidence"));
      const findings = evaluateDocumentEvidence(target, evidence);
      const ids = findings.map((finding) => finding.id);

      expect(evidence.tools.pdfinfo).toBe(false);
      expect(evidence.files[0]?.pdfMetadata).toBe("fail");
      expect(ids).toContain("pdf:document-pdf-invalid");
      expect(ids).not.toContain("pdf:document-pdf-tool-unavailable");
      expect(ids).toEqual(expect.arrayContaining([
        "pdf:document-pdf-render-unavailable",
        "pdf:document-pdf-page-count-unverified",
        "pdf:document-pdf-a4-unverified"
      ]));
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports a PDF that an available pdfinfo cannot parse", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-pdf-tool-"));
    const previousPath = process.env.PATH;
    try {
      const binDir = path.join(workspace, "bin");
      const filePath = path.join(workspace, "invalid.pdf");
      const pdfinfoPath = path.join(binDir, "pdfinfo");
      await fs.mkdir(binDir);
      await fs.writeFile(pdfinfoPath, "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then exit 0; fi\nexit 1\n", "utf8");
      await fs.chmod(pdfinfoPath, 0o755);
      await fs.writeFile(filePath, "%PDF-1.7\ninvalid body", "utf8");
      process.env.PATH = binDir;
      const target = {
        id: "pdf-tool",
        kind: "document" as const,
        path: filePath,
        render: "none" as const
      };

      const evidence = await captureDocumentTarget(target);
      const findings = evaluateDocumentEvidence(target, evidence);

      expect(evidence.tools.pdfinfo).toBe(true);
      expect(evidence.files[0]?.pdfMetadata).toBe("fail");
      expect(findings.map((finding) => finding.id)).toContain("pdf-tool:document-pdf-invalid");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports directory discovery failures instead of silently skipping them", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-discovery-"));
    const opendir = mock.method(fs, "opendir");
    opendir.mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error("blocked"), { code: "EACCES" });
    });
    try {
      const target = {
        id: "discovery",
        kind: "document" as const,
        path: workspace,
        render: "none" as const
      };

      const evidence = await captureDocumentTarget(target);
      const findings = evaluateDocumentEvidence(target, evidence);

      expect(evidence.discoveryErrors).toEqual([".: EACCES"]);
      expect(findings.map((finding) => finding.id)).toContain("discovery:document-directory-unreadable");
    } finally {
      opendir.mock.restore();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports unavailable archive inspection for Office files", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-office-"));
    const previousPath = process.env.PATH;
    try {
      const filePath = path.join(workspace, "submission.docx");
      await fs.writeFile(filePath, "placeholder Office payload", "utf8");
      process.env.PATH = "";
      const target = {
        id: "office",
        kind: "document" as const,
        path: filePath,
        requiredText: ["required declaration"],
        forbiddenText: ["secret marker"],
        render: "none" as const
      };

      const evidence = await captureDocumentTarget(target);
      const findings = evaluateDocumentEvidence(target, evidence);

      expect(evidence.tools.unzip).toBe(false);
      expect(evidence.files[0]?.archiveIntegrity).toBe("unavailable");
      expect(evidence.files[0]?.textExtractionStatus).toBe("unavailable");
      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual(["required declaration"]);
      expect(evidence.forbiddenTextUnverified).toEqual(["secret marker"]);
      expect(findings.map((finding) => finding.id)).toEqual(expect.arrayContaining([
        "office:document-archive-tool-unavailable",
        "office:document-text-extraction-incomplete",
        "office:document-required-text-unverified",
        "office:document-forbidden-text-unverified"
      ]));
      expect(findings.map((finding) => finding.id)).not.toContain("office:document-required-text-missing");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports skipped generated directories as limitations and keeps absence checks unverified", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-limitation-"));
    try {
      await fs.mkdir(path.join(workspace, "dist"));
      await fs.writeFile(path.join(workspace, "source.txt"), "ordinary source", "utf8");
      await fs.writeFile(path.join(workspace, "dist", "final.pdf"), "not a PDF", "utf8");
      const target = {
        id: "limited",
        kind: "document" as const,
        path: workspace,
        requiredFiles: ["**/*.pdf"],
        requiredText: ["required declaration"],
        forbiddenText: ["secret marker"],
        render: "none" as const
      };

      const evidence = await captureDocumentTarget(target);
      const findings = evaluateDocumentEvidence(target, evidence);
      const ids = findings.map((finding) => finding.id);

      expect(evidence.discoveryLimitations).toEqual(["dist: generated directory skipped"]);
      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual(["required declaration"]);
      expect(evidence.forbiddenTextUnverified).toEqual(["secret marker"]);
      expect(ids).toEqual(expect.arrayContaining([
        "limited:document-inventory-limited",
        "limited:document-required-text-unverified",
        "limited:document-forbidden-text-unverified"
      ]));
      expect(ids).not.toContain("limited:document-required-text-missing");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports hash and runtime budgets with file-rule absence left unverified", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-budget-check-"));
    try {
      const filePath = path.join(workspace, "present.txt");
      await fs.writeFile(filePath, "content", "utf8");
      const target = {
        id: "budget",
        kind: "document" as const,
        path: workspace,
        requiredFiles: ["missing.pdf"],
        forbiddenFiles: ["secret.pdf"],
        render: "none" as const
      };

      const evidence = await captureDocumentTarget(target, undefined, { maxHashBytesPerFile: 1 });
      const ids = evaluateDocumentEvidence(target, evidence).map((finding) => finding.id);

      expect(evidence.requiredFilesMissing).toEqual([]);
      expect(evidence.requiredFilesUnverified).toEqual(["missing.pdf"]);
      expect(evidence.forbiddenFilesUnverified).toEqual(["secret.pdf"]);
      expect(ids).toEqual(expect.arrayContaining([
        "budget:document-capture-incomplete",
        "budget:document-hash-incomplete",
        "budget:document-required-file-unverified",
        "budget:document-forbidden-file-unverified"
      ]));
      expect(ids).not.toContain("budget:document-required-file-missing");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports a structured PDF render with failed pages as incomplete", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-render-check-"));
    try {
      const filePath = path.join(workspace, "render.pdf");
      await fs.writeFile(filePath, "%PDF-1.7\nfixture", "utf8");
      const target = { id: "render", kind: "document" as const, path: filePath, render: "all" as const };
      const evidence = await captureDocumentTarget({ ...target, render: "none" });
      evidence.files[0]!.pdfRender = {
        mode: "all",
        pageCap: 24,
        eligiblePageCount: 2,
        attemptedPages: [1, 2],
        artifacts: [{ page: 1, artifactPath: path.join(workspace, "page-1.png") }],
        failures: [{ page: 2, reason: "tool-failed" }],
        truncated: false
      };
      evidence.files[0]!.pdfA4 = false;
      evidence.files[0]!.pdfPageSize = "612 x 792 pts";

      const findings = evaluateDocumentEvidence({ ...target, requireA4: true }, evidence);
      expect(findings.map((finding) => finding.id)).toContain("render:document-pdf-render-incomplete");
      expect(findings.find((finding) => finding.id === "render:document-pdf-not-a4")?.severity).toBe("high");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
