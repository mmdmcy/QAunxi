import type { DocumentEvidence, DocumentTargetConfig, Finding } from "../core/types.ts";

export function evaluateDocumentEvidence(target: DocumentTargetConfig, evidence: DocumentEvidence): Finding[] {
  const findings: Finding[] = [];

  if (evidence.error) {
    findings.push({
      id: `${target.id}:document-path-unreadable`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Document target could not be read",
      detail: `QAunxi could not inspect ${evidence.rootPath}: ${evidence.error}`,
      recommendation: "Check that the submitted file or folder exists and is readable, then run the review again.",
      evidence: [evidence.rootPath, evidence.error]
    });
    return findings;
  }

  if (evidence.discoveryErrors.length > 0) {
    findings.push({
      id: `${target.id}:document-directory-unreadable`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Part of the document folder could not be read",
      detail: `${evidence.discoveryErrors.length} director${evidence.discoveryErrors.length === 1 ? "y" : "ies"} could not be inventoried, so the document review is incomplete.`,
      recommendation: "Check folder permissions and transient filesystem errors, then rerun the document review before relying on the result.",
      evidence: evidence.discoveryErrors.slice(0, 12)
    });
  }

  const discoveryLimitations = evidence.discoveryLimitations ?? [];
  const discoveryLimitationCount = evidence.discoveryLimitationCount ?? discoveryLimitations.length;
  if (discoveryLimitationCount > 0) {
    findings.push({
      id: `${target.id}:document-inventory-limited`,
      targetId: target.id,
      severity: "low",
      category: "document",
      title: "Document inventory has explicit directory exclusions",
      detail: `${discoveryLimitationCount} filesystem entr${discoveryLimitationCount === 1 ? "y was" : "ies were"} skipped or inspected only within a bounded scope.`,
      recommendation: "Review the listed exclusions and target any generated deliverable explicitly when it belongs in the submission.",
      evidence: discoveryLimitations.slice(0, 12)
    });
  }

  const captureLimitations = evidence.captureLimitations ?? [];
  const captureLimitationCount = evidence.captureLimitationCount ?? captureLimitations.length;
  if (captureLimitationCount > 0) {
    findings.push({
      id: `${target.id}:document-capture-incomplete`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Document capture exhausted a runtime boundary",
      detail: `${captureLimitationCount} runtime, rule, hashing, extraction, or tool budget limitation(s) made the evidence incomplete.`,
      recommendation: "Narrow the target or rules, reduce oversized inputs, or rerun with compatible tools before relying on a clean result.",
      evidence: captureLimitations.slice(0, 12)
    });
  }

  if (evidence.files.length === 0) {
    findings.push({
      id: `${target.id}:document-no-files`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Document target contains no files",
      detail: `The document target ${evidence.rootPath} did not yield any regular files to inspect.`,
      recommendation: "Point QAunxi at the intended file or non-empty deliverable folder.",
      evidence: [evidence.rootPath]
    });
  }

  const requiredFilesUnverified = evidence.requiredFilesUnverified ?? [];
  if (requiredFilesUnverified.length > 0) {
    findings.push({
      id: `${target.id}:document-required-file-unverified`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Required document file could not be verified",
      detail: `${requiredFilesUnverified.length} required file pattern(s) had no match, but incomplete inventory prevents classifying them as missing.`,
      recommendation: "Complete the bounded inventory and rerun before deciding that the required files are absent.",
      evidence: requiredFilesUnverified.slice(0, 12)
    });
  }

  if (evidence.requiredFilesMissing.length > 0) {
    findings.push({
      id: `${target.id}:document-required-file-missing`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Required document file is missing",
      detail: `${evidence.requiredFilesMissing.length} configured required file pattern(s) did not match the deliverable.`,
      recommendation: "Add the required file(s), or update the target configuration to match the intended submission structure.",
      evidence: evidence.requiredFilesMissing.slice(0, 12)
    });
  }

  const forbiddenFilesPresentCount = evidence.forbiddenFilesPresentCount ?? evidence.forbiddenFilesPresent.length;
  if (forbiddenFilesPresentCount > 0) {
    const countLabel = evidence.forbiddenFileMatchingComplete === false
      ? `At least ${forbiddenFilesPresentCount}`
      : String(forbiddenFilesPresentCount);
    findings.push({
      id: `${target.id}:document-forbidden-file-present`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Forbidden document file is present",
      detail: `${countLabel} forbidden pattern/file match(es) were found in the deliverable${evidence.forbiddenFilesPresentSamplesTruncated ? `; showing ${evidence.forbiddenFilesPresent.length} bounded sample(s)` : ""}.`,
      recommendation: "Remove obsolete, draft, temporary, or otherwise disallowed files before submission.",
      evidence: evidence.forbiddenFilesPresent.slice(0, 12)
    });
  }

  const forbiddenFilesUnverified = evidence.forbiddenFilesUnverified ?? [];
  if (forbiddenFilesUnverified.length > 0) {
    findings.push({
      id: `${target.id}:document-forbidden-file-unverified`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Forbidden-file absence could not be verified",
      detail: `${forbiddenFilesUnverified.length} forbidden file pattern(s) had no match, but incomplete inventory prevents treating the file set as clean.`,
      recommendation: "Complete the bounded inventory and rerun before relying on the forbidden-file check.",
      evidence: forbiddenFilesUnverified.slice(0, 12)
    });
  }

  if (target.maxTotalBytes !== undefined && evidence.totalBytes > target.maxTotalBytes) {
    findings.push({
      id: `${target.id}:document-total-too-large`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Document deliverable exceeds the configured size limit",
      detail: `The deliverable is ${formatBytes(evidence.totalBytes)}; the configured limit is ${formatBytes(target.maxTotalBytes)}.`,
      recommendation: "Compress or remove non-required material, or use the approved large-file transfer method.",
      evidence: [`total bytes: ${evidence.totalBytes}`, `limit bytes: ${target.maxTotalBytes}`]
    });
  }

  const maxFileBytes = target.maxFileBytes;
  const oversizedFiles = maxFileBytes === undefined
    ? []
    : evidence.files.filter((file) => file.sizeBytes > maxFileBytes);
  if (oversizedFiles.length > 0) {
    findings.push({
      id: `${target.id}:document-file-too-large`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "A document file exceeds the configured size limit",
      detail: `${oversizedFiles.length} file(s) exceed the per-file limit of ${formatBytes(maxFileBytes!)}.`,
      recommendation: "Reduce the size of the affected file(s) before submission.",
      evidence: oversizedFiles.slice(0, 8).map((file) => `${file.path}: ${formatBytes(file.sizeBytes)}`)
    });
  }

  const disallowedExtensions = target.allowedExtensions === undefined || target.allowedExtensions.length === 0
    ? []
    : evidence.files.filter((file) => !target.allowedExtensions!.some((extension) => normalizeExtension(extension) === file.extension));
  if (disallowedExtensions.length > 0) {
    findings.push({
      id: `${target.id}:document-unsupported-extension`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "A document file has an extension outside the configured allow-list",
      detail: `${disallowedExtensions.length} file(s) are not in the configured extension allow-list.`,
      recommendation: "Convert or remove files outside the accepted formats before handing in the deliverable.",
      evidence: disallowedExtensions.slice(0, 12).map((file) => `${file.path}: ${file.extension || "(no extension)"}`)
    });
  }

  const incompleteTextFiles = evidence.files.filter((file) =>
    file.textExtractionStatus === "partial" || file.textExtractionStatus === "unavailable"
  );
  if (incompleteTextFiles.length > 0) {
    findings.push({
      id: `${target.id}:document-text-extraction-incomplete`,
      targetId: target.id,
      severity: "medium",
      category: "document",
      title: "Document text extraction was incomplete",
      detail: `${incompleteTextFiles.length} text-capable file(s) had partial or unavailable extraction, so absence-based text checks cannot be treated as conclusive.`,
      recommendation: "Use compatible local extraction tools or narrower source files, then rerun the review before relying on clean or missing-text results.",
      evidence: incompleteTextFiles.slice(0, 12).map(formatTextExtractionEvidence)
    });
  }

  const requiredTextUnverified = evidence.requiredTextUnverified ?? [];
  if (requiredTextUnverified.length > 0) {
    findings.push({
      id: `${target.id}:document-required-text-unverified`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Required text could not be verified",
      detail: `${requiredTextUnverified.length} configured required text item(s) were not found, but incomplete extraction prevents classifying them as missing.`,
      recommendation: "Complete text extraction and rerun the review before deciding that the required text is absent.",
      evidence: [
        ...requiredTextUnverified.slice(0, 8),
        ...textCoverageLimitations(evidence, incompleteTextFiles).slice(0, 4)
      ]
    });
  }

  if (evidence.requiredTextMissing.length > 0) {
    findings.push({
      id: `${target.id}:document-required-text-missing`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Required text was not found in the document set",
      detail: `${evidence.requiredTextMissing.length} configured required text item(s) were not found in extracted document text.`,
      recommendation: "Verify that the required title, identifier, section, or declaration is present in the final files and is selectable/readable.",
      evidence: evidence.requiredTextMissing.slice(0, 12)
    });
  }

  if (evidence.forbiddenTextHits.length > 0) {
    findings.push({
      id: `${target.id}:document-forbidden-text-present`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Forbidden text was found in the document set",
      detail: `${evidence.forbiddenTextHits.length} configured forbidden text match(es) were found.`,
      recommendation: "Remove internal notes, draft labels, secrets, placeholders, or other text that must not be submitted.",
      evidence: evidence.forbiddenTextHits.slice(0, 12)
    });
  }

  const forbiddenTextUnverified = evidence.forbiddenTextUnverified ?? [];
  if (forbiddenTextUnverified.length > 0) {
    findings.push({
      id: `${target.id}:document-forbidden-text-unverified`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "Forbidden-text absence could not be verified",
      detail: `${forbiddenTextUnverified.length} configured forbidden text item(s) had no extracted match, but incomplete extraction prevents treating the document set as clean.`,
      recommendation: "Complete text extraction and rerun the review before relying on the forbidden-text check.",
      evidence: [
        ...forbiddenTextUnverified.slice(0, 8),
        ...textCoverageLimitations(evidence, incompleteTextFiles).slice(0, 4)
      ]
    });
  }

  if (evidence.placeholderHits.length > 0) {
    findings.push({
      id: `${target.id}:document-placeholder-text`,
      targetId: target.id,
      severity: "medium",
      category: "document",
      title: "Possible placeholder or unfinished text was found",
      detail: "The document set contains common unfinished-work markers. This is a review signal, not proof that the text is incorrect.",
      recommendation: "Review each highlighted location and remove or resolve it if it is not intentional final content.",
      evidence: evidence.placeholderHits.slice(0, 12)
    });
  }

  const unreadable = evidence.files.filter((file) => !file.readable);
  if (unreadable.length > 0) {
    findings.push({
      id: `${target.id}:document-unreadable-file`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "A document file could not be read",
      detail: `${unreadable.length} file(s) could not be hashed or inspected.`,
      recommendation: "Check file permissions and whether the file is still being written or corrupted.",
      evidence: unreadable.slice(0, 8).map((file) => `${file.path}: ${file.error ?? "read failed"}`)
    });
  }

  const incompleteHashes = evidence.files.filter((file) => file.hashStatus !== "complete");
  if (incompleteHashes.length > 0) {
    findings.push({
      id: `${target.id}:document-hash-incomplete`,
      targetId: target.id,
      severity: "medium",
      category: "document",
      title: "A document hash could not be completed",
      detail: `${incompleteHashes.length} file(s) lack a complete whole-file SHA-256 because hashing was unavailable or bounded.`,
      recommendation: "Narrow or reduce the affected inputs, then rerun if complete file identity evidence is required.",
      evidence: incompleteHashes.slice(0, 12).map((file) => `${file.path}: ${file.hashStatus}`)
    });
  }

  const unknown = evidence.files.filter((file) => file.kind === "unknown");
  if (unknown.length > 0 && target.allowedExtensions && target.allowedExtensions.length > 0) {
    findings.push({
      id: `${target.id}:document-unknown-file-type`,
      targetId: target.id,
      severity: "low",
      category: "document",
      title: "A document file type could not be classified",
      detail: `${unknown.length} file(s) have no built-in parser classification.`,
      recommendation: "Confirm that the file is intentionally included and accepted by the submission instructions.",
      evidence: unknown.slice(0, 8).map((file) => file.path)
    });
  }

  const corruptArchives = evidence.files.filter((file) => file.archiveIntegrity === "fail");
  if (corruptArchives.length > 0) {
    findings.push({
      id: `${target.id}:document-archive-corrupt`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "A document archive failed integrity checking",
      detail: `${corruptArchives.length} Office/archive file(s) failed the local archive test.`,
      recommendation: "Open and re-save the affected file(s), then rerun QAunxi before submission.",
      evidence: corruptArchives.slice(0, 8).map((file) => file.path)
    });
  }

  const archivesWithoutTool = evidence.files.filter((file) => file.archiveIntegrity === "unavailable");
  if (archivesWithoutTool.length > 0) {
    findings.push({
      id: `${target.id}:document-archive-tool-unavailable`,
      targetId: target.id,
      severity: "low",
      category: "document",
      title: "Archive integrity could not be checked on this machine",
      detail: "The required local archive utility was unavailable or does not support this Office/archive format, so its internals were not inspected.",
      recommendation: "Run the review on a machine with compatible archive tooling when archive integrity matters.",
      evidence: archivesWithoutTool.slice(0, 8).map((file) => file.path)
    });
  }

  const pdfs = evidence.files.filter((file) => file.kind === "pdf");
  const invalidPdfs = pdfs.filter((file) => file.pdfMetadata === "fail");
  if (invalidPdfs.length > 0) {
    findings.push({
      id: `${target.id}:document-pdf-invalid`,
      targetId: target.id,
      severity: "high",
      category: "document",
      title: "A PDF could not be parsed",
      detail: `${invalidPdfs.length} PDF file(s) failed basic signature or local metadata parsing checks.`,
      recommendation: "Open and re-export the affected PDF file(s), then rerun QAunxi before submission.",
      evidence: invalidPdfs.slice(0, 8).map((file) => file.path)
    });
  }

  const pdfsWithoutMetadata = pdfs.filter((file) => file.pdfMetadata === "unavailable");
  if (pdfsWithoutMetadata.length > 0) {
    findings.push({
      id: `${target.id}:document-pdf-tool-unavailable`,
      targetId: target.id,
      severity: "low",
      category: "document",
      title: "PDF metadata could not be checked on this machine",
      detail: "The local pdfinfo utility was unavailable, so page counts and page dimensions were not verified.",
      recommendation: "Install Poppler/pdfinfo if page-level PDF checks are required.",
      evidence: pdfsWithoutMetadata.slice(0, 8).map((file) => file.path)
    });
  }

  const rendersUnavailable = pdfs.filter((file) => Boolean(file.pdfRender?.unavailableReason));
  if (rendersUnavailable.length > 0) {
    findings.push({
      id: `${target.id}:document-pdf-render-unavailable`,
      targetId: target.id,
      severity: "low",
      category: "document",
      title: "Requested PDF rendering was unavailable",
      detail: `${rendersUnavailable.length} PDF file(s) could not produce requested render evidence.`,
      recommendation: "Provide a report output directory and compatible pdfinfo/pdftoppm tools, then rerun when page images are required.",
      evidence: rendersUnavailable.slice(0, 8).map((file) => `${file.path}: ${file.pdfRender?.unavailableReason}`)
    });
  }

  const rendersIncomplete = pdfs.filter((file) =>
    Boolean(file.pdfRender && !file.pdfRender.unavailableReason && (file.pdfRender.truncated || file.pdfRender.failures.length > 0))
  );
  if (rendersIncomplete.length > 0) {
    findings.push({
      id: `${target.id}:document-pdf-render-incomplete`,
      targetId: target.id,
      severity: "medium",
      category: "document",
      title: "Requested PDF rendering was incomplete",
      detail: `${rendersIncomplete.length} PDF file(s) hit a page cap, runtime budget, or page-render failure.`,
      recommendation: "Review the recorded artifacts and failures, then narrow or rerun the render before relying on complete page evidence.",
      evidence: rendersIncomplete.slice(0, 8).map((file) => {
        const render = file.pdfRender!;
        return `${file.path}: ${render.artifacts.length} artifact(s), ${render.failures.length} failure(s), truncated ${render.truncated ? "yes" : "no"}`;
      })
    });
  }

  if (target.minPdfPages !== undefined || target.maxPdfPages !== undefined) {
    const pageCountUnverified = pdfs.filter((file) => file.pdfPageCount === undefined);
    if (pageCountUnverified.length > 0) {
      findings.push({
        id: `${target.id}:document-pdf-page-count-unverified`,
        targetId: target.id,
        severity: "high",
        category: "document",
        title: "PDF page-count constraint could not be verified",
        detail: `${pageCountUnverified.length} PDF file(s) lack verified page metadata, so configured page-count limits cannot be evaluated.`,
        recommendation: "Run with compatible pdfinfo tooling and valid PDFs before relying on the page-count constraint.",
        evidence: pageCountUnverified.slice(0, 8).map((file) => file.path)
      });
    }
    const pageFindings = pdfs.filter((file) => {
      if (file.pdfPageCount === undefined) return false;
      return (target.minPdfPages !== undefined && file.pdfPageCount < target.minPdfPages) ||
        (target.maxPdfPages !== undefined && file.pdfPageCount > target.maxPdfPages);
    });
    if (pageFindings.length > 0) {
      findings.push({
        id: `${target.id}:document-pdf-page-count`,
        targetId: target.id,
        severity: "high",
        category: "document",
        title: "A PDF has a page count outside the configured range",
        detail: `${pageFindings.length} PDF file(s) do not meet the configured page-count limits.`,
        recommendation: "Check the final PDF pagination and remove or add pages as required by the submission instructions.",
        evidence: pageFindings.map((file) => `${file.path}: ${file.pdfPageCount} page(s)`)
      });
    }
  }

  if (target.requireA4) {
    const a4Unverified = pdfs.filter((file) => file.pdfA4 === undefined);
    if (a4Unverified.length > 0) {
      findings.push({
        id: `${target.id}:document-pdf-a4-unverified`,
        targetId: target.id,
        severity: "high",
        category: "document",
        title: "PDF A4 constraint could not be verified",
        detail: `${a4Unverified.length} PDF file(s) lack verified page dimensions, so A4 conformance cannot be evaluated.`,
        recommendation: "Run with compatible pdfinfo tooling and valid page metadata before relying on the A4 constraint.",
        evidence: a4Unverified.slice(0, 8).map((file) => file.path)
      });
    }
    const nonA4 = pdfs.filter((file) => file.pdfA4 === false);
    if (nonA4.length > 0) {
      findings.push({
        id: `${target.id}:document-pdf-not-a4`,
        targetId: target.id,
        severity: "high",
        category: "document",
        title: "A PDF is not A4 according to its page metadata",
        detail: `${nonA4.length} PDF file(s) have page dimensions outside the A4 tolerance.`,
        recommendation: "Export the final PDF with the required page size, then rerun the document review.",
        evidence: nonA4.map((file) => `${file.path}: ${file.pdfPageSize ?? "unknown page size"}`)
      });
    }
  }

  if (evidence.truncated) {
    findings.push({
      id: `${target.id}:document-inventory-truncated`,
      targetId: target.id,
      severity: "medium",
      category: "document",
      title: "Document inventory was truncated",
      detail: "A file, directory, deadline, hashing, extraction, tool, rule, or render boundary was reached, so some evidence is incomplete.",
      recommendation: "Review the recorded limitations or split the deliverable into narrower document targets before relying on a clean result.",
      evidence: [`files inspected: ${evidence.files.length}`]
    });
  }

  return findings;
}

function normalizeExtension(extension: string): string {
  return extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatTextExtractionEvidence(file: DocumentEvidence["files"][number]): string {
  const limitations = file.textExtractionLimitations.length > 0
    ? `: ${file.textExtractionLimitations.join("; ")}`
    : "";
  return `${file.path}: ${file.textExtractionStatus}${limitations}`;
}

function textCoverageLimitations(
  evidence: DocumentEvidence,
  incompleteTextFiles: DocumentEvidence["files"]
): string[] {
  return [
    ...incompleteTextFiles.map(formatTextExtractionEvidence),
    ...evidence.discoveryErrors.map((item) => `discovery error: ${item}`),
    ...(evidence.discoveryLimitations ?? []).map((item) => `inventory limitation: ${item}`),
    ...(evidence.truncated ? ["document inventory truncated"] : [])
  ];
}
