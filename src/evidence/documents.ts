import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants, type Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  DocumentArchiveIntegrity,
  DocumentEvidence,
  DocumentFileEvidence,
  DocumentFileKind,
  DocumentHashStatus,
  DocumentPdfRenderEvidence,
  DocumentPdfMetadataStatus,
  DocumentTargetConfig,
  DocumentTextExtractionStatus,
  DocumentToolAvailability
} from "../core/types.ts";
import { ensurePrivateDir, sanitizeFilePart } from "../utils/files.ts";

export interface DocumentCaptureLimits {
  maxFiles: number;
  maxEntries: number;
  maxDirectories: number;
  maxDepth: number;
  maxHashBytesPerFile: number;
  maxHashBytesTotal: number;
  maxExtractedTextCharsPerFile: number;
  maxExtractedTextCharsTotal: number;
  maxToolCalls: number;
  maxToolElapsedMs: number;
  maxToolInputBytes: number;
  maxDurationMs: number;
  maxRenderPages: number;
  maxRenderDimension: number;
  maxRenderArtifactBytes: number;
  maxRenderBytesTotal: number;
  maxPdfMetadataPages: number;
}

export const documentCaptureLimits: Readonly<DocumentCaptureLimits> = Object.freeze({
  maxFiles: 2_000,
  maxEntries: 5_000,
  maxDirectories: 2_000,
  maxDepth: 32,
  maxHashBytesPerFile: 64 * 1024 * 1024,
  maxHashBytesTotal: 256 * 1024 * 1024,
  maxExtractedTextCharsPerFile: 800_000,
  maxExtractedTextCharsTotal: 64 * 1024 * 1024,
  maxToolCalls: 128,
  maxToolElapsedMs: 30_000,
  maxToolInputBytes: 512 * 1024 * 1024,
  maxDurationMs: 60_000,
  maxRenderPages: 24,
  maxRenderDimension: 1_600,
  maxRenderArtifactBytes: 16 * 1024 * 1024,
  maxRenderBytesTotal: 64 * 1024 * 1024,
  maxPdfMetadataPages: 256
});

const maxTextBytes = 2 * 1024 * 1024;
const maxArchiveEntries = 16;
const maxArchiveListingBytes = 64 * 1024;
const maxRulesPerField = 100;
const maxRuleChars = 512;
const maxExtensionChars = 32;
const maxLimitationSamples = 100;
const maxFileMatchSamplesPerRule = 10;
const protectedDirs = new Set([".git", ".qaunxi"]);
const generatedDirs = new Set(["node_modules", "dist", "coverage", "__pycache__"]);
const placeholderMarkers = ["[insert", "[replace", "todo", "tbd", "fixme", "placeholder", "do_not_upload", "[blocked", "blocked:", "_blocked_"];
const officeExtensions = new Set([".docx", ".docm", ".xlsx", ".xlsm", ".pptx", ".pptm", ".odt", ".ods", ".odp"]);
const archiveExtensions = new Set([".zip", ".jar", ".7z", ".rar"]);
const textExtensions = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".tex",
  ".json",
  ".csv",
  ".tsv",
  ".xml",
  ".html",
  ".htm",
  ".yaml",
  ".yml",
  ".log"
]);
const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".tif", ".tiff", ".bmp"]);

interface ToolResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  budgetExhausted?: boolean;
  outputTruncated?: boolean;
  launchFailed?: boolean;
}

interface PdfInfo {
  pageCount?: number;
  pageSize?: string;
  a4?: boolean;
}

interface PdfInspection {
  ok: boolean;
  info?: PdfInfo;
}

interface FileInventory {
  files: string[];
  discoveryErrors: string[];
  discoveryLimitations: string[];
  discoveryLimitationCount: number;
  truncated: boolean;
}

interface WalkContext {
  rootPath: string;
  canonicalRootPath: string;
  files: string[];
  discoveryErrors: string[];
  discoveryLimitations: string[];
  discoveryLimitationCount: number;
  explicitPatterns: string[];
  budget: CaptureBudget;
  truncated: boolean;
}

interface StableDirectory {
  handle?: FileHandle;
  initialStat: Stats;
  opendirPath: string;
}

interface TextExtraction {
  text: string;
  status: DocumentTextExtractionStatus;
  limitations: string[];
}

interface HashInspection {
  sha256: string;
  status: DocumentHashStatus;
  bytesRead: number;
  error?: string;
}

interface CaptureBudget {
  limits: DocumentCaptureLimits;
  deadlineAt: number;
  directoriesVisited: number;
  entriesVisited: number;
  hashBytesRead: number;
  extractedTextChars: number;
  toolCalls: number;
  toolElapsedMs: number;
  toolInputBytes: number;
  renderOutputBytes: number;
  requiredTextSamples: Set<string>;
  forbiddenTextSamples: Set<string>;
  placeholderSamples: Set<string>;
  limitations: string[];
  limitationCount: number;
}

export async function captureDocumentTarget(
  target: DocumentTargetConfig,
  evidenceDir?: string,
  limitOverrides: Partial<DocumentCaptureLimits> = {}
): Promise<DocumentEvidence> {
  const started = Date.now();
  const rootPath = path.resolve(target.path);
  const budget = createCaptureBudget(started, limitOverrides);
  const boundedTarget = boundRuntimeRules(target, budget);
  const unavailableTools: DocumentToolAvailability = { pdfinfo: false, pdftotext: false, pdftoppm: false, unzip: false };

  let stat;
  try {
    stat = await fs.lstat(rootPath);
  } catch (error) {
    return failedDocumentEvidence(target, boundedTarget, rootPath, "file", budget, unavailableTools, started, errorMessage(error));
  }

  if (!stat.isDirectory() && !stat.isFile()) {
    return failedDocumentEvidence(
      target,
      boundedTarget,
      rootPath,
      "unsupported",
      budget,
      unavailableTools,
      started,
      "Document target must be a regular file or directory."
    );
  }

  let canonicalRootPath: string;
  try {
    canonicalRootPath = await fs.realpath(rootPath);
  } catch (error) {
    return failedDocumentEvidence(target, boundedTarget, rootPath, "unsupported", budget, unavailableTools, started, errorMessage(error));
  }
  if (hasProtectedPathSegment(rootPath) || hasProtectedPathSegment(canonicalRootPath)) {
    return failedDocumentEvidence(
      target,
      boundedTarget,
      rootPath,
      "unsupported",
      budget,
      unavailableTools,
      started,
      "Protected .git and .qaunxi paths cannot be inspected as document targets."
    );
  }

  const sourceType = stat.isDirectory() ? "directory" : "file";
  const tools = await detectTools(budget);
  const inventory = stat.isDirectory()
    ? await listFiles(rootPath, canonicalRootPath, boundedTarget, budget)
    : { files: [rootPath], discoveryErrors: [], discoveryLimitations: [], discoveryLimitationCount: 0, truncated: false };
  const absoluteFiles: string[] = [];
  for (const candidate of inventory.files) {
    if (sourceType === "file" || await regularFilePathIsContained(candidate, canonicalRootPath)) {
      absoluteFiles.push(candidate);
      continue;
    }
    addCaptureLimitation(budget, "document inventory containment validation failed");
    inventory.discoveryLimitationCount += 1;
    if (inventory.discoveryLimitations.length < maxLimitationSamples) {
      inventory.discoveryLimitations.push(`${relativePath(rootPath, candidate, "directory")}: file escaped or changed after discovery`);
    }
    inventory.truncated = true;
  }
  const relativeFiles = absoluteFiles.map((filePath) => relativePath(rootPath, filePath, sourceType));
  const requiredFilePatterns = boundedTarget.requiredFiles ?? [];
  const unmatchedRequiredFiles: string[] = [];
  requiredRuleLoop: for (let patternIndex = 0; patternIndex < requiredFilePatterns.length; patternIndex += 1) {
    const pattern = requiredFilePatterns[patternIndex]!;
    let matched = false;
    for (const filePath of relativeFiles) {
      if (Date.now() >= budget.deadlineAt) {
        hasTimeRemaining(budget, "document path-rule matching deadline reached");
        unmatchedRequiredFiles.push(...requiredFilePatterns.slice(patternIndex));
        break requiredRuleLoop;
      }
      if (matchesPathPattern(filePath, pattern)) {
        matched = true;
        break;
      }
    }
    if (!matched) unmatchedRequiredFiles.push(pattern);
  }

  const forbiddenFilesPresent: string[] = [];
  let forbiddenFilesPresentCount = 0;
  let forbiddenFileMatchingComplete = true;
  const matchedForbiddenFiles = new Set<string>();
  const matchedForbiddenPairs = new Set<string>();
  forbiddenRuleLoop: for (const pattern of boundedTarget.forbiddenFiles ?? []) {
    let sampleCount = 0;
    for (const filePath of relativeFiles) {
      if (Date.now() >= budget.deadlineAt) {
        hasTimeRemaining(budget, "document path-rule matching deadline reached");
        forbiddenFileMatchingComplete = false;
        break forbiddenRuleLoop;
      }
      if (!matchesPathPattern(filePath, pattern)) continue;
      const pairKey = `${pattern}\0${filePath}`;
      if (matchedForbiddenPairs.has(pairKey)) continue;
      matchedForbiddenPairs.add(pairKey);
      matchedForbiddenFiles.add(pattern);
      forbiddenFilesPresentCount += 1;
      if (sampleCount < maxFileMatchSamplesPerRule) {
        forbiddenFilesPresent.push(`${pattern} -> ${filePath}`);
        sampleCount += 1;
      }
    }
  }
  const forbiddenFilesPresentSamplesTruncated = forbiddenFilesPresentCount > forbiddenFilesPresent.length;

  const files: DocumentFileEvidence[] = [];
  let inspectionTruncated = false;
  for (const filePath of absoluteFiles) {
    if (!hasTimeRemaining(budget, "document inspection deadline reached")) {
      inspectionTruncated = true;
      break;
    }
    const relative = relativePath(rootPath, filePath, sourceType);
    files.push(await inspectFile(
      boundedTarget,
      filePath,
      relative,
      tools,
      budget,
      evidenceDir,
      sourceType === "directory" ? canonicalRootPath : undefined
    ));
  }

  const unresolvedRequiredText = (boundedTarget.requiredText ?? []).filter(
    (term) => !files.some((file) => file.requiredTextHits.includes(term))
  );
  const forbiddenTextHits = files.flatMap((file) =>
    file.forbiddenTextHits.map((term) => `${term} -> ${file.path}`)
  );
  const incompleteTextFiles = files.filter((file) =>
    isTextCapable(file.kind) && (file.textExtractionStatus === "partial" || file.textExtractionStatus === "unavailable")
  );
  const incompleteFileEvidence = files.some((file) =>
    file.hashStatus !== "complete" ||
    file.pdfRender?.truncated ||
    Boolean(file.pdfRender?.unavailableReason) ||
    (file.pdfRender?.failures.length ?? 0) > 0
  );
  const inventoryChecksAreComplete = inventory.discoveryErrors.length === 0 &&
    inventory.discoveryLimitationCount === 0 &&
    !inventory.truncated &&
    !inspectionTruncated &&
    budget.limitationCount === 0;
  forbiddenFileMatchingComplete &&= inventoryChecksAreComplete;
  const requiredFilesMissing = inventoryChecksAreComplete ? unmatchedRequiredFiles : [];
  const requiredFilesUnverified = inventoryChecksAreComplete ? [] : unmatchedRequiredFiles;
  const forbiddenFilesUnverified = inventoryChecksAreComplete
    ? []
    : (boundedTarget.forbiddenFiles ?? []).filter((pattern) => !matchedForbiddenFiles.has(pattern));
  const textChecksAreComplete = incompleteTextFiles.length === 0 &&
    inventoryChecksAreComplete &&
    !incompleteFileEvidence;
  const requiredTextMissing = textChecksAreComplete ? unresolvedRequiredText : [];
  const requiredTextUnverified = textChecksAreComplete ? [] : unresolvedRequiredText;
  const matchedForbiddenText = new Set(files.flatMap((file) => file.forbiddenTextHits));
  const forbiddenTextUnverified = textChecksAreComplete
    ? []
    : (boundedTarget.forbiddenText ?? []).filter((term) => !matchedForbiddenText.has(term));
  const placeholderHits = files.flatMap((file) => file.placeholderHits.map((marker) => `${marker} -> ${file.path}`));
  const incomplete = !inventoryChecksAreComplete || incompleteTextFiles.length > 0 || incompleteFileEvidence;

  return {
    targetId: target.id,
    rootPath,
    sourceType,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    requiredFilesMissing,
    requiredFilesUnverified,
    forbiddenFilesPresent,
    forbiddenFilesPresentCount,
    forbiddenFilesPresentSamplesTruncated,
    forbiddenFileMatchingComplete,
    forbiddenFilesUnverified,
    requiredTextMissing,
    requiredTextUnverified,
    forbiddenTextHits,
    forbiddenTextUnverified,
    placeholderHits,
    discoveryErrors: inventory.discoveryErrors,
    discoveryLimitations: inventory.discoveryLimitations,
    discoveryLimitationCount: inventory.discoveryLimitationCount,
    captureLimitations: budget.limitations,
    captureLimitationCount: budget.limitationCount,
    incomplete,
    budgetUsage: budgetUsage(budget),
    tools,
    durationMs: Date.now() - started,
    truncated: inventory.truncated || inspectionTruncated || budget.limitationCount > 0
  };
}

