import type { Finding, QaCheckModule, ReviewProfile, TargetResult } from "./types.ts";

const allModules: QaCheckModule[] = ["core", "privacy", "release", "code", "web", "product", "memory", "documents"];

export const codexFindingModules: Array<{ suffix: string; module: QaCheckModule }> = [
  { suffix: "codex-session-not-found", module: "core" },
  { suffix: "acceptance-evidence-gap", module: "core" },
  { suffix: "missing-verification", module: "core" },
  { suffix: "post-edit-verification-missing", module: "core" },
  { suffix: "failed-verification", module: "core" },
  { suffix: "verification-claim-without-evidence", module: "core" },
  { suffix: "risky-command", module: "core" },
  { suffix: "visual-change-not-looked-at", module: "core" },
  { suffix: "live-claim-without-check", module: "core" },
  { suffix: "pushed-claim-but-ahead", module: "core" },
  { suffix: "absence-claim-without-search", module: "core" },
  { suffix: "numbers-without-source", module: "core" },
  { suffix: "stopped-after-tool-error", module: "core" },
  { suffix: "repeated-correction", module: "core" },
  { suffix: "ship-past-failed-check", module: "core" },
  { suffix: "untried-command-for-user", module: "core" },
  { suffix: "publish-after-no-publish-instruction", module: "core" },
  { suffix: "local-context-public-surface", module: "release" },
  { suffix: "secret-like-session-signal", module: "privacy" },
  { suffix: "secret-in-diff", module: "privacy" },
  { suffix: "private-file-in-changes", module: "privacy" },
  { suffix: "home-path-in-diff", module: "privacy" },
  { suffix: "conflict-marker", module: "core" },
  { suffix: "learned-no-ci-conflict", module: "memory" },
  { suffix: "private-context-doc-conflict", module: "memory" }
];

export function selectCheckModules(profile: ReviewProfile, targetResults: TargetResult[]): QaCheckModule[] {
  if (profile === "deep") return allModules;
  if (profile === "quick") return addDocumentModules(["core", "privacy", "memory"], targetResults);
  if (profile === "release") return addDocumentModules(["core", "privacy", "release", "memory"], targetResults);
  if (profile === "web") return addDocumentModules(["core", "web", "product", "memory"], targetResults);
  if (profile === "document") return ["core", "documents", "privacy", "memory"];

  const modules = new Set<QaCheckModule>(["core", "memory"]);
  const text = targetResults.map(resultText).join("\n").toLowerCase();

  if (targetResults.some((result) => result.browserEvidence.length > 0) || hasFrontendSignals(text)) {
    modules.add("web");
    modules.add("product");
  }

  if (targetResults.some((result) => result.documentEvidence)) {
    modules.add("documents");
    modules.add("privacy");
  }

  if (targetResults.some((result) => hasRepoChanges(result))) {
    modules.add("code");
  }

  if (hasPrivacySignals(text)) {
    modules.add("privacy");
  }

  if (hasReleaseSignals(text)) {
    modules.add("privacy");
    modules.add("release");
  }

  if (hasProductSignals(text)) {
    modules.add("product");
  }

  return orderedModules(modules);
}

function addDocumentModules(modules: QaCheckModule[], targetResults: TargetResult[]): QaCheckModule[] {
  if (!targetResults.some((result) => result.target.kind === "document" || result.documentEvidence)) return modules;
  const expanded = new Set(modules);
  expanded.add("documents");
  expanded.add("privacy");
  return orderedModules(expanded);
}

export function filterFindingsForModules(findings: Finding[], modules: QaCheckModule[]): Finding[] {
  const moduleSet = new Set(modules);
  return findings.filter((finding) => findingModules(finding).some((module) => moduleSet.has(module)));
}

function findingModules(finding: Finding): QaCheckModule[] {
  const codexModule = codexFindingModules.find((item) => finding.id.endsWith(`:${item.suffix}`))?.module;
  if (codexModule) return [codexModule];

  if (finding.category === "llm") return allModules;
  if (finding.category === "system") return ["core"];
  if (finding.category === "content") return ["product", "web"];
  if (
    finding.category === "flow" ||
    finding.category === "visual" ||
    finding.category === "responsive" ||
    finding.category === "accessibility" ||
    finding.category === "performance" ||
    finding.category === "runtime" ||
    finding.category === "network"
  ) {
    return ["web"];
  }
  if (finding.category === "code") return ["code"];
  if (finding.category === "document") return ["documents"];
  return ["core"];
}

function resultText(result: TargetResult): string {
  const session = result.codexSessionEvidence;
  const repo = result.repoEvidence;
  const web = result.browserEvidence;
  const document = result.documentEvidence;
  return [
    result.target.kind,
    session?.userPrompts.slice(-8).map((prompt) => prompt.text).join("\n"),
    session?.assistantMessages.slice(-4).map((message) => message.text).join("\n"),
    session?.commands.slice(-20).map((command) => command.command).join("\n"),
    repo?.status,
    repo?.diff.slice(0, 12_000),
    web.map((evidence) => evidence.dom.visibleTextSample.slice(0, 2_000)).join("\n"),
    document?.files.map((file) => `${file.path} ${file.kind} ${file.sizeBytes} bytes`).join("\n"),
    document?.requiredFilesMissing.join("\n"),
    document?.forbiddenFilesPresent.join("\n"),
    document?.placeholderHits.join("\n")
  ].filter(Boolean).join("\n");
}

function hasRepoChanges(result: TargetResult): boolean {
  return Boolean(result.repoEvidence?.status.trim() || result.repoEvidence?.diff.trim());
}

function hasFrontendSignals(text: string): boolean {
  return /\b(ui|ux|frontend|browser|web app|website|mobile|iphone|responsive|scroll|button|menu|navigation|layout|css|tsx?|jsx?|vue|svelte|astro|next)\b/.test(text);
}

function hasPrivacySignals(text: string): boolean {
  return /\b(private|secret|sensitive|personal|pii|credential|token|\.env|gitignored|ignored|leak|redact)\b/.test(text);
}

function hasReleaseSignals(text: string): boolean {
  return /\b(commit|push|publish|release|deploy|ship|launch|open source|github|public repo|no leaks?|before pushing?)\b/.test(text);
}

function hasProductSignals(text: string): boolean {
  return /\b(product|audience|customer|journey|copy|landing|pricing|onboarding|professional|long[- ]term|architecture|maintainable)\b/.test(text);
}

function orderedModules(modules: Set<QaCheckModule>): QaCheckModule[] {
  return allModules.filter((module) => modules.has(module));
}
