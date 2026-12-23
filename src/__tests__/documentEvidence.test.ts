import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it, mock } from "node:test";
import { expect } from "./expect.ts";
import { evaluateDocumentEvidence } from "../checks/documentChecks.ts";
import { runQa } from "../core/runQa.ts";
import type { QAReport, QAunxiConfig } from "../core/types.ts";
import { captureDocumentTarget } from "../evidence/documents.ts";
import { renderMarkdownReport } from "../report/markdown.ts";

const notOnWindows = { skip: process.platform === "win32" };

const execFileAsync = promisify(execFile);

async function writeStoredZip(filePath: string, entries: Record<string, string>): Promise<void> {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, "utf8");
    const contentBytes = Buffer.from(content, "utf8");
    const checksum = crc32(contentBytes);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(contentBytes.length, 18);
    localHeader.writeUInt32LE(contentBytes.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localParts.push(localHeader, nameBytes, contentBytes);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(contentBytes.length, 20);
    centralHeader.writeUInt32LE(contentBytes.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralParts.push(centralHeader, nameBytes);
    localOffset += localHeader.length + nameBytes.length + contentBytes.length;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  await fs.writeFile(filePath, Buffer.concat([...localParts, ...centralParts, end]));
}

function crc32(value: Buffer): number {
  let checksum = 0xffffffff;
  for (const byte of value) {
    checksum ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
    }
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

async function waitForProcessExit(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function renderOutputNames(evidenceDir: string): Promise<string[]> {
  const documentsDir = path.join(evidenceDir, "documents");
  const directories = await fs.readdir(documentsDir).catch(() => []);
  const names: string[] = [];
  for (const directory of directories) {
    names.push(...await fs.readdir(path.join(documentsDir, directory)));
  }
  return names.sort();
}

async function installFakePdfTools(
  workspace: string,
  options: {
    pages: number;
    failPages?: number[];
    partialFailPages?: number[];
    hangingPages?: number[];
    missingOutputPages?: number[];
    outputBytes?: number;
    requiredScaleTo?: number;
    pageSizes?: string[];
  }
): Promise<string> {
  const binDir = path.join(workspace, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const pdfinfoPath = path.join(binDir, "pdfinfo");
  const pdftotextPath = path.join(binDir, "pdftotext");
  const pdftoppmPath = path.join(binDir, "pdftoppm");
  const failPattern = options.failPages?.join("|") || "never";
  const partialFailPattern = options.partialFailPages?.join("|") || "never";
  const hangingPattern = options.hangingPages?.join("|") || "never";
  const missingPattern = options.missingOutputPages?.join("|") || "never";
  const pageSizeLines = (options.pageSizes ?? []).map((size, index) => `Page    ${index + 1} size: ${size}`).join("\\n");
  await fs.writeFile(pdfinfoPath, `#!/bin/sh\nif [ "$1" = "-v" ]; then exit 0; fi\nif [ "$1" = "-f" ]; then printf '${pageSizeLines}\\n'; exit 0; fi\nprintf 'Pages: ${options.pages}\\nPage size: ${(options.pageSizes ?? ["595.28 x 841.89 pts (A4)"])[0]}\\n'\n`, "utf8");
  await fs.writeFile(pdftotextPath, "#!/bin/sh\nexit 0\n", "utf8");
  const requiredScale = options.requiredScaleTo === undefined
    ? ""
    : `found_scale=0\nprevious=\nfor argument do\n  if [ "$previous" = "-scale-to" ] && [ "$argument" = "${options.requiredScaleTo}" ]; then found_scale=1; fi\n  previous="$argument"\ndone\n[ "$found_scale" = "1" ] || exit 9\n`;
  const outputBytes = Math.max(8, options.outputBytes ?? 15);
  const writeOutput = `printf '\\211PNG\\r\\n\\032\\n' > "\${last}.png"\n/bin/dd if=/dev/zero bs=1 count=${outputBytes - 8} >> "\${last}.png" 2>/dev/null\n`;
  await fs.writeFile(pdftoppmPath, `#!/bin/sh\nif [ "$1" = "-v" ]; then exit 0; fi\n${requiredScale}for last do :; done\ncase "$2" in ${hangingPattern}) ${writeOutput} trap '' TERM; while :; do /bin/sleep 1; done;; esac\ncase "$2" in ${partialFailPattern}) ${writeOutput} exit 1;; esac\ncase "$2" in ${failPattern}) exit 1;; esac\ncase "$2" in ${missingPattern}) exit 0;; esac\n${writeOutput}`, "utf8");
  await Promise.all([pdfinfoPath, pdftotextPath, pdftoppmPath].map((filePath) => fs.chmod(filePath, 0o755)));
  return binDir;
}

describe("captureDocumentTarget", () => {
  it("collects bounded metadata and local text signals without retaining text", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-"));
    try {
      const filePath = path.join(workspace, "final.txt");
      await fs.writeFile(filePath, "Final report\nTODO: remove this note\n", "utf8");

      const evidence = await captureDocumentTarget({
        id: "deliverable",
        kind: "document",
        path: filePath,
        requiredText: ["Final report"],
        forbiddenText: ["internal only"],
        render: "none"
      });

      expect(evidence.sourceType).toBe("file");
      expect(evidence.files).toHaveLength(1);
      expect(evidence.files[0]).toMatchObject({
        path: "final.txt",
        kind: "text",
        readable: true,
        extractionAvailable: true,
        textExtractionStatus: "complete",
        textExtractionLimitations: [],
        textLength: expect.any(Number),
        requiredTextHits: ["Final report"]
      });
      expect(evidence.files[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(evidence.placeholderHits).toEqual(["todo -> final.txt"]);
      expect(JSON.stringify(evidence)).not.toContain("TODO: remove this note");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("matches required and forbidden file patterns in a folder", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-"));
    try {
      await fs.writeFile(path.join(workspace, "report.pdf"), "not a real PDF", "utf8");
      await fs.writeFile(path.join(workspace, "notes.tmp"), "temporary", "utf8");

      const evidence = await captureDocumentTarget({
        id: "folder",
        kind: "document",
        path: workspace,
        requiredFiles: ["report.pdf", "reflection.pdf"],
        forbiddenFiles: ["**/*.tmp"],
        render: "none"
      });

      expect(evidence.requiredFilesMissing).toEqual(["reflection.pdf"]);
      expect(evidence.forbiddenFilesPresent).toEqual(["**/*.tmp -> notes.tmp"]);
      expect(evidence.files.map((file) => file.path)).toEqual(["notes.tmp", "report.pdf"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("uses globstar patterns for zero or many nested path segments", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-glob-"));
    try {
      await fs.mkdir(path.join(workspace, "foo", "a", "b"), { recursive: true });
      await fs.writeFile(path.join(workspace, "foo", "root.tmp"), "temporary", "utf8");
      await fs.writeFile(path.join(workspace, "foo", "a", "one.tmp"), "temporary", "utf8");
      await fs.writeFile(path.join(workspace, "foo", "a", "b", "deep.tmp"), "temporary", "utf8");

      const evidence = await captureDocumentTarget({
        id: "globstar",
        kind: "document",
        path: workspace,
        forbiddenFiles: ["foo/**/*.tmp"],
        render: "none"
      });

      expect(evidence.forbiddenFilesPresent).toEqual([
        "foo/**/*.tmp -> foo/a/b/deep.tmp",
        "foo/**/*.tmp -> foo/a/one.tmp",
        "foo/**/*.tmp -> foo/root.tmp"
      ]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports exact forbidden pattern/file totals while keeping bounded path samples", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-forbidden-count-"));
    try {
      await Promise.all(Array.from({ length: 15 }, (_, index) =>
        fs.writeFile(path.join(workspace, `draft-${String(index).padStart(2, "0")}.tmp`), "temporary", "utf8")
      ));
      const target = {
        id: "forbidden-count",
        kind: "document" as const,
        path: workspace,
        forbiddenFiles: ["**/*.tmp", "**/*.tmp"],
        render: "none" as const
      };
      const evidence = await captureDocumentTarget(target);

      expect(evidence.forbiddenFilesPresentCount).toBe(15);
      expect(evidence.forbiddenFilesPresent).toHaveLength(10);
      expect(evidence.forbiddenFilesPresentSamplesTruncated).toBe(true);
      expect(evidence.forbiddenFileMatchingComplete).toBe(true);
      const findings = evaluateDocumentEvidence(target, evidence);
      expect(findings.find((finding) => finding.id.endsWith(":document-forbidden-file-present"))?.detail).toContain(
        "15 forbidden pattern/file match(es) were found in the deliverable; showing 10 bounded sample(s)"
      );

      const report: QAReport = {
        runId: "forbidden-count-run",
        reportPath: path.join(workspace, "report.md"),
        mode: "document-qa",
        profile: "document",
        checkModules: ["documents"],
        projectName: "Forbidden count fixture",
        startedAt: "2026-07-17T00:00:00.000Z",
        finishedAt: "2026-07-17T00:00:01.000Z",
        durationMs: 1_000,
        summary: { status: "fail", findingCounts: { info: 0, low: 0, medium: 0, high: 1, critical: 0 } },
        targets: [{ target, browserEvidence: [], documentEvidence: evidence, findings }],
        llmFindings: []
      };
      const markdown = renderMarkdownReport(report);
      expect(markdown).toContain("- forbidden file matches: 15");
      expect(markdown).toContain("- forbidden file samples: 10; truncated yes");
      expect(markdown).toContain("- forbidden file matching complete: yes");

      const limited = await captureDocumentTarget(target, undefined, { maxFiles: 5 });
      expect(limited.forbiddenFilesPresentCount).toBe(5);
      expect(limited.forbiddenFileMatchingComplete).toBe(false);
      expect(evaluateDocumentEvidence(target, limited)
        .find((finding) => finding.id.endsWith(":document-forbidden-file-present"))?.detail).toContain("At least 5");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("uses native path case sensitivity for document globs", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-case-"));
    try {
      await fs.writeFile(path.join(workspace, "Final.PDF"), "not a PDF", "utf8");
      const evidence = await captureDocumentTarget({
        id: "case",
        kind: "document",
        path: workspace,
        requiredFiles: ["final.pdf"],
        render: "none"
      });

      expect(evidence.requiredFilesMissing).toEqual(process.platform === "win32" ? [] : ["final.pdf"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("inspects only explicitly targeted files inside generated directories", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-generated-"));
    try {
      await fs.mkdir(path.join(workspace, "dist"), { recursive: true });
      await fs.writeFile(path.join(workspace, "keep.txt"), "keep", "utf8");
      await fs.writeFile(path.join(workspace, "dist", "final.pdf"), "not a PDF", "utf8");
      await fs.writeFile(path.join(workspace, "dist", "unrelated.txt"), "unrelated", "utf8");

      const defaultEvidence = await captureDocumentTarget({
        id: "default",
        kind: "document",
        path: workspace,
        render: "none"
      });
      const targetedEvidence = await captureDocumentTarget({
        id: "targeted",
        kind: "document",
        path: workspace,
        requiredFiles: ["**/final.pdf"],
        render: "none"
      });
      const wildcardEvidence = await captureDocumentTarget({
        id: "wildcard",
        kind: "document",
        path: workspace,
        requiredFiles: ["**/*.pdf"],
        requiredText: ["not present"],
        forbiddenText: ["secret marker"],
        render: "none"
      });

      expect(defaultEvidence.files.map((file) => file.path)).toEqual(["keep.txt"]);
      expect(defaultEvidence.discoveryLimitations).toEqual(["dist: generated directory skipped"]);
      expect(targetedEvidence.requiredFilesMissing).toEqual([]);
      expect(targetedEvidence.files.map((file) => file.path)).toEqual([
        "dist/final.pdf",
        "keep.txt"
      ]);
      expect(targetedEvidence.discoveryLimitations).toEqual([
        "dist: generated directory limited to configured file patterns"
      ]);
      expect(wildcardEvidence.files.map((file) => file.path)).toEqual(["keep.txt"]);
      expect(wildcardEvidence.requiredTextMissing).toEqual([]);
      expect(wildcardEvidence.requiredTextUnverified).toEqual(["not present"]);
      expect(wildcardEvidence.forbiddenTextUnverified).toEqual(["secret marker"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("extracts text from real Office and ODF package entry names", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-office-entries-"));
    try {
      await writeStoredZip(path.join(workspace, "report.docx"), {
        "word/document.xml": "<w:document><w:t>DOCX body marker</w:t></w:document>",
        "word/header1.xml": "<w:hdr><w:t>Numbered header marker</w:t></w:hdr>",
        "word/footer2.xml": "<w:ftr><w:t>Numbered footer marker</w:t></w:ftr>",
        "word/footnotes.xml": "<w:footnotes><w:t>Footnote marker</w:t></w:footnotes>"
      });
      await writeStoredZip(path.join(workspace, "slides.pptx"), {
        "ppt/slides/slide1.xml": "<p:sld><a:t>First slide marker</a:t></p:sld>",
        "ppt/slides/slide12.xml": "<p:sld><a:t>Numbered slide marker</a:t></p:sld>",
        "ppt/notesSlides/notesSlide3.xml": "<p:notes><a:t>Numbered notes marker</a:t></p:notes>"
      });
      await writeStoredZip(path.join(workspace, "workbook.xlsx"), {
        "xl/sharedStrings.xml": "<sst><si><t>Shared string marker</t></si></sst>",
        "xl/worksheets/sheet1.xml": "<worksheet><c><is><t>First sheet marker</t></is></c></worksheet>",
        "xl/worksheets/sheet23.xml": "<worksheet><c><is><t>Numbered sheet marker</t></is></c></worksheet>"
      });
      await writeStoredZip(path.join(workspace, "open-document.odt"), {
        "content.xml": "<office:document-content><text:p>ODF content marker</text:p></office:document-content>"
      });

      const requiredText = [
        "DOCX body marker",
        "Numbered header marker",
        "Numbered footer marker",
        "Footnote marker",
        "Numbered slide marker",
        "Numbered notes marker",
        "Shared string marker",
        "Numbered sheet marker",
        "ODF content marker"
      ];
      const evidence = await captureDocumentTarget({
        id: "office-packages",
        kind: "document",
        path: workspace,
        requiredText,
        render: "none"
      });

      expect(evidence.tools.unzip).toBe(true);
      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual([]);
      expect(evidence.files).toHaveLength(4);
      expect(evidence.files.every((file) => file.textExtractionStatus === "complete")).toBe(true);
      expect(evidence.files.every((file) => file.textExtractionLimitations.length === 0)).toBe(true);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("decodes bounded XML entities once for Office text rules", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-office-entities-"));
    try {
      const filePath = path.join(workspace, "entities.docx");
      await writeStoredZip(filePath, {
        "word/document.xml": [
          "<w:document><w:t>R&amp;D</w:t>",
          "<w:t>&#83;ecret &#x4D;arker</w:t>",
          "<w:t>&amp;lt; stays single-pass &custom; &#xD800;</w:t></w:document>"
        ].join("")
      });

      const evidence = await captureDocumentTarget({
        id: "entities",
        kind: "document",
        path: filePath,
        requiredText: ["R&D", "Secret Marker", "&lt; stays single-pass", "&custom;", "&#xD800;"],
        forbiddenText: ["missing secret"],
        render: "none"
      });

      expect(evidence.files[0]?.textExtractionStatus).toBe("complete");
      expect(evidence.files[0]?.requiredTextHits).toEqual([
        "R&D",
        "Secret Marker",
        "&lt; stays single-pass",
        "&custom;",
        "&#xD800;"
      ]);
      expect(evidence.requiredTextMissing).toEqual([]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("joins styled Office runs without joining separate document blocks", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-office-runs-"));
    try {
      await writeStoredZip(path.join(workspace, "runs.docx"), {
        "word/document.xml": [
          "<w:document><w:body>",
          "<w:p><w:r><w:t>inter</w:t></w:r><w:r><w:t>nal secret</w:t></w:r></w:p>",
          "<w:p><w:r><w:t>secret</w:t></w:r></w:p>",
          "<w:p><w:r><w:t>code</w:t></w:r></w:p>",
          "</w:body></w:document>"
        ].join("")
      });
      await writeStoredZip(path.join(workspace, "runs.pptx"), {
        "ppt/slides/slide1.xml": "<p:sld><a:p><a:r><a:t>PPT</a:t></a:r><a:r><a:t>joined</a:t></a:r></a:p></p:sld>"
      });
      await writeStoredZip(path.join(workspace, "runs.xlsx"), {
        "xl/sharedStrings.xml": "<sst><si><r><t>XLS</t></r><r><t>joined</t></r></si></sst>"
      });
      await writeStoredZip(path.join(workspace, "runs.odt"), {
        "content.xml": "<office:document-content><text:p>ODF<text:s text:c=\"3\"/><text:span>joined</text:span></text:p></office:document-content>"
      });

      const evidence = await captureDocumentTarget({
        id: "office-runs",
        kind: "document",
        path: workspace,
        requiredText: ["PPTjoined", "XLSjoined", "ODF joined"],
        forbiddenText: ["internal secret", "secret code"],
        render: "none"
      });

      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual([]);
      expect(evidence.forbiddenTextHits).toEqual(["internal secret -> runs.docx"]);
      expect(evidence.forbiddenTextUnverified).toEqual([]);
      expect(evidence.files.every((file) => file.textExtractionStatus === "complete")).toBe(true);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("bounds malformed XML scanning and never reports it complete", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-malformed-xml-"));
    try {
      const filePath = path.join(workspace, "malformed.docx");
      await writeStoredZip(filePath, { "word/document.xml": "<".repeat(40_000) });
      const started = Date.now();
      const evidence = await captureDocumentTarget({
        id: "malformed-xml",
        kind: "document",
        path: filePath,
        requiredText: ["missing marker"],
        forbiddenText: ["secret marker"],
        render: "none"
      }, undefined, { maxDurationMs: 10_000 });

      // The scan stops at the malformed XML itself, not at the time limit: a
      // 250 ms limit hit first on a loaded machine and the test failed.
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(evidence.files[0]?.textExtractionStatus).not.toBe("complete");
      expect(evidence.files[0]?.textExtractionLimitations.some((item) => item.includes("malformed or incomplete"))).toBe(true);
      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual(["missing marker"]);
      expect(evidence.forbiddenTextUnverified).toEqual(["secret marker"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("extracts supported generic ZIP text conservatively without false-clean absence checks", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-generic-zip-"));
    try {
      const filePath = path.join(workspace, "bundle.zip");
      await writeStoredZip(filePath, {
        "README.md": "benign marker",
        "nested/secret.txt": "internal secret marker",
        "opaque.bin": "secret marker hidden in an unsupported entry"
      });

      const evidence = await captureDocumentTarget({
        id: "generic-zip",
        kind: "document",
        path: filePath,
        requiredText: ["missing declaration"],
        forbiddenText: ["internal secret marker", "unknown binary marker"],
        render: "none"
      });

      expect(evidence.files[0]).toMatchObject({
        archiveIntegrity: "pass",
        textExtractionStatus: "partial",
        forbiddenTextHits: ["internal secret marker"]
      });
      expect(evidence.files[0]?.textExtractionLimitations).toContain(
        "generic ZIP text inspection is limited to supported bounded text entries"
      );
      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual(["missing declaration"]);
      expect(evidence.forbiddenTextHits).toEqual(["internal secret marker -> bundle.zip"]);
      expect(evidence.forbiddenTextUnverified).toEqual(["unknown binary marker"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("marks archive entry caps partial and absence checks unverified", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-office-cap-"));
    try {
      const entries = Object.fromEntries(Array.from({ length: 257 }, (_, index) => [
        `ppt/slides/slide${index + 1}.xml`,
        `<p:sld><a:t>${index === 256 ? "last bounded marker" : `slide ${index + 1}`}</a:t></p:sld>`
      ]));
      const filePath = path.join(workspace, "capped.pptx");
      await writeStoredZip(filePath, entries);
      const evidence = await captureDocumentTarget({
        id: "archive-cap",
        kind: "document",
        path: filePath,
        requiredText: ["last bounded marker"],
        forbiddenText: ["secret marker"],
        render: "none"
      });

      expect(evidence.files[0]?.textExtractionStatus).toBe("partial");
      expect(evidence.files[0]?.textExtractionLimitations).toEqual([
        "archive text entry limit reached (16 of 257)"
      ]);
      expect(evidence.requiredTextMissing).toEqual([]);
      expect(evidence.requiredTextUnverified).toEqual(["last bounded marker"]);
      expect(evidence.forbiddenTextUnverified).toEqual(["secret marker"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("marks bounded PDF text extraction partial", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-pdf-cap-"));
    const previousPath = process.env.PATH;
    try {
      const binDir = path.join(workspace, "bin");
      const outputPath = path.join(workspace, "pdf-text.txt");
      const filePath = path.join(workspace, "large.pdf");
      await fs.mkdir(binDir);
      await fs.writeFile(outputPath, "visible marker\n" + "x".repeat(800_100), "utf8");
      await fs.writeFile(filePath, "%PDF-1.7\nfixture", "utf8");
      const pdftotextPath = path.join(binDir, "pdftotext");
      await fs.writeFile(pdftotextPath, `#!/bin/sh\nif [ "$1" = "-v" ]; then exit 0; fi\n/bin/cat '${outputPath}'\n`, "utf8");
      await fs.chmod(pdftotextPath, 0o755);
      process.env.PATH = binDir;

      const evidence = await captureDocumentTarget({
        id: "pdf-cap",
        kind: "document",
        path: filePath,
        requiredText: ["visible marker", "missing marker"],
        forbiddenText: ["secret marker"],
        render: "none"
      });

      expect(evidence.files[0]?.textExtractionStatus).toBe("partial");
      expect(evidence.files[0]?.textLength).toBe(800_000);
      expect(evidence.files[0]?.textExtractionLimitations).toEqual([
        "PDF text character limit reached (800000)"
      ]);
      expect(evidence.files[0]?.requiredTextHits).toEqual(["visible marker"]);
      expect(evidence.requiredTextUnverified).toEqual(["missing marker"]);
      expect(evidence.forbiddenTextUnverified).toEqual(["secret marker"]);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("rejects a direct FIFO without opening or hashing it", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-fifo-"));
    try {
      const fifoPath = path.join(workspace, "blocked.pdf");
      await execFileAsync("mkfifo", [fifoPath]);
      const started = Date.now();
      const evidence = await captureDocumentTarget({
        id: "fifo",
        kind: "document",
        path: fifoPath,
        render: "all"
      });

      expect(Date.now() - started).toBeLessThan(1_000);
      expect(evidence.sourceType).toBe("unsupported");
      expect(evidence.files).toEqual([]);
      expect(evidence.incomplete).toBe(true);
      expect(evidence.error).toContain("regular file or directory");
      expect(evidence.tools).toEqual({ pdfinfo: false, pdftotext: false, pdftoppm: false, unzip: false });
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("rejects protected roots and protected paths reached through a symlinked ancestor before tool detection", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-protected-root-"));
    try {
      const gitDir = path.join(workspace, ".git");
      const qaunxiDir = path.join(workspace, ".qaunxi");
      await fs.mkdir(gitDir);
      await fs.mkdir(qaunxiDir);
      await fs.writeFile(path.join(gitDir, "secret.txt"), "git secret", "utf8");
      await fs.writeFile(path.join(qaunxiDir, "private.txt"), "qa secret", "utf8");
      await fs.symlink(gitDir, path.join(workspace, "indirect"));

      const direct = await captureDocumentTarget({ id: "git", kind: "document", path: gitDir });
      const nested = await captureDocumentTarget({ id: "qa", kind: "document", path: path.join(qaunxiDir, "private.txt") });
      const indirect = await captureDocumentTarget({ id: "indirect", kind: "document", path: path.join(workspace, "indirect", "secret.txt") });

      for (const evidence of [direct, nested, indirect]) {
        expect(evidence.sourceType).toBe("unsupported");
        expect(evidence.files).toEqual([]);
        expect(evidence.budgetUsage.toolCalls).toBe(0);
        expect(evidence.error).toContain("Protected .git and .qaunxi paths");
      }
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("force-kills a TERM-ignoring tool process group at the runtime deadline", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-tool-timeout-"));
    const previousPath = process.env.PATH;
    const parentPidPath = path.join(workspace, "parent.pid");
    const childPidPath = path.join(workspace, "child.pid");
    try {
      const binDir = path.join(workspace, "bin");
      await fs.mkdir(binDir);
      const pdfinfo = path.join(binDir, "pdfinfo");
      await fs.writeFile(pdfinfo, `#!/bin/sh
trap '' TERM
echo $$ > '${parentPidPath}'
( trap '' TERM; while :; do /bin/sleep 1; done ) &
echo $! > '${childPidPath}'
while :; do /bin/sleep 1; done
`, "utf8");
      await fs.chmod(pdfinfo, 0o755);
      process.env.PATH = binDir;
      const filePath = path.join(workspace, "input.txt");
      await fs.writeFile(filePath, "content", "utf8");

      const started = Date.now();
      const evidence = await captureDocumentTarget({ id: "timeout", kind: "document", path: filePath }, undefined, {
        maxToolElapsedMs: 100,
        maxDurationMs: 500
      });

      expect(Date.now() - started).toBeLessThan(1_500);
      expect(evidence.captureLimitations.some((item) => item.includes("runtime budget"))).toBe(true);
      const parentPid = Number(await fs.readFile(parentPidPath, "utf8"));
      const childPid = Number(await fs.readFile(childPidPath, "utf8"));
      await expect(waitForProcessExit(parentPid)).resolves.toBe(true);
      await expect(waitForProcessExit(childPid)).resolves.toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      for (const pidPath of [parentPidPath, childPidPath]) {
        const pid = Number(await fs.readFile(pidPath, "utf8").catch(() => ""));
        if (Number.isInteger(pid) && pid > 1) {
          try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
        }
      }
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("stops opendir consumption at the file limit and does not open a directory after an expired deadline", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-opendir-budget-"));
    const realOpendir = fs.opendir.bind(fs);
    let yielded = 0;
    let closeCalls = 0;
    const opendir = mock.method(fs, "opendir", async (dirPath: Parameters<typeof fs.opendir>[0], options?: Parameters<typeof fs.opendir>[1]) => {
      const directory = await realOpendir(dirPath, options);
      const wrapped = {
        async *[Symbol.asyncIterator]() {
          for await (const entry of directory) {
            yielded += 1;
            yield entry;
          }
        },
        async close() {
          closeCalls += 1;
          await directory.close().catch(() => undefined);
        }
      };
      return wrapped as Awaited<ReturnType<typeof fs.opendir>>;
    });
    try {
      await Promise.all(Array.from({ length: 50 }, (_, index) =>
        fs.writeFile(path.join(workspace, `file-${String(index).padStart(2, "0")}.txt`), "x", "utf8")
      ));

      const limited = await captureDocumentTarget({ id: "limited", kind: "document", path: workspace }, undefined, { maxFiles: 2 });
      expect(limited.files).toHaveLength(2);
      expect(yielded).toBe(2);
      expect(closeCalls).toBeGreaterThanOrEqual(1);
      expect(limited.captureLimitations).toContain("file inventory limit reached");

      yielded = 0;
      const entryLimited = await captureDocumentTarget({ id: "entry-limited", kind: "document", path: workspace }, undefined, { maxEntries: 3 });
      expect(yielded).toBe(3);
      expect(entryLimited.files).toHaveLength(2);
      expect(entryLimited.captureLimitations).toContain("directory entry visit limit reached");

      const callsBeforeDeadlineRun = opendir.mock.calls.length;
      const expired = await captureDocumentTarget({ id: "expired", kind: "document", path: workspace }, undefined, { maxDurationMs: 0 });
      expect(expired.files).toEqual([]);
      expect(opendir).toHaveBeenCalledTimes(callsBeforeDeadlineRun);
    } finally {
      opendir.mock.restore();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("keeps directory iteration anchored when an ancestor is swapped before opendir", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-opendir-swap-"));
    const rootPath = path.join(workspace, "root");
    const childPath = path.join(rootPath, "child");
    const originalChildPath = path.join(rootPath, "child-original");
    const outsidePath = path.join(workspace, "outside");
    const realOpendir = fs.opendir.bind(fs);
    let swapped = false;
    const opendir = mock.method(fs, "opendir", async (dirPath: Parameters<typeof fs.opendir>[0], options?: Parameters<typeof fs.opendir>[1]) => {
      const openedPath = String(dirPath);
      const canonicalOpenedPath = await fs.realpath(openedPath);
      if (!swapped && canonicalOpenedPath === childPath) {
        swapped = true;
        await fs.rename(childPath, originalChildPath);
        await fs.symlink(outsidePath, childPath, "dir");
      }
      return await realOpendir(dirPath, options);
    });
    try {
      await fs.mkdir(childPath, { recursive: true });
      await fs.mkdir(outsidePath, { recursive: true });
      await fs.writeFile(path.join(childPath, "safe.txt"), "public marker", "utf8");
      await fs.writeFile(path.join(outsidePath, "safe.txt"), "TOP SECRET OUTSIDE MARKER", "utf8");

      const evidence = await captureDocumentTarget({
        id: "opendir-swap",
        kind: "document",
        path: rootPath,
        forbiddenText: ["TOP SECRET OUTSIDE MARKER"],
        render: "none"
      });

      expect(swapped).toBe(true);
      expect(opendir.mock.calls.every(({ arguments: [openedPath] }) => String(openedPath).includes("/fd/"))).toBe(true);
      expect(evidence.files.some((file) => file.path === "child/safe.txt")).toBe(false);
      expect(evidence.forbiddenTextHits).toEqual([]);
      expect(evidence.forbiddenTextUnverified).toEqual(["TOP SECRET OUTSIDE MARKER"]);
      expect(evidence.discoveryLimitations.some((item) => item.includes("stable directory containment changed"))).toBe(true);
      expect(evidence.incomplete).toBe(true);
      expect(JSON.stringify(evidence)).not.toContain("TOP SECRET OUTSIDE MARKER ->");
    } finally {
      opendir.mock.restore();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("matches adversarial glob input without regular-expression backtracking", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-safe-glob-"));
    try {
      await fs.writeFile(path.join(workspace, `${"a".repeat(220)}.txt`), "content", "utf8");
      await fs.writeFile(path.join(workspace, "report[1].pdf"), "not a PDF", "utf8");
      const adversarial = `${"*a".repeat(200)}b`;
      const started = Date.now();
      const evidence = await captureDocumentTarget({
        id: "safe-glob",
        kind: "document",
        path: workspace,
        requiredFiles: [adversarial, "report[1].pdf"],
        render: "none"
      });

      expect(Date.now() - started).toBeLessThan(1_500);
      expect(evidence.requiredFilesMissing).toEqual([adversarial]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("uses no-follow stable handles when a file is swapped before opening", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-swap-"));
    const targetPath = path.join(workspace, "target.txt");
    const secretPath = path.join(workspace, "secret-source.txt");
    const realOpen = fs.open.bind(fs);
    let swapped = false;
    const open = mock.method(fs, "open", async (openPath: Parameters<typeof fs.open>[0], flags?: Parameters<typeof fs.open>[1], mode?: Parameters<typeof fs.open>[2]) => {
      if (!swapped && String(openPath) === targetPath) {
        swapped = true;
        await fs.rm(targetPath);
        await fs.symlink(secretPath, targetPath);
      }
      return mode === undefined ? await realOpen(openPath, flags) : await realOpen(openPath, flags, mode);
    });
    try {
      await fs.writeFile(targetPath, "public content", "utf8");
      await fs.writeFile(secretPath, "TOP SECRET MARKER", "utf8");
      const evidence = await captureDocumentTarget({
        id: "swap",
        kind: "document",
        path: targetPath,
        forbiddenText: ["TOP SECRET MARKER"]
      });

      expect(swapped).toBe(true);
      expect(evidence.files[0]).toMatchObject({ readable: false, sha256: "", hashStatus: "unavailable" });
      expect(evidence.forbiddenTextHits).toEqual([]);
      expect(evidence.forbiddenTextUnverified).toEqual(["TOP SECRET MARKER"]);
      expect(JSON.stringify(evidence)).not.toContain("TOP SECRET MARKER ->");
    } finally {
      open.mock.restore();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("enforces independent directory, depth, and file inventory limits", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-walk-budget-"));
    try {
      await fs.mkdir(path.join(workspace, "level-1", "level-2"), { recursive: true });
      await fs.writeFile(path.join(workspace, "root-a.txt"), "a", "utf8");
      await fs.writeFile(path.join(workspace, "root-b.txt"), "b", "utf8");
      await fs.writeFile(path.join(workspace, "level-1", "level-2", "deep.txt"), "deep", "utf8");
      const target = { id: "walk", kind: "document" as const, path: workspace, requiredFiles: ["**/deep.txt"], render: "none" as const };

      const directoryLimited = await captureDocumentTarget(target, undefined, { maxDirectories: 1 });
      const depthLimited = await captureDocumentTarget(target, undefined, { maxDepth: 1 });
      const fileLimited = await captureDocumentTarget(target, undefined, { maxFiles: 1 });

      expect(directoryLimited.budgetUsage.directoriesVisited).toBe(1);
      expect(directoryLimited.captureLimitations).toContain("directory inventory limit reached");
      expect(directoryLimited.requiredFilesMissing).toEqual([]);
      expect(directoryLimited.requiredFilesUnverified).toEqual(["**/deep.txt"]);
      expect(depthLimited.discoveryLimitations.some((item) => item.includes("maximum directory depth reached"))).toBe(true);
      expect(depthLimited.truncated).toBe(true);
      expect(fileLimited.files).toHaveLength(1);
      expect(fileLimited.captureLimitations).toContain("file inventory limit reached");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("records per-file and aggregate hash limits without publishing prefix hashes", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-hash-budget-"));
    try {
      const directPath = path.join(workspace, "direct.txt");
      await fs.writeFile(directPath, "four", "utf8");
      const perFile = await captureDocumentTarget({ id: "per-file", kind: "document", path: directPath }, undefined, {
        maxHashBytesPerFile: 3
      });
      expect(perFile.files[0]).toMatchObject({ hashStatus: "skipped-file-limit", hashBytes: 0, sha256: "" });

      await fs.writeFile(path.join(workspace, "second.txt"), "five", "utf8");
      const aggregate = await captureDocumentTarget({ id: "aggregate", kind: "document", path: workspace }, undefined, {
        maxHashBytesPerFile: 10,
        maxHashBytesTotal: 4
      });
      expect(aggregate.files.map((file) => file.hashStatus)).toEqual(["complete", "skipped-budget"]);
      expect(aggregate.files[1]?.sha256).toBe("");
      expect(aggregate.budgetUsage.hashBytesRead).toBe(4);
      expect(aggregate.incomplete).toBe(true);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("enforces extracted-text, tool-call, deadline, and defensive runtime rule limits", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-runtime-budget-"));
    try {
      await fs.writeFile(path.join(workspace, "a.txt"), "aaaaaa", "utf8");
      await fs.writeFile(path.join(workspace, "b.txt"), "bbbbbb", "utf8");
      const target = { id: "runtime", kind: "document" as const, path: workspace, requiredText: ["bbbb"], render: "none" as const };
      const textLimited = await captureDocumentTarget(target, undefined, {
        maxExtractedTextCharsPerFile: 100,
        maxExtractedTextCharsTotal: 5
      });
      expect(textLimited.files.map((file) => file.textLength)).toEqual([5, 0]);
      expect(textLimited.files.map((file) => file.textExtractionStatus)).toEqual(["partial", "unavailable"]);
      expect(textLimited.budgetUsage.extractedTextChars).toBe(5);
      expect(textLimited.requiredTextMissing).toEqual([]);
      expect(textLimited.requiredTextUnverified).toEqual(["bbbb"]);

      const toolLimited = await captureDocumentTarget(target, undefined, { maxToolCalls: 0 });
      expect(toolLimited.budgetUsage.toolCalls).toBe(0);
      expect(toolLimited.captureLimitations.some((item) => item.includes("tool call limit"))).toBe(true);
      expect(toolLimited.truncated).toBe(true);

      const deadlineLimited = await captureDocumentTarget(target, undefined, { maxDurationMs: 0 });
      expect(deadlineLimited.files).toEqual([]);
      expect(deadlineLimited.captureLimitations.some((item) => item.includes("deadline"))).toBe(true);
      expect(deadlineLimited.incomplete).toBe(true);

      const rules = Array.from({ length: 101 }, (_, index) => `required-${index}`);
      const ruleLimited = await captureDocumentTarget({
        id: "rules",
        kind: "document",
        path: path.join(workspace, "a.txt"),
        requiredText: rules,
        forbiddenText: ["x".repeat(513)]
      });
      expect(ruleLimited.captureLimitations.some((item) => item.includes("requiredText runtime rule count"))).toBe(true);
      expect(ruleLimited.captureLimitations.some((item) => item.includes("forbiddenText contains runtime rules longer"))).toBe(true);
      expect(ruleLimited.requiredTextUnverified).toHaveLength(100);
      expect(ruleLimited.forbiddenTextUnverified).toEqual([]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("uses collision-proof PDF artifact paths and emits working report links", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-render-path-"));
    const previousPath = process.env.PATH;
    try {
      const binDir = await installFakePdfTools(workspace, { pages: 2 });
      process.env.PATH = binDir;
      await fs.mkdir(path.join(workspace, "inputs", "a"), { recursive: true });
      await fs.writeFile(path.join(workspace, "inputs", "a", "b.pdf"), "%PDF-1.7\nfixture", "utf8");
      await fs.writeFile(path.join(workspace, "inputs", "a-b.pdf"), "%PDF-1.7\nfixture", "utf8");
      const target = { id: "render-paths", kind: "document" as const, path: path.join(workspace, "inputs"), render: "samples" as const };
      const runDir = path.join(workspace, "run");
      const evidence = await captureDocumentTarget(target, path.join(runDir, "evidence"));
      const artifactDirectories = new Set(evidence.files.flatMap((file) => file.pdfRender?.artifacts.map((artifact) => path.dirname(artifact.artifactPath)) ?? []));

      expect(evidence.files.every((file) => file.pdfRender?.artifacts.length === 2)).toBe(true);
      expect(artifactDirectories.size).toBe(2);
      for (const artifact of evidence.files.flatMap((file) => file.pdfRender?.artifacts ?? [])) {
        const artifactStat = await fs.lstat(artifact.artifactPath);
        expect(artifactStat.isFile()).toBe(true);
        expect(artifactStat.mode & 0o777).toBe(0o600);
        expect((await fs.lstat(path.dirname(artifact.artifactPath))).mode & 0o777).toBe(0o700);
      }

      const report: QAReport = {
        runId: "render-run",
        runDir,
        reportPath: path.join(runDir, "report.md"),
        mode: "document-qa",
        profile: "document",
        checkModules: ["documents"],
        projectName: "Render fixture",
        startedAt: "2026-07-17T00:00:00.000Z",
        finishedAt: "2026-07-17T00:00:01.000Z",
        durationMs: 1_000,
        summary: { status: "pass", findingCounts: { info: 0, low: 0, medium: 0, high: 0, critical: 0 } },
        targets: [{ target, browserEvidence: [], documentEvidence: evidence, findings: [] }],
        llmFindings: []
      };
      const markdown = renderMarkdownReport(report);
      for (const artifact of evidence.files.flatMap((file) => file.pdfRender?.artifacts ?? [])) {
        const relativeLink = encodeURI(path.relative(runDir, artifact.artifactPath).split(path.sep).join("/"));
        expect(markdown).toContain(`[artifact](${relativeLink})`);
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("renders PDF evidence during a no-report run and removes its private temporary artifacts", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-no-report-render-"));
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = await installFakePdfTools(workspace, { pages: 2 });
      const filePath = path.join(workspace, "deliverable.pdf");
      const outputDir = path.join(workspace, "runs");
      await fs.writeFile(filePath, "%PDF-1.7\nfixture", "utf8");
      const config: QAunxiConfig = {
        mode: "document-qa",
        profile: "document",
        projectName: "No-report PDF fixture",
        outputDir,
        targets: [{ id: "deliverable", kind: "document", path: filePath, render: "samples" }],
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
        llm: { enabled: false, provider: "openai", apiKeyEnv: "OPENAI_API_KEY", model: "gpt-5-mini" },
        learning: { enabled: false, autoPromoteExplicit: true }
      };

      const report = await runQa(config);
      const render = report.targets[0]?.documentEvidence?.files[0]?.pdfRender;

      expect(report.reportPath).toBeUndefined();
      expect(render).toMatchObject({
        mode: "samples",
        attemptedPages: [1, 2],
        failures: [],
        truncated: false
      });
      expect(render?.unavailableReason).toBeUndefined();
      expect(render?.artifacts.map((artifact) => artifact.page)).toEqual([1, 2]);
      for (const artifact of render?.artifacts ?? []) {
        await expect(fs.stat(artifact.artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await expect(fs.stat(outputDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("records render-all caps and individual page failures", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-render-cap-"));
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = await installFakePdfTools(workspace, { pages: 5, failPages: [2] });
      const filePath = path.join(workspace, "all.pdf");
      await fs.writeFile(filePath, "%PDF-1.7\nfixture", "utf8");
      const evidence = await captureDocumentTarget({ id: "render-all", kind: "document", path: filePath, render: "all" }, path.join(workspace, "evidence"), {
        maxRenderPages: 3
      });
      const render = evidence.files[0]?.pdfRender;

      expect(render).toMatchObject({
        mode: "all",
        pageCap: 3,
        eligiblePageCount: 5,
        attemptedPages: [1, 2, 3],
        truncated: true,
        failures: [{ page: 2, reason: "tool-failed" }]
      });
      expect(render?.artifacts.map((artifact) => artifact.page)).toEqual([1, 3]);
      expect(evidence.captureLimitations.some((item) => item.includes("render page limit"))).toBe(true);
      expect(evidence.incomplete).toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("renders a capped prefix for huge safe page counts and rejects unsafe counts", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-huge-page-count-"));
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = await installFakePdfTools(workspace, {
        pages: 1_000_000_000,
        requiredScaleTo: 1_600
      });
      const hugePath = path.join(workspace, "huge.pdf");
      await fs.writeFile(hugePath, "%PDF-1.7\nfixture", "utf8");
      const huge = await captureDocumentTarget(
        { id: "huge", kind: "document", path: hugePath, render: "all" },
        path.join(workspace, "huge-evidence"),
        { maxRenderPages: 3 }
      );

      expect(huge.files[0]?.pdfRender).toMatchObject({
        eligiblePageCount: 1_000_000_000,
        attemptedPages: [1, 2, 3],
        truncated: true,
        failures: []
      });
      expect(huge.files[0]?.pdfRender?.artifacts.map((artifact) => artifact.page)).toEqual([1, 2, 3]);

      process.env.PATH = await installFakePdfTools(workspace, { pages: Number.MAX_SAFE_INTEGER + 1 });
      const unsafePath = path.join(workspace, "unsafe.pdf");
      await fs.writeFile(unsafePath, "%PDF-1.7\nfixture", "utf8");
      const unsafe = await captureDocumentTarget(
        { id: "unsafe", kind: "document", path: unsafePath, render: "all" },
        path.join(workspace, "unsafe-evidence")
      );
      expect(unsafe.files[0]).toMatchObject({ pdfMetadata: "fail", pdfPageCount: undefined });
      expect(unsafe.files[0]?.pdfRender?.unavailableReason).toBe("PDF page count unavailable");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("enforces raster output caps and removes oversized or failed partial artifacts", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-render-output-cap-"));
    const previousPath = process.env.PATH;
    try {
      const filePath = path.join(workspace, "output.pdf");
      await fs.writeFile(filePath, "%PDF-1.7\nfixture", "utf8");

      process.env.PATH = await installFakePdfTools(workspace, { pages: 2, outputBytes: 64, requiredScaleTo: 1_600 });
      const perArtifactDir = path.join(workspace, "per-artifact");
      const perArtifact = await captureDocumentTarget(
        { id: "per-artifact", kind: "document", path: filePath, render: "all" },
        perArtifactDir,
        { maxRenderArtifactBytes: 32, maxRenderBytesTotal: 100 }
      );
      expect(perArtifact.files[0]?.pdfRender).toMatchObject({
        artifacts: [],
        failures: [{ page: 1, reason: "output-too-large" }],
        truncated: true
      });
      expect(perArtifact.captureLimitations.some((item) => item.includes("artifact byte limit"))).toBe(true);
      expect(await renderOutputNames(perArtifactDir)).toEqual([]);

      process.env.PATH = await installFakePdfTools(workspace, { pages: 2, outputBytes: 15, requiredScaleTo: 1_600 });
      const aggregateDir = path.join(workspace, "aggregate");
      const aggregate = await captureDocumentTarget(
        { id: "aggregate", kind: "document", path: filePath, render: "all" },
        aggregateDir,
        { maxRenderArtifactBytes: 64, maxRenderBytesTotal: 20 }
      );
      expect(aggregate.files[0]?.pdfRender?.artifacts.map((artifact) => artifact.page)).toEqual([1]);
      expect(aggregate.files[0]?.pdfRender?.failures).toEqual([{ page: 2, reason: "output-too-large" }]);
      expect(aggregate.captureLimitations.some((item) => item.includes("aggregate PDF render output"))).toBe(true);
      expect(await renderOutputNames(aggregateDir)).toEqual(["page-1.png"]);

      process.env.PATH = await installFakePdfTools(workspace, { pages: 1, partialFailPages: [1], requiredScaleTo: 1_600 });
      const failedDir = path.join(workspace, "failed");
      const failed = await captureDocumentTarget(
        { id: "failed", kind: "document", path: filePath, render: "all" },
        failedDir
      );
      expect(failed.files[0]?.pdfRender?.failures).toEqual([{ page: 1, reason: "tool-failed" }]);
      expect(await renderOutputNames(failedDir)).toEqual([]);

      process.env.PATH = await installFakePdfTools(workspace, { pages: 1, hangingPages: [1], requiredScaleTo: 1_600 });
      const timedOutDir = path.join(workspace, "timed-out");
      const timedOut = await captureDocumentTarget(
        { id: "timed-out", kind: "document", path: filePath, render: "all" },
        timedOutDir,
        { maxToolElapsedMs: 250, maxDurationMs: 1_000 }
      );
      expect(timedOut.files[0]?.pdfRender?.failures).toEqual([{ page: 1, reason: "budget-exhausted" }]);
      expect(await renderOutputNames(timedOutDir)).toEqual([]);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("requires complete bounded per-page metadata before declaring an A4 PDF", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-a4-coverage-"));
    const previousPath = process.env.PATH;
    try {
      const filePath = path.join(workspace, "pages.pdf");
      await fs.writeFile(filePath, "%PDF-1.7\nfixture", "utf8");

      process.env.PATH = await installFakePdfTools(workspace, {
        pages: 2,
        pageSizes: ["595.28 x 841.89 pts (A4)", "612 x 792 pts (letter)"]
      });
      const mixedTarget = { id: "mixed", kind: "document" as const, path: filePath, requireA4: true, render: "none" as const };
      const mixed = await captureDocumentTarget(mixedTarget);
      expect(mixed.files[0]).toMatchObject({ pdfPageCount: 2, pdfA4: false, pdfPageSize: "612 x 792 pts (letter)" });
      expect(evaluateDocumentEvidence(mixedTarget, mixed).map((finding) => finding.id)).toContain("mixed:document-pdf-not-a4");

      process.env.PATH = await installFakePdfTools(workspace, {
        pages: 5,
        pageSizes: Array.from({ length: 5 }, () => "595.28 x 841.89 pts (A4)")
      });
      const cappedTarget = { id: "capped-a4", kind: "document" as const, path: filePath, requireA4: true, render: "none" as const };
      const capped = await captureDocumentTarget(cappedTarget, undefined, { maxPdfMetadataPages: 2 });
      expect(capped.files[0]).toMatchObject({ pdfPageCount: 5, pdfA4: undefined });
      expect(capped.captureLimitations.some((item) => item.includes("A4 metadata page limit"))).toBe(true);
      expect(evaluateDocumentEvidence(cappedTarget, capped).map((finding) => finding.id)).toContain("capped-a4:document-pdf-a4-unverified");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("escapes document names, errors, evidence, and artifact links in Markdown", notOnWindows, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-document-markdown-"));
    try {
      const filePath = path.join(workspace, "evil](javascript:alert(1)).txt");
      await fs.writeFile(filePath, "content", "utf8");
      const target = { id: "docs\n## injected [link](javascript:alert(1))", kind: "document" as const, path: workspace, render: "none" as const };
      const evidence = await captureDocumentTarget(target);
      evidence.captureLimitations.push("limit\n## injected [click](javascript:alert(1))");
      evidence.captureLimitationCount += 1;
      evidence.files[0]!.error = "failure\n## injected [click](javascript:alert(1))";
      evidence.files[0]!.pdfRender = {
        mode: "samples",
        pageCap: 1,
        eligiblePageCount: 1,
        attemptedPages: [1],
        artifacts: [{ page: 1, artifactPath: path.join(workspace, "artifact) [click](javascript:alert(1)).png") }],
        failures: [],
        truncated: false
      };
      const report: QAReport = {
        runId: "markdown-run",
        reportPath: path.join(workspace, "report.md"),
        mode: "document-qa",
        profile: "document",
        checkModules: ["documents"],
        projectName: "Markdown fixture",
        startedAt: "2026-07-17T00:00:00.000Z",
        finishedAt: "2026-07-17T00:00:01.000Z",
        durationMs: 1_000,
        summary: { status: "fail", findingCounts: { info: 0, low: 0, medium: 0, high: 1, critical: 0 } },
        targets: [{
          target,
          browserEvidence: [],
          documentEvidence: evidence,
          findings: [{
            id: "markdown-injection",
            targetId: target.id,
            severity: "high",
            category: "document",
            title: "bad\n## injected",
            detail: "[click](javascript:alert(1))",
            recommendation: "<script>alert(1)</script>",
            evidence: ["evidence\n## injected [click](javascript:alert(1))"]
          }]
        }],
        llmFindings: []
      };

      const markdown = renderMarkdownReport(report);
      expect(markdown).not.toContain("\n## injected");
      expect(markdown).not.toContain("[click](javascript:");
      expect(markdown).not.toContain("<script>");
      expect(markdown).toContain("\\[click\\]\\(javascript:alert\\(1\\)\\)");
      expect(markdown).toContain("artifact%29%20%5Bclick%5D%28javascript%3Aalert%281%29%29.png");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