async function inspectFile(
  target: DocumentTargetConfig,
  filePath: string,
  relative: string,
  tools: DocumentToolAvailability,
  budget: CaptureBudget,
  evidenceDir?: string,
  containmentRoot?: string
): Promise<DocumentFileEvidence> {
  const extension = path.extname(filePath).toLowerCase();
  const kind = fileKind(extension);
  let sizeBytes = 0;
  let sha256 = "";
  let hashStatus: DocumentHashStatus = "unavailable";
  let hashBytes = 0;
  let readable = true;
  let error: string | undefined;
  let initialStat: Stats | undefined;
  let stableHandle: FileHandle | undefined;

  try {
    const lexicalStat = await fs.lstat(filePath);
    if (!lexicalStat.isFile()) throw new Error("Path is no longer a regular file.");
    stableHandle = await openReadOnlyNoFollow(filePath);
    const stableStat = await stableHandle.stat();
    if (!stableStat.isFile() || !sameFileIdentity(lexicalStat, stableStat)) {
      throw new Error("File changed before a stable inspection handle could be opened.");
    }
    if (containmentRoot && !await stableHandleIsContained(stableHandle, filePath, containmentRoot)) {
      addCaptureLimitation(budget, `inspection blocked for ${relative}: stable file handle escaped the document root`);
      throw new Error("Stable file handle escaped the document root.");
    }
    initialStat = stableStat;
    sizeBytes = stableStat.size;
  } catch (inspectionError) {
    await stableHandle?.close().catch(() => undefined);
    stableHandle = undefined;
    readable = false;
    error = errorMessage(inspectionError);
  }

  const canHash = readable && hasTimeRemaining(budget, `hash skipped for ${relative}: capture deadline reached`);
  if (canHash) {
    const hashed = await sha256File(filePath, sizeBytes, relative, budget, stableHandle);
    sha256 = hashed.sha256;
    hashStatus = hashed.status;
    hashBytes = hashed.bytesRead;
    if (hashed.status === "unavailable") {
      readable = false;
      error = hashed.error ?? "File could not be hashed.";
    }
  } else if (readable) {
    hashStatus = "skipped-budget";
  }

  let text = "";
  let textExtractionStatus: DocumentTextExtractionStatus = isTextCapable(kind) ? "unavailable" : "not-applicable";
  let textExtractionLimitations: string[] = readable || !isTextCapable(kind) ? [] : ["file could not be read"];
  let textTruncated = false;
  let pdfInfo: PdfInfo | undefined;
  let pdfMetadata: DocumentPdfMetadataStatus = "not-applicable";
  let archiveIntegrity: DocumentArchiveIntegrity = "not-applicable";
  let pdfRender: DocumentPdfRenderEvidence | undefined;

  const canInspectContent = readable && hasTimeRemaining(budget, `content inspection skipped for ${relative}: capture deadline reached`);
  if (canInspectContent) {
    if (kind === "text") {
      const extracted = await readTextPrefix(filePath, stableHandle);
      text = extracted ?? "";
      textTruncated = sizeBytes > maxTextBytes;
      textExtractionStatus = extracted === undefined ? "unavailable" : textTruncated ? "partial" : "complete";
      textExtractionLimitations = extracted === undefined
        ? ["text file could not be read"]
        : textTruncated
          ? [`text byte limit reached (${maxTextBytes})`]
          : [];
    } else if (kind === "pdf") {
      const hasPdfHeader = await fileStartsWithPdfHeader(filePath, stableHandle);
      pdfMetadata = hasPdfHeader ? "unavailable" : "fail";
      if (tools.pdftotext) {
        const toolInput = stableToolInput(filePath, stableHandle);
        const extracted = await runTool("pdftotext", ["-layout", toolInput.path, "-"], budget, sizeBytes, 10_000, 8 * 1024 * 1024, toolInput.fd);
        const bounded = boundToolText(extracted, "pdftotext", budget.limits.maxExtractedTextCharsPerFile);
        text = bounded.text;
        textExtractionStatus = bounded.status;
        textExtractionLimitations = bounded.limitations;
        textTruncated = bounded.status === "partial";
      } else {
        textExtractionLimitations = ["pdftotext is unavailable"];
      }
      if (hasPdfHeader && tools.pdfinfo) {
        const inspected = await readPdfInfo(filePath, budget, sizeBytes, Boolean(target.requireA4), relative, stableHandle);
        pdfInfo = inspected.info;
        pdfMetadata = inspected.ok ? "pass" : "fail";
      }
      if (target.render !== "none") {
        pdfRender = await renderPdfEvidence({
          filePath,
          relative,
          sizeBytes,
          pageCount: pdfInfo?.pageCount,
          evidenceDir,
          mode: target.render === "all" ? "all" : "samples",
          pdftoppmAvailable: tools.pdftoppm,
          budget,
          stableHandle
        });
      }
    } else if (kind === "office" || kind === "archive") {
      if (tools.unzip && (kind === "office" || extension === ".zip")) {
        archiveIntegrity = await testArchive(filePath, budget, sizeBytes, stableHandle);
        const extracted = await extractArchiveText(filePath, extension, budget, sizeBytes, stableHandle);
        text = extracted.text;
        textExtractionStatus = extracted.status;
        textExtractionLimitations = extracted.limitations;
        textTruncated = extracted.status === "partial";
      } else {
        archiveIntegrity = "unavailable";
        textExtractionLimitations = [tools.unzip
          ? `text extraction is unsupported for ${extension || "this archive format"}`
          : "unzip is unavailable"];
      }
    }
  } else if (readable && isTextCapable(kind)) {
    textExtractionLimitations = ["content inspection skipped after capture deadline"];
  }

  if (kind === "pdf" && target.render !== "none" && !pdfRender) {
    pdfRender = {
      mode: target.render === "all" ? "all" : "samples",
      pageCap: budget.limits.maxRenderPages,
      eligiblePageCount: 0,
      attemptedPages: [],
      artifacts: [],
      failures: [],
      truncated: false,
      unavailableReason: readable ? "PDF rendering unavailable" : "file unreadable"
    };
  }

  if (initialStat && (
    !await pathMatchesSnapshot(filePath, initialStat) ||
    containmentRoot !== undefined && stableHandle !== undefined &&
      !await stableHandleIsContained(stableHandle, filePath, containmentRoot)
  )) {
    addCaptureLimitation(budget, `inspection discarded for ${relative}: file changed or became a symbolic link`);
    await cleanupRenderArtifacts(pdfRender, relative, budget);
    readable = false;
    error = "File changed or became a symbolic link while it was being inspected.";
    sha256 = "";
    hashStatus = "unavailable";
    text = "";
    textExtractionStatus = isTextCapable(kind) ? "unavailable" : "not-applicable";
    textExtractionLimitations = isTextCapable(kind) ? ["inspection discarded because the file changed"] : [];
    textTruncated = false;
    pdfInfo = undefined;
    pdfMetadata = kind === "pdf" ? "unavailable" : "not-applicable";
    archiveIntegrity = kind === "office" || kind === "archive" ? "unavailable" : "not-applicable";
    if (pdfRender) {
      pdfRender.artifacts = [];
      pdfRender.truncated = true;
      pdfRender.unavailableReason = "source file changed during rendering";
    }
  }

  if (isTextCapable(kind)) {
    const budgeted = applyExtractedTextBudget({
      text,
      status: textExtractionStatus,
      limitations: textExtractionLimitations
    }, relative, budget);
    text = budgeted.text;
    textExtractionStatus = budgeted.status;
    textExtractionLimitations = budgeted.limitations;
    textTruncated ||= budgeted.status === "partial" || budgeted.limitations.some((item) => /limit reached/i.test(item));
  }

  const requiredTextHits = sampleFirstTextMatches(text, target.requiredText ?? [], budget.requiredTextSamples, budget);
  const forbiddenTextHits = sampleFirstTextMatches(text, target.forbiddenText ?? [], budget.forbiddenTextSamples, budget);
  const placeholderHits = sampleFirstTextMatches(text, placeholderMarkers, budget.placeholderSamples, budget);

  const evidence: DocumentFileEvidence = {
    path: relative,
    extension,
    kind,
    sizeBytes,
    sha256,
    hashStatus,
    hashBytes,
    readable,
    extractionAvailable: textExtractionStatus === "complete" || textExtractionStatus === "partial",
    textExtractionStatus,
    textExtractionLimitations,
    textLength: text.length,
    textTruncated,
    requiredTextHits,
    forbiddenTextHits,
    placeholderHits,
    pdfPageCount: pdfInfo?.pageCount,
    pdfPageSize: pdfInfo?.pageSize,
    pdfA4: pdfInfo?.a4,
    pdfMetadata,
    pdfRender,
    archiveIntegrity,
    error
  };
  await stableHandle?.close().catch(() => undefined);
  return evidence;
}

async function listFiles(
  rootPath: string,
  canonicalRootPath: string,
  target: DocumentTargetConfig,
  budget: CaptureBudget
): Promise<FileInventory> {
  const context: WalkContext = {
    rootPath,
    canonicalRootPath,
    files: [],
    discoveryErrors: [],
    discoveryLimitations: [],
    discoveryLimitationCount: 0,
    explicitPatterns: [...(target.requiredFiles ?? []), ...(target.forbiddenFiles ?? [])].map(normalizePathPattern),
    budget,
    truncated: false
  };
  await walk(rootPath, context, undefined, 0);
  context.files.sort((left, right) => relativePath(rootPath, left, "directory").localeCompare(relativePath(rootPath, right, "directory")));
  return {
    files: context.files,
    discoveryErrors: context.discoveryErrors,
    discoveryLimitations: context.discoveryLimitations,
    discoveryLimitationCount: context.discoveryLimitationCount,
    truncated: context.truncated
  };
}

async function walk(dirPath: string, context: WalkContext, activePatterns: string[] | undefined, depth: number): Promise<void> {
  const relativeDirectory = relativePath(context.rootPath, dirPath, "directory") || ".";
  if (!hasTimeRemaining(context.budget, "document discovery deadline reached")) {
    addDiscoveryLimitation(context, `${relativeDirectory}: directory skipped after capture deadline`);
    context.truncated = true;
    return;
  }
  if (depth > context.budget.limits.maxDepth) {
    addDiscoveryLimitation(context, `${relativeDirectory}: maximum directory depth reached`);
    context.truncated = true;
    return;
  }
  if (context.budget.directoriesVisited >= context.budget.limits.maxDirectories) {
    addCaptureLimitation(context.budget, "directory inventory limit reached");
    addDiscoveryLimitation(context, `${relativeDirectory}: directory skipped after directory limit`);
    context.truncated = true;
    return;
  }
  context.budget.directoriesVisited += 1;

  if (context.files.length >= context.budget.limits.maxFiles) {
    addCaptureLimitation(context.budget, "file inventory limit reached");
    addDiscoveryLimitation(context, `${relativeDirectory}: directory skipped after file limit`);
    context.truncated = true;
    return;
  }
  if (context.budget.entriesVisited >= context.budget.limits.maxEntries) {
    addCaptureLimitation(context.budget, "directory entry visit limit reached");
    addDiscoveryLimitation(context, `${relativeDirectory}: directory skipped after entry visit limit`);
    context.truncated = true;
    return;
  }

  let stableDirectory: StableDirectory | undefined;
  let directory;
  try {
    stableDirectory = await openStableDirectory(dirPath, context.canonicalRootPath);
    directory = await fs.opendir(stableDirectory.opendirPath, { bufferSize: 1 });
  } catch (error) {
    await stableDirectory?.handle?.close().catch(() => undefined);
    context.discoveryErrors.push(`${relativeDirectory}: ${errorCode(error)}`);
    return;
  }
  if (!stableDirectory) return;

  try {
    for await (const entry of directory) {
      if (!stableDirectory.handle && !await directoryPathMatchesSnapshot(dirPath, stableDirectory.initialStat, context.canonicalRootPath)) {
        addDiscoveryLimitation(context, `${relativeDirectory}: directory changed during iteration`);
        context.truncated = true;
        return;
      }
      if (context.budget.entriesVisited >= context.budget.limits.maxEntries) {
        addCaptureLimitation(context.budget, "directory entry visit limit reached");
        addDiscoveryLimitation(context, `${relativeDirectory}: directory iteration stopped at the entry limit`);
        context.truncated = true;
        return;
      }
      context.budget.entriesVisited += 1;
      const absolutePath = path.join(dirPath, entry.name);
      const relative = relativePath(context.rootPath, absolutePath, "directory");
      if (context.budget.entriesVisited >= context.budget.limits.maxEntries) {
        addCaptureLimitation(context.budget, "directory entry visit limit reached");
        addDiscoveryLimitation(context, `${relative}: entry skipped at the entry visit limit`);
        context.truncated = true;
        return;
      }
      if (!hasTimeRemaining(context.budget, "document discovery deadline reached")) {
        addDiscoveryLimitation(context, `${relative}: entry skipped after capture deadline`);
        context.truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) {
        addDiscoveryLimitation(context, `${relative}: symbolic link skipped`);
        continue;
      }
      if (entry.isDirectory()) {
        if (setHasPathSegment(protectedDirs, entry.name)) {
          addDiscoveryLimitation(context, `${relative}: protected directory skipped`);
          continue;
        }

        let childPatterns = activePatterns?.filter((pattern) => patternCouldMatchDescendant(pattern, relative));
        if (!activePatterns && setHasPathSegment(generatedDirs, entry.name)) {
          childPatterns = context.explicitPatterns.filter((pattern) =>
            patternExplicitlyTargetsDirectory(pattern, relative, entry.name) ||
            patternHasLiteralBasename(pattern) && patternCouldMatchDescendant(pattern, relative)
          );
          addDiscoveryLimitation(context, childPatterns.length > 0
            ? `${relative}: generated directory limited to configured file patterns`
            : `${relative}: generated directory skipped`);
        }
        if (childPatterns && childPatterns.length === 0) continue;
        await walk(absolutePath, context, childPatterns, depth + 1);
        if (context.truncated) return;
      } else if (entry.isFile()) {
        if (activePatterns && !activePatterns.some((pattern) => matchesPathPattern(relative, pattern))) continue;
        context.files.push(absolutePath);
        if (context.files.length >= context.budget.limits.maxFiles) {
          addCaptureLimitation(context.budget, "file inventory limit reached");
          addDiscoveryLimitation(context, `${relative}: file inventory stopped at the configured limit`);
          context.truncated = true;
          return;
        }
      } else {
        addDiscoveryLimitation(context, `${relative}: non-regular filesystem entry skipped`);
      }
    }
  } catch (error) {
    context.discoveryErrors.push(`${relativeDirectory}: ${errorCode(error)}`);
  } finally {
    await directory.close().catch(() => undefined);
    if (!await stableDirectoryIsContained(stableDirectory, dirPath, context.canonicalRootPath)) {
      addDiscoveryLimitation(context, `${relativeDirectory}: stable directory containment changed during iteration`);
      context.truncated = true;
    }
    await stableDirectory.handle?.close().catch(() => undefined);
  }
}

function relativePath(rootPath: string, filePath: string, sourceType: "file" | "directory"): string {
  if (sourceType === "file") return path.basename(filePath);
  return path.relative(rootPath, filePath).split(path.sep).join("/");
}

function fileKind(extension: string): DocumentFileKind {
  if (extension === ".pdf") return "pdf";
  if (officeExtensions.has(extension)) return "office";
  if (archiveExtensions.has(extension)) return "archive";
  if (textExtensions.has(extension)) return "text";
  if (imageExtensions.has(extension)) return "image";
  return "unknown";
}

function isTextCapable(kind: DocumentFileKind): boolean {
  return kind === "text" || kind === "pdf" || kind === "office" || kind === "archive";
}

async function detectTools(budget: CaptureBudget): Promise<DocumentToolAvailability> {
  const pdfinfo = await toolAvailable("pdfinfo", budget);
  const pdftotext = await toolAvailable("pdftotext", budget);
  const pdftoppm = await toolAvailable("pdftoppm", budget);
  const unzip = await toolAvailable("unzip", budget);
  return { pdfinfo, pdftotext, pdftoppm, unzip };
}

async function toolAvailable(command: string, budget: CaptureBudget): Promise<boolean> {
  const result = await runTool(command, ["-v"], budget, 0, 5_000, 128 * 1024);
  return !result.launchFailed && !result.budgetExhausted && !result.outputTruncated &&
    (result.ok || Boolean(result.stdout || result.stderr));
}

async function runTool(
  command: string,
  args: string[],
  budget: CaptureBudget,
  inputBytes = 0,
  timeout = 10_000,
  maxBuffer = 8 * 1024 * 1024,
  stableInputFd?: number
): Promise<ToolResult> {
  const remainingWallMs = budget.deadlineAt - Date.now();
  const remainingToolMs = budget.limits.maxToolElapsedMs - budget.toolElapsedMs;
  if (remainingWallMs <= 0) {
    addCaptureLimitation(budget, "document capture deadline reached before tool execution");
    return { ok: false, stdout: "", stderr: "capture deadline reached", budgetExhausted: true };
  }
  if (budget.toolCalls >= budget.limits.maxToolCalls) {
    addCaptureLimitation(budget, "document tool call limit reached");
    return { ok: false, stdout: "", stderr: "tool call limit reached", budgetExhausted: true };
  }
  if (remainingToolMs <= 0) {
    addCaptureLimitation(budget, "aggregate document tool time limit reached");
    return { ok: false, stdout: "", stderr: "tool time limit reached", budgetExhausted: true };
  }
  if (inputBytes > 0 && budget.toolInputBytes + inputBytes > budget.limits.maxToolInputBytes) {
    addCaptureLimitation(budget, "aggregate document tool input limit reached");
    return { ok: false, stdout: "", stderr: "tool input limit reached", budgetExhausted: true };
  }

  budget.toolCalls += 1;
  budget.toolInputBytes += inputBytes;
  const effectiveTimeout = Math.max(1, Math.min(timeout, remainingWallMs, remainingToolMs));
  const started = Date.now();
  const result = await executeBoundedTool(command, args, effectiveTimeout, maxBuffer, stableInputFd);
  budget.toolElapsedMs += Date.now() - started;
  const budgetExhausted = result.timedOut || Date.now() >= budget.deadlineAt || budget.toolElapsedMs >= budget.limits.maxToolElapsedMs;
  if (budgetExhausted) addCaptureLimitation(budget, "document tool execution exhausted a runtime budget");
  if (result.outputTruncated) addCaptureLimitation(budget, `document tool output limit reached for ${command}`);
  return {
    ok: result.ok,
    stdout: result.stdout,
    stderr: result.stderr,
    budgetExhausted,
    outputTruncated: result.outputTruncated,
    launchFailed: result.launchFailed
  };
}

interface BoundedToolExecution {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated: boolean;
  launchFailed: boolean;
}

async function executeBoundedTool(
  command: string,
  args: string[],
  timeoutMs: number,
  maxBuffer: number,
  stableInputFd?: number
): Promise<BoundedToolExecution> {
  return await new Promise((resolve) => {
    if (!path.isAbsolute(command) && !command.includes("/") && !command.includes("\\") && process.env.PATH === "") {
      resolve({ ok: false, stdout: "", stderr: `${command} is unavailable`, timedOut: false, outputTruncated: false, launchFailed: true });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        detached: process.platform !== "win32",
        shell: false,
        stdio: stableInputFd === undefined
          ? ["ignore", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe", stableInputFd],
        windowsHide: true
      });
    } catch (error) {
      resolve({ ok: false, stdout: "", stderr: errorMessage(error), timedOut: false, outputTruncated: false, launchFailed: true });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputTruncated = false;
    let settled = false;

    const append = (chunks: Buffer[], chunk: Buffer, currentBytes: number): number => {
      const remaining = Math.max(0, maxBuffer - currentBytes);
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      if (chunk.length > remaining && !outputTruncated) {
        outputTruncated = true;
        forceKillProcessTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }
      return currentBytes + Math.min(chunk.length, remaining);
    };

    child.stdout?.on("data", (value: Buffer | string) => {
      stdoutBytes = append(stdoutChunks, Buffer.isBuffer(value) ? value : Buffer.from(value), stdoutBytes);
    });
    child.stderr?.on("data", (value: Buffer | string) => {
      stderrBytes = append(stderrChunks, Buffer.isBuffer(value) ? value : Buffer.from(value), stderrBytes);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      forceKillProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(null);
    }, timeoutMs);

    function finish(code: number | null, spawnError?: unknown): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderr = Buffer.concat(stderrChunks).toString("utf8") || (spawnError ? errorMessage(spawnError) : "");
      resolve({
        ok: code === 0 && !timedOut && !outputTruncated && !spawnError,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr,
        timedOut,
        outputTruncated,
        launchFailed: Boolean(spawnError)
      });
    }

    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));
  });
}

function forceKillProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const taskkill = path.join(systemRoot, "System32", "taskkill.exe");
    const killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    killer.unref();
    child.kill();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

async function sha256File(
  filePath: string,
  declaredSize: number,
  relative: string,
  budget: CaptureBudget,
  stableHandle?: FileHandle
): Promise<HashInspection> {
  if (declaredSize > budget.limits.maxHashBytesPerFile) {
    addCaptureLimitation(budget, `hash skipped for ${relative}: per-file hash byte limit exceeded`);
    return { sha256: "", status: "skipped-file-limit", bytesRead: 0 };
  }
  if (budget.hashBytesRead + declaredSize > budget.limits.maxHashBytesTotal) {
    addCaptureLimitation(budget, `hash skipped for ${relative}: aggregate hash byte limit exceeded`);
    return { sha256: "", status: "skipped-budget", bytesRead: 0 };
  }
  if (!hasTimeRemaining(budget, `hash skipped for ${relative}: capture deadline reached`)) {
    return { sha256: "", status: "skipped-budget", bytesRead: 0 };
  }

  let handle = stableHandle;
  const ownsHandle = !stableHandle;
  let bytesReadTotal = 0;
  try {
    handle ??= await openReadOnlyNoFollow(filePath);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Path is no longer a regular file.");
    if (stat.size > budget.limits.maxHashBytesPerFile) {
      addCaptureLimitation(budget, `hash skipped for ${relative}: per-file hash byte limit exceeded`);
      return { sha256: "", status: "skipped-file-limit", bytesRead: 0 };
    }
    if (budget.hashBytesRead + stat.size > budget.limits.maxHashBytesTotal) {
      addCaptureLimitation(budget, `hash skipped for ${relative}: aggregate hash byte limit exceeded`);
      return { sha256: "", status: "skipped-budget", bytesRead: 0 };
    }

    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    const expectedSize = stat.size;
    while (bytesReadTotal < expectedSize) {
      if (!hasTimeRemaining(budget, `hash incomplete for ${relative}: capture deadline reached`)) {
        return { sha256: "", status: "skipped-budget", bytesRead: bytesReadTotal };
      }
      const remainingAggregate = budget.limits.maxHashBytesTotal - budget.hashBytesRead;
      const remainingFile = budget.limits.maxHashBytesPerFile - bytesReadTotal;
      if (remainingAggregate <= 0 || remainingFile <= 0) {
        addCaptureLimitation(budget, `hash incomplete for ${relative}: hash byte limit reached`);
        return { sha256: "", status: "skipped-budget", bytesRead: bytesReadTotal };
      }
      const nextLength = Math.min(buffer.length, remainingAggregate, remainingFile);
      const read = await handle.read(buffer, 0, nextLength, bytesReadTotal);
      if (read.bytesRead === 0) break;
      hash.update(buffer.subarray(0, read.bytesRead));
      bytesReadTotal += read.bytesRead;
      budget.hashBytesRead += read.bytesRead;
    }
    const finalStat = await handle.stat();
    if (bytesReadTotal !== expectedSize || finalStat.size !== expectedSize) {
      addCaptureLimitation(budget, `hash incomplete for ${relative}: file changed while hashing`);
      return { sha256: "", status: "unavailable", bytesRead: bytesReadTotal, error: "File changed while hashing." };
    }
    return { sha256: hash.digest("hex"), status: "complete", bytesRead: bytesReadTotal };
  } catch (error) {
    return { sha256: "", status: "unavailable", bytesRead: bytesReadTotal, error: errorMessage(error) };
  } finally {
    if (ownsHandle) await handle?.close().catch(() => undefined);
  }
}

async function readTextPrefix(filePath: string, stableHandle?: FileHandle): Promise<string | undefined> {
  const ownsHandle = !stableHandle;
  try {
    const handle = stableHandle ?? await openReadOnlyNoFollow(filePath);
    try {
      const buffer = Buffer.alloc(maxTextBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxTextBytes, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      if (ownsHandle) await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function fileStartsWithPdfHeader(filePath: string, stableHandle?: FileHandle): Promise<boolean> {
  const ownsHandle = !stableHandle;
  try {
    const handle = stableHandle ?? await openReadOnlyNoFollow(filePath);
    try {
      const buffer = Buffer.alloc(1_024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).includes(Buffer.from("%PDF-"));
    } finally {
      if (ownsHandle) await handle.close();
    }
  } catch {
    return false;
  }
}

async function readPdfInfo(
  filePath: string,
  budget: CaptureBudget,
  sizeBytes: number,
  requireA4: boolean,
  relative: string,
  stableHandle?: FileHandle
): Promise<PdfInspection> {
  const toolInput = stableToolInput(filePath, stableHandle);
  const result = await runTool("pdfinfo", [toolInput.path], budget, sizeBytes, 10_000, 8 * 1024 * 1024, toolInput.fd);
  if (!result.ok || !result.stdout) return { ok: false };
  const pages = result.stdout.match(/^Pages:\s+(\d+)/m)?.[1];
  const pageCount = pages ? Number(pages) : undefined;
  if (!Number.isSafeInteger(pageCount) || pageCount! < 1) return { ok: false };
  const validPageCount = pageCount!;
  const pageSize = result.stdout.match(/^Page size:\s+(.+)$/m)?.[1]?.trim();
  let reportedPageSize = pageSize;
  let a4 = pageSize ? pageSizeIsA4(pageSize) : undefined;

  if (requireA4) {
    const inspectedPageCount = Math.min(validPageCount, budget.limits.maxPdfMetadataPages);
    let coverageComplete = inspectedPageCount === validPageCount;
    let foundNonA4 = false;
    const coveredPages = new Set<number>();
    if (inspectedPageCount < validPageCount) {
      addCaptureLimitation(
        budget,
        `PDF A4 metadata page limit reached for ${relative} (${inspectedPageCount} of ${validPageCount})`
      );
    }
    if (inspectedPageCount < 1) {
      coverageComplete = false;
    } else {
      const pageResult = await runTool(
        "pdfinfo",
        ["-f", "1", "-l", String(inspectedPageCount), toolInput.path],
        budget,
        sizeBytes,
        10_000,
        512 * 1024,
        toolInput.fd
      );
      coverageComplete &&= pageResult.ok && !pageResult.outputTruncated;
      forEachLine(pageResult.stdout, (line) => {
        const match = line.match(/^Page\s+(\d+)\s+size:\s+(.+)$/i);
        if (!match) return;
        const page = Number(match[1]);
        const size = match[2]!.trim();
        if (!Number.isSafeInteger(page) || page < 1 || page > inspectedPageCount || coveredPages.has(page)) return;
        const pageA4 = pageSizeIsA4(size);
        if (pageA4 === undefined) return;
        coveredPages.add(page);
        if (!pageA4) {
          foundNonA4 = true;
          reportedPageSize = size;
        }
      });
      coverageComplete &&= coveredPages.size === inspectedPageCount;
    }
    if (!coverageComplete && !foundNonA4) {
      addCaptureLimitation(budget, `PDF A4 metadata coverage incomplete for ${relative}`);
    }
    a4 = foundNonA4 ? false : coverageComplete ? true : undefined;
  }
  return {
    ok: true,
    info: {
      pageCount: validPageCount,
      pageSize: reportedPageSize,
      a4
    }
  };
}

function pageSizeIsA4(value: string): boolean | undefined {
  const dimensions = value.match(/(\d+(?:\.\d+)?)\s+x\s+(\d+(?:\.\d+)?)/i);
  if (!dimensions) return undefined;
  const width = Number(dimensions[1]);
  const height = Number(dimensions[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined;
  const matchesA4 = (left: number, right: number) => Math.abs(left - 595.28) <= 3 && Math.abs(right - 841.89) <= 3;
  return matchesA4(width, height) || matchesA4(height, width);
}

async function renderPdfEvidence(options: {
  filePath: string;
  relative: string;
  sizeBytes: number;
  pageCount?: number;
  evidenceDir?: string;
  mode: "samples" | "all";
  pdftoppmAvailable: boolean;
  budget: CaptureBudget;
  stableHandle?: FileHandle;
}): Promise<DocumentPdfRenderEvidence> {
  const { filePath, relative, sizeBytes, pageCount, evidenceDir, mode, pdftoppmAvailable, budget, stableHandle } = options;
  const toolInput = stableToolInput(filePath, stableHandle);
  const pageCap = budget.limits.maxRenderPages;
  const result: DocumentPdfRenderEvidence = {
    mode,
    pageCap,
    eligiblePageCount: 0,
    attemptedPages: [],
    artifacts: [],
    failures: [],
    truncated: false
  };

  if (!evidenceDir) {
    result.unavailableReason = "evidence output directory unavailable";
    return result;
  }
  if (!Number.isSafeInteger(pageCount) || pageCount! < 1) {
    result.unavailableReason = "PDF page count unavailable";
    return result;
  }

  let pages: number[];
  if (mode === "all") {
    result.eligiblePageCount = pageCount!;
    const renderCount = Math.min(pageCount!, pageCap);
    pages = Array.from({ length: renderCount }, (_, index) => index + 1);
  } else {
    const eligiblePages = [...new Set([1, Math.ceil(pageCount! / 2), pageCount!])];
    result.eligiblePageCount = eligiblePages.length;
    pages = eligiblePages.slice(0, pageCap);
  }
  if (pages.length < result.eligiblePageCount) {
    result.truncated = true;
    addCaptureLimitation(budget, `PDF render page limit reached for ${relative}`);
  }
  if (!pdftoppmAvailable) {
    result.unavailableReason = "pdftoppm unavailable";
    return result;
  }
  if (
    budget.limits.maxRenderDimension < 1 ||
    budget.limits.maxRenderArtifactBytes < 1 ||
    budget.limits.maxRenderBytesTotal < 1
  ) {
    result.unavailableReason = "PDF render output budget is zero";
    addCaptureLimitation(budget, `PDF rendering disabled by an output budget for ${relative}`);
    return result;
  }

  const outputDir = path.join(evidenceDir, "documents", renderDirectoryName(relative));
  try {
    await ensurePrivateDir(outputDir);
  } catch (error) {
    result.unavailableReason = `render output directory unavailable: ${errorCode(error)}`;
    return result;
  }

  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index]!;
    if (!hasTimeRemaining(budget, `PDF rendering deadline reached for ${relative}`)) {
      result.failures.push({ page, reason: "budget-exhausted" });
      result.truncated = true;
      break;
    }
    const outputPrefix = path.join(outputDir, `page-${page}`);
    const artifactPath = `${outputPrefix}.png`;
    await fs.rm(artifactPath, { force: true }).catch(() => undefined);
    if (budget.renderOutputBytes >= budget.limits.maxRenderBytesTotal) {
      result.attemptedPages.push(page);
      result.failures.push({ page, reason: "output-too-large" });
      result.truncated = true;
      addCaptureLimitation(budget, `aggregate PDF render output byte limit reached for ${relative}`);
      break;
    }
    const toolResult = await runTool(
      "pdftoppm",
      [
        "-f", String(page),
        "-l", String(page),
        "-singlefile",
        "-png",
        "-scale-to", String(budget.limits.maxRenderDimension),
        toolInput.path,
        outputPrefix
      ],
      budget,
      sizeBytes,
      10_000,
      8 * 1024 * 1024,
      toolInput.fd
    );
    result.attemptedPages.push(page);
    if (toolResult.budgetExhausted) {
      await removeRenderArtifact(artifactPath, relative, budget);
      result.failures.push({ page, reason: "budget-exhausted" });
      result.truncated = index < pages.length - 1 || result.truncated;
      break;
    }
    if (!toolResult.ok) {
      await removeRenderArtifact(artifactPath, relative, budget);
      result.failures.push({ page, reason: "tool-failed" });
      continue;
    }
    try {
      const stat = await fs.lstat(artifactPath);
      if (!stat.isFile() || stat.size < 8 || !await fileHasPngHeader(artifactPath)) {
        await removeRenderArtifact(artifactPath, relative, budget);
        result.failures.push({ page, reason: "invalid-output" });
      } else if (
        stat.size > budget.limits.maxRenderArtifactBytes ||
        budget.renderOutputBytes + stat.size > budget.limits.maxRenderBytesTotal
      ) {
        const aggregateExceeded = budget.renderOutputBytes + stat.size > budget.limits.maxRenderBytesTotal;
        await removeRenderArtifact(artifactPath, relative, budget);
        result.failures.push({ page, reason: "output-too-large" });
        result.truncated = true;
        addCaptureLimitation(
          budget,
          aggregateExceeded
            ? `aggregate PDF render output byte limit reached for ${relative}`
            : `PDF render artifact byte limit reached for ${relative} page ${page}`
        );
        break;
      } else {
        try {
          if (process.platform !== "win32") await fs.chmod(artifactPath, 0o600);
          budget.renderOutputBytes += stat.size;
          result.artifacts.push({ page, artifactPath });
        } catch {
          await removeRenderArtifact(artifactPath, relative, budget);
          result.failures.push({ page, reason: "invalid-output" });
        }
      }
    } catch {
      await removeRenderArtifact(artifactPath, relative, budget);
      result.failures.push({ page, reason: "missing-output" });
    }
  }
  return result;
}

async function fileHasPngHeader(filePath: string): Promise<boolean> {
  try {
    const handle = await openReadOnlyNoFollow(filePath);
    try {
      const signature = Buffer.alloc(8);
      const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
      return bytesRead === signature.length && signature.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

function renderDirectoryName(relative: string): string {
  const normalized = relative.split(path.sep).join("/");
  let basename = sanitizeFilePart(path.posix.basename(normalized)).slice(0, 48).replace(/[. ]+$/g, "") || "document";
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(basename)) basename = `document-${basename}`;
  const suffix = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
  return `${basename}-${suffix}`;
}

async function testArchive(
  filePath: string,
  budget: CaptureBudget,
  sizeBytes: number,
  stableHandle?: FileHandle
): Promise<DocumentArchiveIntegrity> {
  const toolInput = stableToolInput(filePath, stableHandle);
  const result = await runTool("unzip", ["-t", toolInput.path], budget, sizeBytes, 10_000, 8 * 1024 * 1024, toolInput.fd);
  if (result.budgetExhausted || result.outputTruncated) return "unavailable";
  return result.ok ? "pass" : "fail";
}

async function extractArchiveText(
  filePath: string,
  extension: string,
  budget: CaptureBudget,
  sizeBytes: number,
  stableHandle?: FileHandle
): Promise<TextExtraction> {
  const toolInput = stableToolInput(filePath, stableHandle);
  const listing = await runTool("unzip", ["-Z1", toolInput.path], budget, sizeBytes, 10_000, maxArchiveListingBytes, toolInput.fd);
  if (!listing.ok && !listing.stdout) {
    return { text: "", status: "unavailable", limitations: ["archive entry listing failed"] };
  }
  const selection = selectArchiveEntries(listing.stdout, extension, !listing.outputTruncated);
  const entries = selection.entries;
  const genericZip = extension === ".zip";
  if (entries.length === 0) {
    const limitations = [genericZip
      ? "generic ZIP contains no supported bounded text entries"
      : "expected Office/ODF text entries were not found"];
    if (!listing.ok || listing.outputTruncated) limitations.push("archive entry listing was incomplete");
    return { text: "", status: "unavailable", limitations };
  }

  const chunks: string[] = [];
  const limitations: string[] = [];
  if (!listing.ok || listing.outputTruncated) limitations.push("archive entry listing was incomplete");
  if (selection.matchingEntryCount > entries.length) {
    limitations.push(`archive text entry limit reached (${entries.length} of ${selection.matchingEntryCount})`);
  }
  if (genericZip) limitations.push("generic ZIP text inspection is limited to supported bounded text entries");
  let total = 0;
  let successfulEntries = 0;
  let failedEntries = 0;
  for (const entry of entries) {
    const extracted = await runTool(
      "unzip",
      ["-p", toolInput.path, entry],
      budget,
      sizeBytes,
      10_000,
      Math.min(4 * budget.limits.maxExtractedTextCharsPerFile + 1, 4 * 1024 * 1024),
      toolInput.fd
    );
    if (!extracted.ok) failedEntries += 1;
    else successfulEntries += 1;
    if (extracted.outputTruncated) limitations.push(`archive text output limit reached for ${entry}`);
    if (!extracted.stdout) continue;
    const cleaned = cleanArchiveEntryText(extracted.stdout, entry, extension, budget);
    limitations.push(...cleaned.limitations.map((limitation) => `${entry}: ${limitation}`));
    const clean = cleaned.text;
    const remaining = budget.limits.maxExtractedTextCharsPerFile - total;
    if (remaining <= 0) {
      limitations.push(`archive text character limit reached (${budget.limits.maxExtractedTextCharsPerFile})`);
      break;
    }
    chunks.push(clean.slice(0, remaining));
    total += Math.min(clean.length, remaining);
    if (clean.length > remaining) {
      limitations.push(`archive text character limit reached (${budget.limits.maxExtractedTextCharsPerFile})`);
      break;
    }
  }
  if (failedEntries > 0) limitations.push(`${failedEntries} archive text entr${failedEntries === 1 ? "y" : "ies"} could not be fully extracted`);
  const text = chunks.join("\n");
  if (successfulEntries === 0 && failedEntries > 0) {
    return { text, status: "unavailable", limitations };
  }
  return { text, status: genericZip || limitations.length > 0 ? "partial" : "complete", limitations };
}

interface ArchiveEntrySelection {
  entries: string[];
  matchingEntryCount: number;
}

function selectArchiveEntries(value: string, extension: string, includeFinalLine: boolean): ArchiveEntrySelection {
  const entries: string[] = [];
  let matchingEntryCount = 0;
  forEachLine(value, (rawLine) => {
    const entry = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!entry || !isExtractableArchiveEntry(entry, extension)) return;
    matchingEntryCount += 1;
    if (entries.length < maxArchiveEntries) entries.push(entry);
  }, includeFinalLine);
  return { entries, matchingEntryCount };
}

type ArchiveMarkupProfile = "docx" | "pptx" | "xlsx" | "odf" | "generic";

const maxMarkupTagChars = 4_096;
const maxMarkupDepth = 256;
const markupDeadlineCheckInterval = 2_048;

function cleanArchiveEntryText(
  value: string,
  entry: string,
  extension: string,
  budget: CaptureBudget
): TextExtraction {
  const entryExtension = path.posix.extname(entry.replace(/\\/g, "/")).toLocaleLowerCase();
  const xmlLike = officeExtensions.has(extension) || entryExtension === ".xml" || entryExtension === ".html" || entryExtension === ".htm";
  if (!xmlLike) return normalizePlainArchiveText(value, budget);
  return scanArchiveMarkup(value, archiveMarkupProfile(extension), budget);
}

function archiveMarkupProfile(extension: string): ArchiveMarkupProfile {
  if (extension === ".docx" || extension === ".docm") return "docx";
  if (extension === ".pptx" || extension === ".pptm") return "pptx";
  if (extension === ".xlsx" || extension === ".xlsm") return "xlsx";
  if (extension === ".odt" || extension === ".ods" || extension === ".odp") return "odf";
  return "generic";
}

class NormalizedArchiveText {
  private readonly chunks: string[] = [];
  private buffer = "";
  private pendingSpace = false;
  private pendingBlock = false;
  private contentLength = 0;

  get hasContent(): boolean {
    return this.contentLength > 0;
  }

  append(value: string): void {
    for (const character of value) {
      if (isXmlWhitespace(character)) {
        if (this.hasContent) this.pendingSpace = true;
        continue;
      }
      this.flushPending();
      this.buffer += character;
      this.contentLength += character.length;
      if (this.buffer.length >= 8_192) this.flushBuffer();
    }
  }

  space(): void {
    if (this.hasContent && !this.pendingBlock) this.pendingSpace = true;
  }

  block(): void {
    if (!this.hasContent) return;
    this.pendingBlock = true;
    this.pendingSpace = false;
  }

  finish(): string {
    this.flushBuffer();
    return this.chunks.join("");
  }

  private flushPending(): void {
    if (this.pendingBlock) {
      this.buffer += "\n";
      this.contentLength += 1;
    } else if (this.pendingSpace) {
      this.buffer += " ";
      this.contentLength += 1;
    }
    this.pendingBlock = false;
    this.pendingSpace = false;
  }

  private flushBuffer(): void {
    if (!this.buffer) return;
    this.chunks.push(this.buffer);
    this.buffer = "";
  }
}

function normalizePlainArchiveText(value: string, budget: CaptureBudget): TextExtraction {
  const output = new NormalizedArchiveText();
  const limitations: string[] = [];
  for (let index = 0; index < value.length;) {
    if (shouldCheckMarkupDeadline(index) && markupDeadlineReached(budget, limitations)) break;
    const character = value[index] ?? "";
    if (character === "\r" || character === "\n") {
      output.block();
      index += character === "\r" && value[index + 1] === "\n" ? 2 : 1;
      continue;
    }
    output.append(character);
    index += 1;
  }
  return textExtractionFromScan(output.finish(), limitations);
}

function scanArchiveMarkup(value: string, profile: ArchiveMarkupProfile, budget: CaptureBudget): TextExtraction {
  const output = new NormalizedArchiveText();
  const limitations: string[] = [];
  const stack: string[] = [];
  let malformed = false;
  let index = 0;

  while (index < value.length) {
    if (shouldCheckMarkupDeadline(index) && markupDeadlineReached(budget, limitations)) break;
    if (value[index] !== "<") {
      const textEnd = value.indexOf("<", index);
      const end = textEnd === -1 ? value.length : textEnd;
      if (shouldCaptureMarkupText(profile, stack)) {
        const result = appendDecodedMarkupText(value, index, end, output, budget, limitations);
        index = result.index;
        if (!result.complete) break;
      } else {
        index = end;
      }
      continue;
    }

    if (value.startsWith("<!--", index)) {
      const result = skipMarkupSection(value, index + 4, "-->", budget, limitations);
      index = result.index;
      if (!result.complete) {
        malformed = !result.deadline;
        break;
      }
      continue;
    }
    if (value.startsWith("<![CDATA[", index)) {
      const contentStart = index + 9;
      const result = findMarkupTerminator(value, contentStart, "]]>", budget, limitations);
      if (shouldCaptureMarkupText(profile, stack)) {
        const appended = appendDecodedMarkupText(value, contentStart, result.contentEnd, output, budget, limitations, false);
        if (!appended.complete) {
          index = appended.index;
          break;
        }
      }
      index = result.index;
      if (!result.complete) {
        malformed = !result.deadline;
        break;
      }
      continue;
    }
    if (value.startsWith("<?", index)) {
      const result = skipMarkupSection(value, index + 2, "?>", budget, limitations);
      index = result.index;
      if (!result.complete) {
        malformed = !result.deadline;
        break;
      }
      continue;
    }
    if (value.startsWith("<!", index)) {
      const result = skipMarkupDeclaration(value, index + 2, budget, limitations);
      index = result.index;
      if (!result.complete) {
        malformed = !result.deadline;
        break;
      }
      continue;
    }

    const tag = readMarkupTag(value, index, budget, limitations);
    index = tag.index;
    if (!tag.complete) {
      malformed = !tag.deadline;
      break;
    }
    if (tag.sawNestedOpening || !applyMarkupTag(tag.raw, profile, stack, output)) malformed = true;
  }

  if (stack.length > 0 && !limitations.some((item) => item.includes("deadline"))) malformed = true;
  if (malformed) limitations.push("XML markup was malformed or incomplete");
  return textExtractionFromScan(output.finish(), [...new Set(limitations)]);
}

interface MarkupScanResult {
  index: number;
  contentEnd: number;
  complete: boolean;
  deadline: boolean;
}

function skipMarkupSection(
  value: string,
  start: number,
  terminator: string,
  budget: CaptureBudget,
  limitations: string[]
): MarkupScanResult {
  return findMarkupTerminator(value, start, terminator, budget, limitations);
}

function findMarkupTerminator(
  value: string,
  start: number,
  terminator: string,
  budget: CaptureBudget,
  limitations: string[]
): MarkupScanResult {
  for (let index = start; index < value.length; index += 1) {
    if (shouldCheckMarkupDeadline(index) && markupDeadlineReached(budget, limitations)) {
      return { index, contentEnd: index, complete: false, deadline: true };
    }
    if (value.startsWith(terminator, index)) {
      return { index: index + terminator.length, contentEnd: index, complete: true, deadline: false };
    }
  }
  return { index: value.length, contentEnd: value.length, complete: false, deadline: false };
}

function skipMarkupDeclaration(
  value: string,
  start: number,
  budget: CaptureBudget,
  limitations: string[]
): MarkupScanResult {
  let quote = "";
  let subsetDepth = 0;
  for (let index = start; index < value.length; index += 1) {
    if (index - start > maxMarkupTagChars) {
      limitations.push(`XML declaration exceeded the ${maxMarkupTagChars}-character scan limit`);
      return { index, contentEnd: index, complete: false, deadline: false };
    }
    if (shouldCheckMarkupDeadline(index) && markupDeadlineReached(budget, limitations)) {
      return { index, contentEnd: index, complete: false, deadline: true };
    }
    const character = value[index] ?? "";
    if (quote) {
      if (character === quote) quote = "";
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }
    if (character === "[") subsetDepth += 1;
    else if (character === "]" && subsetDepth > 0) subsetDepth -= 1;
    else if (character === ">" && subsetDepth === 0) {
      return { index: index + 1, contentEnd: index, complete: true, deadline: false };
    }
  }
  return { index: value.length, contentEnd: value.length, complete: false, deadline: false };
}

interface MarkupTagResult {
  index: number;
  raw: string;
  complete: boolean;
  deadline: boolean;
  sawNestedOpening: boolean;
}

function readMarkupTag(
  value: string,
  start: number,
  budget: CaptureBudget,
  limitations: string[]
): MarkupTagResult {
  let quote = "";
  let sawNestedOpening = false;
  for (let index = start + 1; index < value.length; index += 1) {
    if (index - start > maxMarkupTagChars) {
      limitations.push(`XML tag exceeded the ${maxMarkupTagChars}-character scan limit`);
      return { index, raw: "", complete: false, deadline: false, sawNestedOpening };
    }
    if (shouldCheckMarkupDeadline(index) && markupDeadlineReached(budget, limitations)) {
      return { index, raw: "", complete: false, deadline: true, sawNestedOpening };
    }
    const character = value[index] ?? "";
    if (quote) {
      if (character === quote) quote = "";
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }
    if (character === "<") sawNestedOpening = true;
    if (character === ">") {
      return {
        index: index + 1,
        raw: value.slice(start + 1, index),
        complete: true,
        deadline: false,
        sawNestedOpening
      };
    }
  }
  return { index: value.length, raw: "", complete: false, deadline: false, sawNestedOpening };
}

function applyMarkupTag(
  rawValue: string,
  profile: ArchiveMarkupProfile,
  stack: string[],
  output: NormalizedArchiveText
): boolean {
  let start = 0;
  let end = rawValue.length;
  while (start < end && isXmlWhitespace(rawValue[start] ?? "")) start += 1;
  while (end > start && isXmlWhitespace(rawValue[end - 1] ?? "")) end -= 1;
  const closing = rawValue[start] === "/";
  if (closing) {
    start += 1;
    while (start < end && isXmlWhitespace(rawValue[start] ?? "")) start += 1;
  }
  let selfClosing = false;
  if (!closing && rawValue[end - 1] === "/") {
    selfClosing = true;
    end -= 1;
    while (end > start && isXmlWhitespace(rawValue[end - 1] ?? "")) end -= 1;
  }
  let nameEnd = start;
  while (nameEnd < end && !isXmlWhitespace(rawValue[nameEnd] ?? "") && rawValue[nameEnd] !== "/") nameEnd += 1;
  if (nameEnd === start) return false;
  const qualifiedName = rawValue.slice(start, nameEnd).toLocaleLowerCase();
  const colon = qualifiedName.lastIndexOf(":");
  const name = qualifiedName.slice(colon + 1);
  if (!name || name.includes("<") || name.includes(">")) return false;

  if (closing) {
    if (markupBlockTag(profile, name)) output.block();
    const top = stack[stack.length - 1];
    if (top === name) {
      stack.pop();
      return true;
    }
    const match = stack.lastIndexOf(name);
    if (match >= 0) stack.length = match;
    return false;
  }

  if (markupBlockTag(profile, name)) output.block();
  if (markupSpaceTag(profile, name)) output.space();
  if (selfClosing || markupVoidTag(profile, name)) return true;
  if (stack.length >= maxMarkupDepth) return false;
  stack.push(name);
  return true;
}

function shouldCaptureMarkupText(profile: ArchiveMarkupProfile, stack: string[]): boolean {
  if (profile === "generic") return true;
  if (profile === "docx") return stack.some((name) => name === "t" || name === "deltext" || name === "instrtext");
  if (profile === "pptx") return stack.includes("t");
  if (profile === "xlsx") return stack.some((name) => name === "t" || name === "v");
  return stack.some((name) => name === "p" || name === "h");
}

function markupBlockTag(profile: ArchiveMarkupProfile, name: string): boolean {
  if (profile === "docx") return ["p", "tc", "tr", "tbl", "footnote", "endnote", "comment", "br", "cr"].includes(name);
  if (profile === "pptx") return ["p", "tc", "br"].includes(name);
  if (profile === "xlsx") return ["si", "c", "row"].includes(name);
  if (profile === "odf") return ["p", "h", "table-cell", "table-row", "list-item", "line-break"].includes(name);
  return ["p", "div", "li", "br", "hr", "td", "th", "tr", "table", "section", "article", "header", "footer", "h1", "h2", "h3", "h4", "h5", "h6"].includes(name);
}

function markupSpaceTag(profile: ArchiveMarkupProfile, name: string): boolean {
  if (profile === "docx" || profile === "pptx") return name === "tab";
  if (profile === "odf") return name === "s" || name === "tab";
  return false;
}

function markupVoidTag(profile: ArchiveMarkupProfile, name: string): boolean {
  if (markupBlockTag(profile, name) && ["br", "cr", "hr", "line-break"].includes(name)) return true;
  if (markupSpaceTag(profile, name)) return true;
  return profile === "generic" && ["area", "base", "embed", "img", "input", "link", "meta", "source", "track", "wbr"].includes(name);
}

interface DecodedTextResult {
  index: number;
  complete: boolean;
}

function appendDecodedMarkupText(
  value: string,
  start: number,
  end: number,
  output: NormalizedArchiveText,
  budget: CaptureBudget,
  limitations: string[],
  decodeEntities = true
): DecodedTextResult {
  let index = start;
  while (index < end) {
    if (shouldCheckMarkupDeadline(index) && markupDeadlineReached(budget, limitations)) return { index, complete: false };
    if (decodeEntities && value[index] === "&") {
      const entity = decodeXmlEntity(value, index, end);
      if (entity) {
        output.append(entity.value);
        index = entity.nextIndex;
        continue;
      }
    }
    output.append(value[index] ?? "");
    index += 1;
  }
  return { index, complete: true };
}

interface DecodedXmlEntity {
  value: string;
  nextIndex: number;
}

function decodeXmlEntity(value: string, start: number, end: number): DecodedXmlEntity | undefined {
  const maxEnd = Math.min(end, start + 12);
  let semicolon = -1;
  for (let index = start + 1; index < maxEnd; index += 1) {
    const character = value[index];
    if (character === ";") {
      semicolon = index;
      break;
    }
    if (character === "&" || character === "<" || isXmlWhitespace(character ?? "")) break;
  }
  if (semicolon < 0) return undefined;
  const body = value.slice(start + 1, semicolon);
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
  if (named[body] !== undefined) return { value: named[body], nextIndex: semicolon + 1 };
  if (!body.startsWith("#")) return undefined;
  const hexadecimal = body[1] === "x" || body[1] === "X";
  const digits = body.slice(hexadecimal ? 2 : 1);
  const maxDigits = hexadecimal ? 6 : 7;
  if (!digits || digits.length > maxDigits || !digitsAreValid(digits, hexadecimal)) return undefined;
  const codePoint = Number.parseInt(digits, hexadecimal ? 16 : 10);
  if (codePoint < 1 || codePoint > 0x10ffff || codePoint >= 0xd800 && codePoint <= 0xdfff) return undefined;
  return { value: String.fromCodePoint(codePoint), nextIndex: semicolon + 1 };
}

function digitsAreValid(value: string, hexadecimal: boolean): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    const decimal = code >= 48 && code <= 57;
    const hexAlpha = hexadecimal && (code >= 65 && code <= 70 || code >= 97 && code <= 102);
    if (!decimal && !hexAlpha) return false;
  }
  return true;
}

function isXmlWhitespace(value: string): boolean {
  return value === " " || value === "\t" || value === "\r" || value === "\n";
}

function shouldCheckMarkupDeadline(index: number): boolean {
  return index % markupDeadlineCheckInterval === 0;
}

function markupDeadlineReached(budget: CaptureBudget, limitations: string[]): boolean {
  if (Date.now() < budget.deadlineAt) return false;
  const limitation = "XML/text markup scanning deadline reached";
  if (!limitations.includes(limitation)) limitations.push(limitation);
  hasTimeRemaining(budget, limitation);
  return true;
}

function textExtractionFromScan(text: string, limitations: string[]): TextExtraction {
  if (limitations.length === 0) return { text, status: "complete", limitations };
  return { text, status: text ? "partial" : "unavailable", limitations };
}

function boundToolText(result: ToolResult, tool: string, maxChars: number): TextExtraction {
  if (!result.ok && !result.stdout) {
    return {
      text: "",
      status: "unavailable",
      limitations: [result.budgetExhausted ? `${tool} skipped after runtime budget exhaustion` : `${tool} failed`]
    };
  }
  const text = result.stdout.slice(0, maxChars);
  const limitations: string[] = [];
  if (!result.ok) limitations.push(`${tool} returned incomplete output`);
  if (result.stdout.length > maxChars) {
    limitations.push(`PDF text character limit reached (${maxChars})`);
  }
  return { text, status: limitations.length > 0 ? "partial" : "complete", limitations };
}

function isExtractableArchiveEntry(entry: string, extension: string): boolean {
  if (entry.length > 1_024 || entry.includes("\0") || entry.startsWith("/") || entry.startsWith("\\")) return false;
  const normalized = entry.replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === "..")) return false;
  const lower = normalized.toLocaleLowerCase();
  const basename = lower.split("/").at(-1) ?? "";

  if (extension === ".docx" || extension === ".docm") {
    return lower.startsWith("word/") && /^(?:document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/.test(basename);
  }
  if (extension === ".pptx" || extension === ".pptm") {
    return /^ppt\/slides\/slide\d+\.xml$/.test(lower) ||
      /^ppt\/notesslides\/notesslide\d+\.xml$/.test(lower) ||
      /^ppt\/comments\/comment\d+\.xml$/.test(lower);
  }
  if (extension === ".xlsx" || extension === ".xlsm") {
    return lower === "xl/sharedstrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(lower);
  }
  if (extension === ".odt" || extension === ".ods" || extension === ".odp") {
    return lower === "content.xml";
  }
  if (extension === ".zip") {
    return !lower.endsWith("/") && textExtensions.has(path.posix.extname(lower));
  }
  return false;
}

function includesTerm(text: string, term: string): boolean {
  return text.toLocaleLowerCase().includes(term.toLocaleLowerCase());
}

function matchesPathPattern(filePath: string, pattern: string): boolean {
  const patternSegments = normalizePathPattern(pattern).split("/").filter(Boolean);
  const pathSegments = filePath.split("/").filter(Boolean);
  let states = epsilonCloseGlobstars([true, ...Array<boolean>(patternSegments.length).fill(false)], patternSegments);
  for (const pathSegment of pathSegments) {
    const next = Array<boolean>(patternSegments.length + 1).fill(false);
    for (let index = 0; index < patternSegments.length; index += 1) {
      if (!states[index]) continue;
      const patternSegment = patternSegments[index]!;
      if (patternSegment === "**") next[index] = true;
      else if (matchesSegmentPattern(pathSegment, patternSegment)) next[index + 1] = true;
    }
    states = epsilonCloseGlobstars(next, patternSegments);
  }
  return states[patternSegments.length] ?? false;
}

function normalizePathPattern(pattern: string): string {
  return pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

function matchesSegmentPattern(value: string, pattern: string): boolean {
  const candidate = process.platform === "win32" ? value.toLocaleLowerCase() : value;
  const expected = process.platform === "win32" ? pattern.toLocaleLowerCase() : pattern;
  let valueIndex = 0;
  let patternIndex = 0;
  let starIndex = -1;
  let retryValueIndex = 0;
  while (valueIndex < candidate.length) {
    if (patternIndex < expected.length && expected[patternIndex] !== "*" && expected[patternIndex] === candidate[valueIndex]) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (patternIndex < expected.length && expected[patternIndex] === "*") {
      while (expected[patternIndex] === "*") patternIndex += 1;
      starIndex = patternIndex - 1;
      retryValueIndex = valueIndex;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      retryValueIndex += 1;
      valueIndex = retryValueIndex;
    } else {
      return false;
    }
  }
  while (expected[patternIndex] === "*") patternIndex += 1;
  return patternIndex === expected.length;
}

function epsilonCloseGlobstars(states: boolean[], patternSegments: string[]): boolean[] {
  for (let index = 0; index < patternSegments.length; index += 1) {
    if (states[index] && patternSegments[index] === "**") states[index + 1] = true;
  }
  return states;
}

function patternExplicitlyTargetsDirectory(pattern: string, relativeDir: string, directoryName: string): boolean {
  const namesDirectory = normalizePathPattern(pattern)
    .split("/")
    .some((segment) => !segment.includes("*") && pathSegmentEquals(segment, directoryName));
  return namesDirectory && patternCouldMatchDescendant(pattern, relativeDir);
}

function patternHasLiteralBasename(pattern: string): boolean {
  const basename = normalizePathPattern(pattern).split("/").filter(Boolean).at(-1);
  return Boolean(basename && !basename.includes("*"));
}

function patternCouldMatchDescendant(pattern: string, relativeDir: string): boolean {
  const patternSegments = normalizePathPattern(pattern).split("/").filter(Boolean);
  const directorySegments = relativeDir.split("/").filter(Boolean);
  let states = epsilonCloseGlobstars([true, ...Array<boolean>(patternSegments.length).fill(false)], patternSegments);
  for (const directorySegment of directorySegments) {
    const next = Array<boolean>(patternSegments.length + 1).fill(false);
    for (let index = 0; index < patternSegments.length; index += 1) {
      if (!states[index]) continue;
      const patternSegment = patternSegments[index]!;
      if (patternSegment === "**") next[index] = true;
      else if (matchesSegmentPattern(directorySegment, patternSegment)) next[index + 1] = true;
    }
    states = epsilonCloseGlobstars(next, patternSegments);
  }
  return states.some((reachable, index) => reachable && index < patternSegments.length);
}

function failedDocumentEvidence(
  target: DocumentTargetConfig,
  boundedTarget: DocumentTargetConfig,
  rootPath: string,
  sourceType: DocumentEvidence["sourceType"],
  budget: CaptureBudget,
  tools: DocumentToolAvailability,
  started: number,
  error: string
): DocumentEvidence {
  return {
    targetId: target.id,
    rootPath,
    sourceType,
    files: [],
    totalBytes: 0,
    requiredFilesMissing: [],
    requiredFilesUnverified: boundedTarget.requiredFiles ?? [],
    forbiddenFilesPresent: [],
    forbiddenFilesPresentCount: 0,
    forbiddenFilesPresentSamplesTruncated: false,
    forbiddenFileMatchingComplete: false,
    forbiddenFilesUnverified: boundedTarget.forbiddenFiles ?? [],
    requiredTextMissing: [],
    requiredTextUnverified: boundedTarget.requiredText ?? [],
    forbiddenTextHits: [],
    forbiddenTextUnverified: boundedTarget.forbiddenText ?? [],
    placeholderHits: [],
    discoveryErrors: [],
    discoveryLimitations: [],
    discoveryLimitationCount: 0,
    captureLimitations: budget.limitations,
    captureLimitationCount: budget.limitationCount,
    incomplete: true,
    budgetUsage: budgetUsage(budget),
    tools,
    durationMs: Date.now() - started,
    truncated: budget.limitationCount > 0,
    error
  };
}

function hasProtectedPathSegment(filePath: string): boolean {
  const parsed = path.parse(filePath);
  const relative = path.relative(parsed.root, filePath);
  return relative.split(path.sep).filter(Boolean).some((segment) => setHasPathSegment(protectedDirs, segment));
}

async function openStableDirectory(dirPath: string, canonicalRootPath: string): Promise<StableDirectory> {
  const lexicalStat = await fs.lstat(dirPath);
  if (!lexicalStat.isDirectory()) throw new Error("Path is no longer a directory.");
  const canonicalPath = await fs.realpath(dirPath);
  if (!pathIsContained(canonicalPath, canonicalRootPath) || hasProtectedPathSegment(canonicalPath)) {
    throw new Error("Directory escaped the document root.");
  }
  if (process.platform === "win32") {
    return { initialStat: lexicalStat, opendirPath: dirPath };
  }

  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(
      dirPath,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    );
    const stableStat = await handle.stat();
    if (!stableStat.isDirectory() || stableStat.dev !== lexicalStat.dev || stableStat.ino !== lexicalStat.ino) {
      throw new Error("Directory changed before a stable handle could be opened.");
    }
    const opendirPath = localDescriptorPath(handle, dirPath);
    const anchoredCanonicalPath = await fs.realpath(opendirPath);
    if (!pathIsContained(anchoredCanonicalPath, canonicalRootPath) || hasProtectedPathSegment(anchoredCanonicalPath)) {
      throw new Error("Stable directory handle escaped the document root.");
    }
    return { handle, initialStat: stableStat, opendirPath };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    throw error;
  }
}

async function stableDirectoryIsContained(
  stableDirectory: StableDirectory,
  dirPath: string,
  canonicalRootPath: string
): Promise<boolean> {
  if (!stableDirectory.handle) {
    return await directoryPathMatchesSnapshot(dirPath, stableDirectory.initialStat, canonicalRootPath);
  }
  try {
    const stat = await stableDirectory.handle.stat();
    if (!stat.isDirectory() || stat.dev !== stableDirectory.initialStat.dev || stat.ino !== stableDirectory.initialStat.ino) return false;
    if (!await directoryPathMatchesSnapshot(dirPath, stableDirectory.initialStat, canonicalRootPath)) return false;
    const canonicalPath = await fs.realpath(localDescriptorPath(stableDirectory.handle, dirPath));
    return pathIsContained(canonicalPath, canonicalRootPath) && !hasProtectedPathSegment(canonicalPath);
  } catch {
    return false;
  }
}

async function directoryPathMatchesSnapshot(dirPath: string, initial: Stats, canonicalRootPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(dirPath);
    if (!stat.isDirectory() || stat.dev !== initial.dev || stat.ino !== initial.ino) return false;
    const canonicalPath = await fs.realpath(dirPath);
    return pathIsContained(canonicalPath, canonicalRootPath) && !hasProtectedPathSegment(canonicalPath);
  } catch {
    return false;
  }
}

async function regularFilePathIsContained(filePath: string, canonicalRootPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) return false;
    const canonicalPath = await fs.realpath(filePath);
    return pathIsContained(canonicalPath, canonicalRootPath) && !hasProtectedPathSegment(canonicalPath);
  } catch {
    return false;
  }
}

async function stableHandleIsContained(handle: FileHandle, filePath: string, canonicalRootPath: string): Promise<boolean> {
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return false;
    const canonicalPath = await fs.realpath(localDescriptorPath(handle, filePath));
    return pathIsContained(canonicalPath, canonicalRootPath) && !hasProtectedPathSegment(canonicalPath);
  } catch {
    return false;
  }
}

function localDescriptorPath(handle: FileHandle, fallbackPath: string): string {
  if (process.platform === "win32") return fallbackPath;
  if (process.platform === "linux") return `/proc/self/fd/${handle.fd}`;
  return `/dev/fd/${handle.fd}`;
}

function pathIsContained(candidatePath: string, canonicalRootPath: string): boolean {
  const relative = path.relative(canonicalRootPath, candidatePath);
  return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function openReadOnlyNoFollow(filePath: string): Promise<FileHandle> {
  const flags = process.platform === "win32"
    ? fsConstants.O_RDONLY
    : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  return await fs.open(filePath, flags);
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function stableToolInput(filePath: string, handle: FileHandle | undefined): { path: string; fd?: number } {
  if (!handle || process.platform === "win32") return { path: filePath };
  if (process.platform === "linux") return { path: "/proc/self/fd/3", fd: handle.fd };
  return { path: "/dev/fd/3", fd: handle.fd };
}

async function pathMatchesSnapshot(filePath: string, initial: Stats): Promise<boolean> {
  try {
    const current = await fs.lstat(filePath);
    return current.isFile() &&
      current.dev === initial.dev &&
      current.ino === initial.ino &&
      current.size === initial.size &&
      current.mtimeMs === initial.mtimeMs &&
      current.ctimeMs === initial.ctimeMs;
  } catch {
    return false;
  }
}

function sampleFirstTextMatches(text: string, terms: string[], sampled: Set<string>, budget: CaptureBudget): string[] {
  const hits: string[] = [];
  for (const term of terms) {
    if (!hasTimeRemaining(budget, "document text-rule matching deadline reached")) break;
    const key = term.toLocaleLowerCase();
    if (!sampled.has(key) && includesTerm(text, term)) {
      sampled.add(key);
      hits.push(term);
    }
  }
  return hits;
}

function forEachLine(value: string, visit: (line: string) => void, includeFinalLine = true): void {
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 10) continue;
    visit(value.slice(start, index));
    start = index + 1;
  }
  if (includeFinalLine && start < value.length) visit(value.slice(start));
}

async function cleanupRenderArtifacts(
  render: DocumentPdfRenderEvidence | undefined,
  relative: string,
  budget: CaptureBudget
): Promise<void> {
  for (const artifact of render?.artifacts ?? []) {
    await removeRenderArtifact(artifact.artifactPath, relative, budget);
  }
}

async function removeRenderArtifact(artifactPath: string, relative: string, budget: CaptureBudget): Promise<void> {
  try {
    await fs.rm(artifactPath, { force: true });
  } catch (error) {
    addCaptureLimitation(budget, `failed to remove rejected PDF render artifact for ${relative}: ${errorCode(error)}`);
  }
}

function createCaptureBudget(started: number, overrides: Partial<DocumentCaptureLimits>): CaptureBudget {
  const limits: DocumentCaptureLimits = {
    maxFiles: boundedLimit(overrides.maxFiles, documentCaptureLimits.maxFiles),
    maxEntries: boundedLimit(overrides.maxEntries, documentCaptureLimits.maxEntries),
    maxDirectories: boundedLimit(overrides.maxDirectories, documentCaptureLimits.maxDirectories),
    maxDepth: boundedLimit(overrides.maxDepth, documentCaptureLimits.maxDepth),
    maxHashBytesPerFile: boundedLimit(overrides.maxHashBytesPerFile, documentCaptureLimits.maxHashBytesPerFile),
    maxHashBytesTotal: boundedLimit(overrides.maxHashBytesTotal, documentCaptureLimits.maxHashBytesTotal),
    maxExtractedTextCharsPerFile: boundedLimit(overrides.maxExtractedTextCharsPerFile, documentCaptureLimits.maxExtractedTextCharsPerFile),
    maxExtractedTextCharsTotal: boundedLimit(overrides.maxExtractedTextCharsTotal, documentCaptureLimits.maxExtractedTextCharsTotal),
    maxToolCalls: boundedLimit(overrides.maxToolCalls, documentCaptureLimits.maxToolCalls),
    maxToolElapsedMs: boundedLimit(overrides.maxToolElapsedMs, documentCaptureLimits.maxToolElapsedMs),
    maxToolInputBytes: boundedLimit(overrides.maxToolInputBytes, documentCaptureLimits.maxToolInputBytes),
    maxDurationMs: boundedLimit(overrides.maxDurationMs, documentCaptureLimits.maxDurationMs),
    maxRenderPages: boundedLimit(overrides.maxRenderPages, documentCaptureLimits.maxRenderPages),
    maxRenderDimension: boundedLimit(overrides.maxRenderDimension, documentCaptureLimits.maxRenderDimension),
    maxRenderArtifactBytes: boundedLimit(overrides.maxRenderArtifactBytes, documentCaptureLimits.maxRenderArtifactBytes),
    maxRenderBytesTotal: boundedLimit(overrides.maxRenderBytesTotal, documentCaptureLimits.maxRenderBytesTotal),
    maxPdfMetadataPages: boundedLimit(overrides.maxPdfMetadataPages, documentCaptureLimits.maxPdfMetadataPages)
  };
  return {
    limits,
    deadlineAt: started + limits.maxDurationMs,
    directoriesVisited: 0,
    entriesVisited: 0,
    hashBytesRead: 0,
    extractedTextChars: 0,
    toolCalls: 0,
    toolElapsedMs: 0,
    toolInputBytes: 0,
    renderOutputBytes: 0,
    requiredTextSamples: new Set(),
    forbiddenTextSamples: new Set(),
    placeholderSamples: new Set(),
    limitations: [],
    limitationCount: 0
  };
}

function boundedLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(fallback, Math.max(0, Math.floor(value)))
    : fallback;
}

function boundRuntimeRules(target: DocumentTargetConfig, budget: CaptureBudget): DocumentTargetConfig {
  return {
    ...target,
    requiredFiles: boundRuleField("requiredFiles", target.requiredFiles, maxRuleChars, budget),
    forbiddenFiles: boundRuleField("forbiddenFiles", target.forbiddenFiles, maxRuleChars, budget),
    requiredText: boundRuleField("requiredText", target.requiredText, maxRuleChars, budget),
    forbiddenText: boundRuleField("forbiddenText", target.forbiddenText, maxRuleChars, budget),
    allowedExtensions: boundRuleField("allowedExtensions", target.allowedExtensions, maxExtensionChars, budget)
  };
}

function boundRuleField(
  field: string,
  values: string[] | undefined,
  maxChars: number,
  budget: CaptureBudget
): string[] | undefined {
  if (!values) return undefined;
  if (values.length > maxRulesPerField) {
    addCaptureLimitation(budget, `${field} runtime rule count limit reached (${maxRulesPerField})`);
  }
  const selected = values.slice(0, maxRulesPerField);
  const valid = selected.filter((value) => typeof value === "string" && value.length <= maxChars);
  if (valid.length < selected.length) {
    addCaptureLimitation(budget, `${field} contains runtime rules longer than ${maxChars} characters or non-string values`);
  }
  const seen = new Set<string>();
  return valid.filter((value) => {
    const normalized = ruleDedupeKey(field, value);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function ruleDedupeKey(field: string, value: string): string {
  if (field === "requiredFiles" || field === "forbiddenFiles") {
    const normalized = normalizePathPattern(value);
    return process.platform === "win32" ? normalized.toLocaleLowerCase() : normalized;
  }
  if (field === "allowedExtensions") return normalizeExtensionRule(value);
  return value.toLocaleLowerCase();
}

function normalizeExtensionRule(value: string): string {
  const lower = value.toLocaleLowerCase();
  return lower.startsWith(".") ? lower : `.${lower}`;
}

function applyExtractedTextBudget(extraction: TextExtraction, relative: string, budget: CaptureBudget): TextExtraction {
  if (extraction.status === "not-applicable" || extraction.status === "unavailable") return extraction;
  const limitations = [...extraction.limitations];
  let text = extraction.text;
  let status: DocumentTextExtractionStatus = extraction.status;
  if (text.length > budget.limits.maxExtractedTextCharsPerFile) {
    text = text.slice(0, budget.limits.maxExtractedTextCharsPerFile);
    limitations.push(`text character limit reached (${budget.limits.maxExtractedTextCharsPerFile})`);
    status = text.length > 0 ? "partial" : "unavailable";
  }
  const remaining = Math.max(0, budget.limits.maxExtractedTextCharsTotal - budget.extractedTextChars);
  if (text.length > remaining) {
    text = text.slice(0, remaining);
    limitations.push(`aggregate extracted text limit reached (${budget.limits.maxExtractedTextCharsTotal})`);
    addCaptureLimitation(budget, `text extraction limited for ${relative}: aggregate extracted text budget reached`);
    status = text.length > 0 ? "partial" : "unavailable";
  }
  if (limitations.some((item) => /(?:byte|character|entry) limit reached/i.test(item))) {
    addCaptureLimitation(budget, `text extraction limited for ${relative}: per-file extraction budget reached`);
  }
  budget.extractedTextChars += text.length;
  return { text, status, limitations: [...new Set(limitations)] };
}

function hasTimeRemaining(budget: CaptureBudget, limitation: string): boolean {
  if (Date.now() < budget.deadlineAt) return true;
  addCaptureLimitation(budget, limitation);
  return false;
}

function addCaptureLimitation(budget: CaptureBudget, limitation: string): void {
  budget.limitationCount += 1;
  if (budget.limitations.length < maxLimitationSamples) budget.limitations.push(limitation);
}

function addDiscoveryLimitation(context: WalkContext, limitation: string): void {
  context.discoveryLimitationCount += 1;
  if (context.discoveryLimitations.length < maxLimitationSamples) context.discoveryLimitations.push(limitation);
}

function budgetUsage(budget: CaptureBudget): DocumentEvidence["budgetUsage"] {
  return {
    directoriesVisited: budget.directoriesVisited,
    hashBytesRead: budget.hashBytesRead,
    extractedTextChars: budget.extractedTextChars,
    toolCalls: budget.toolCalls,
    toolElapsedMs: budget.toolElapsedMs
  };
}

function setHasPathSegment(values: Set<string>, candidate: string): boolean {
  return Array.from(values).some((value) => pathSegmentEquals(value, candidate));
}

function pathSegmentEquals(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLocaleLowerCase() === right.toLocaleLowerCase()
    : left === right;
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code);
  }
  return error instanceof Error ? error.name : "UNKNOWN";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
