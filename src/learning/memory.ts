import fs from "node:fs/promises";
import path from "node:path";
import { sanitizeFilePart, writePrivateJson } from "../utils/files.ts";
import type { CodexSessionEvidence, Finding, LearningConfig } from "../core/types.ts";
import { defaultGlobalMemoryPath, defaultRepoMemoryPath, packageRootPath } from "../paths.ts";
import { distillStandards, standardProblem } from "./standards.ts";

export type MemoryKind = "user-standard" | "agent-habit";
export type MemoryScope = "global" | "repo";
export type MemoryStatus = "active" | "candidate" | "rejected";

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  scope: MemoryScope;
  status: MemoryStatus;
  confidence: number;
  text: string;
  tags: string[];
  source: string;
  evidence: string[];
  hits: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryStore {
  version: 1;
  entries: MemoryEntry[];
}

export interface MemoryContext {
  globalPath: string;
  repoPath?: string;
  entries: MemoryEntry[];
}

const storeVersion = 1;
const maxEvidenceItems = 5;
const injectedContextSignals = [
  "# agents.md instructions",
  "<environment_context>",
  "<permissions instructions>",
  "<skills_instructions>",
  "<plugins_instructions>",
  "<apps_instructions>",
  "<recommended_plugins>",
  "<workspace_roots>",
  "<skill>",
  "<available_skills>",
  "<multi_agent_mode>",
  "<system-reminder>",
  "<command-name>",
  "<local-command-stdout>",
  "<task-notification>",
  "base directory for this skill",
  "you are codex, an agent based on",
  "you are claude code"
];

export async function loadMemoryContext(config: LearningConfig, cwd?: string): Promise<MemoryContext> {
  const globalPath = resolveMemoryPath(config.globalPath, defaultGlobalMemoryPath());
  const repoPath = cwd ? resolveRepoMemoryPath(cwd, config.repoPath) : undefined;
  const stores = await Promise.all([readStore(globalPath), repoPath ? readStore(repoPath) : undefined]);
  const entries = stores.flatMap((store) => store?.entries ?? []);

  return {
    globalPath,
    repoPath,
    entries: entries.filter(isUsableEntry)
  };
}

/** Active entries that are not used because they break the standard rules; `memory clean` rejects them. */
export async function unusableMemoryEntries(config: Partial<LearningConfig> = {}, cwd = process.cwd()): Promise<MemoryEntry[]> {
  const paths = [
    resolveMemoryPath(config.globalPath, defaultGlobalMemoryPath()),
    resolveRepoMemoryPath(cwd, config.repoPath)
  ];
  const stores = await Promise.all(paths.map(readStore));
  return stores.flatMap((store) => store.entries).filter((entry) => entry.status === "active" && !isUsableEntry(entry));
}

function isUsableEntry(entry: MemoryEntry): boolean {
  return entry.status === "active" && !isInjectedMemoryEntry(entry) && standardProblem(entry.text) === undefined;
}

export function formatMemoryForPrompt(
  entries: MemoryEntry[],
  options: { prompt?: string; maxEntries?: number } = {}
): string {
  const active = entries.filter((entry) => entry.status === "active");
  if (active.length === 0) return "";
  const selected = selectRelevantMemoryEntries(active, options.prompt, options.maxEntries ?? 3);
  if (selected.length === 0) return "";

  return [
    "<qaunxi_memory>",
    "Known user/product standards to respect in this session:",
    ...selected.map((entry) => `- ${entry.text}`),
    "</qaunxi_memory>"
  ].join("\n");
}

export async function learnFromCodexSession(
  evidence: CodexSessionEvidence,
  findings: Finding[],
  config: LearningConfig
): Promise<MemoryEntry[]> {
  if (!config.enabled) return [];

  const learned: MemoryEntry[] = [];
  const cwd = evidence.cwd || process.cwd();
  const globalPath = resolveMemoryPath(config.globalPath, defaultGlobalMemoryPath());
  const repoPath = resolveRepoMemoryPath(cwd, config.repoPath);

  const globalStore = await readStore(globalPath);
  const repoStore = await readStore(repoPath);

  const seenPrompts = new Set<string>();
  const agent = evidence.agent ?? "codex";
  for (const prompt of evidence.userPrompts) {
    const promptKey = normalizeWhitespace(prompt.text).toLowerCase();
    if (seenPrompts.has(promptKey)) continue;
    seenPrompts.add(promptKey);
    for (const standard of distillUserStandards(prompt.text)) {
      learned.push(upsertEntry(globalStore, {
        kind: "user-standard",
        scope: "global",
        status: config.autoPromoteExplicit && isAutoPromotableStandard(standard) ? "active" : "candidate",
        confidence: 0.9,
        text: standard,
        tags: inferTags(standard),
        source: `${agent}-user-prompt`,
        // Never the prompt itself: only where the rule was learned.
        evidence: [promptReference(agent, evidence.sessionId, prompt.timestamp)]
      }));
    }
  }

  const failureHabit = summarizeFailureHabit(evidence, findings);
  if (failureHabit) {
    learned.push(upsertEntry(repoStore, {
      kind: "agent-habit",
      scope: "repo",
      status: "candidate",
      confidence: 0.55,
      text: failureHabit,
      tags: ["agent-habit", "qa"],
      source: "qaunxi-findings",
      evidence: findings.slice(0, maxEvidenceItems).map((finding) => finding.title)
    }));
  }

  await writeStore(globalPath, globalStore);
  await writeStore(repoPath, repoStore);

  return learned;
}

export async function addMemoryEntry(
  text: string,
  options: { scope: MemoryScope; cwd?: string; config?: Partial<LearningConfig>; tags?: string[] }
): Promise<{ path: string; entry: MemoryEntry }> {
  const memoryPath = options.scope === "global"
    ? resolveMemoryPath(options.config?.globalPath, defaultGlobalMemoryPath())
    : resolveRepoMemoryPath(options.cwd ?? process.cwd(), options.config?.repoPath);
  const trimmed = normalizeWhitespace(text);
  const standard = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  const problem = standardProblem(standard);
  if (problem) {
    throw new Error(`Not remembered: ${problem}. A standard is one short, generic rule about QA or engineering, for example "Run the tests after the last edit."`);
  }
  const store = await readStore(memoryPath);
  const entry = upsertEntry(store, {
    kind: "user-standard",
    scope: options.scope,
    status: "active",
    confidence: 1,
    text: standard,
    tags: options.tags ?? inferTags(standard),
    source: "manual",
    evidence: ["added by hand"]
  });
  await writeStore(memoryPath, store);
  return { path: memoryPath, entry };
}

export async function listMemoryEntries(config: Partial<LearningConfig> = {}, cwd = process.cwd()): Promise<MemoryContext> {
  return loadMemoryContext(
    {
      enabled: true,
      autoPromoteExplicit: true,
      ...config
    },
    cwd
  );
}

export interface CleanMemoryResult {
  checked: number;
  rejected: number;
  scrubbed: number;
  pruned: number;
  paths: string[];
  backups: string[];
}

/**
 * Reject entries that came from injected context or break the standard rules,
 * and drop prompt text kept as evidence. With `prune`, rejected entries are
 * removed after the file is copied to NAME.bak-YYYY-MM-DD next to it.
 */
export async function cleanMemoryEntries(
  config: Partial<LearningConfig> = {},
  cwd = process.cwd(),
  options: { prune?: boolean; now?: Date } = {}
): Promise<CleanMemoryResult> {
  const paths = [
    resolveMemoryPath(config.globalPath, defaultGlobalMemoryPath()),
    resolveRepoMemoryPath(cwd, config.repoPath)
  ];
  const now = options.now ?? new Date();
  const result: CleanMemoryResult = { checked: 0, rejected: 0, scrubbed: 0, pruned: 0, paths, backups: [] };
  for (const memoryPath of paths) {
    if (!(await fileExists(memoryPath))) continue;
    const store = await readStore(memoryPath);
    let changed = false;
    for (const entry of store.entries) {
      result.checked += 1;
      if (entry.status !== "rejected") {
        const reason = isInjectedMemoryEntry(entry) ? "injected-context" : standardProblem(entry.text) ? "not-a-standard" : undefined;
        if (reason) {
          entry.status = "rejected";
          entry.tags = Array.from(new Set([...entry.tags, reason]));
          entry.updatedAt = now.toISOString();
          result.rejected += 1;
          changed = true;
        }
      }
      if (/-user-prompt$/.test(entry.source) && entry.evidence.some((item) => !isPromptReference(item))) {
        entry.evidence = [promptReference(entry.source.replace(/-user-prompt$/, ""))];
        result.scrubbed += 1;
        changed = true;
      }
    }
    if (options.prune && store.entries.some((entry) => entry.status === "rejected")) {
      result.backups.push(await backupFile(memoryPath, now));
      const kept = store.entries.filter((entry) => entry.status !== "rejected");
      result.pruned += store.entries.length - kept.length;
      store.entries = kept;
      changed = true;
    }
    if (changed) await writeStore(memoryPath, store);
  }
  return result;
}

/** @deprecated Use cleanMemoryEntries; kept for callers of the earlier name. */
export async function cleanInjectedMemoryEntries(
  config: Partial<LearningConfig> = {},
  cwd = process.cwd()
): Promise<CleanMemoryResult> {
  return cleanMemoryEntries(config, cwd);
}

function promptReference(agent: string, sessionId?: string, timestamp?: string): string {
  const where = [sessionId ? `session ${sessionId}` : undefined, timestamp ? `at ${timestamp}` : undefined].filter(Boolean).join(" ");
  return `learned from a ${agent} user prompt${where ? ` (${where})` : ""}; prompt text not kept`;
}

function isPromptReference(text: string): boolean {
  return /^learned from a [a-z-]+ user prompt\b.*; prompt text not kept$/.test(text);
}

async function backupFile(filePath: string, now: Date): Promise<string> {
  const date = now.toISOString().slice(0, 10);
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const backupPath = `${filePath}.bak-${date}${attempt === 1 ? "" : `-${attempt}`}`;
    if (await fileExists(backupPath)) continue;
    await fs.copyFile(filePath, backupPath);
    if (process.platform !== "win32") await fs.chmod(backupPath, 0o600);
    return backupPath;
  }
  throw new Error(`Could not find a free backup name for ${filePath}; remove old .bak files first.`);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readStore(filePath: string): Promise<MemoryStore> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<MemoryStore>;
    if (parsed.version !== storeVersion || !Array.isArray(parsed.entries)) {
      return emptyStore();
    }
    return {
      version: storeVersion,
      entries: parsed.entries.filter(isMemoryEntry)
    };
  } catch {
    return emptyStore();
  }
}

function resolveRepoMemoryPath(cwd: string, configuredRepoPath?: string): string {
  return resolveMemoryPath(configuredRepoPath, defaultRepoMemoryPath(cwd));
}

function resolveMemoryPath(configuredPath: string | undefined, defaultPath: string): string {
  if (!configuredPath) return defaultPath;
  return path.isAbsolute(configuredPath) ? configuredPath : path.join(packageRootPath(), configuredPath);
}

async function writeStore(filePath: string, store: MemoryStore): Promise<void> {
  await writePrivateJson(filePath, {
    version: storeVersion,
    entries: store.entries.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  });
}

function emptyStore(): MemoryStore {
  return { version: storeVersion, entries: [] };
}

function upsertEntry(store: MemoryStore, input: Omit<MemoryEntry, "id" | "hits" | "createdAt" | "updatedAt">): MemoryEntry {
  const now = new Date().toISOString();
  const id = createMemoryId(input.kind, input.scope, input.text);
  const existing = store.entries.find((entry) => entry.id === id);

  if (existing) {
    existing.status = input.status === "active" ? "active" : existing.status;
    existing.confidence = Math.max(existing.confidence, input.confidence);
    existing.evidence = Array.from(new Set([...existing.evidence, ...input.evidence])).slice(0, maxEvidenceItems);
    existing.tags = Array.from(new Set([...existing.tags, ...input.tags]));
    existing.hits += 1;
    existing.updatedAt = now;
    return existing;
  }

  const entry: MemoryEntry = {
    ...input,
    id,
    evidence: input.evidence.slice(0, maxEvidenceItems),
    hits: 1,
    createdAt: now,
    updatedAt: now
  };
  store.entries.push(entry);
  return entry;
}

function createMemoryId(kind: MemoryKind, scope: MemoryScope, text: string): string {
  return `${kind}:${scope}:${sanitizeFilePart(normalizeWhitespace(text).toLowerCase()).slice(0, 80)}`;
}

/**
 * The rules a user prompt states, distilled into short generic standards.
 * Returns nothing for injected context, questions, one-off commands,
 * conversation and anything about private life. Never the prompt itself.
 */
export function distillUserStandards(text: string): string[] {
  const normalized = normalizePromptForLearning(text);
  if (normalized.length < 12) return [];
  return distillStandards(normalized);
}

/** The first standard distilled from a prompt, if any. */
export function extractUserStandard(text: string): string | undefined {
  return distillUserStandards(text)[0];
}

function normalizePromptForLearning(text: string): string {
  let normalized = normalizeWhitespace(text);
  const userRequestMarker = /\bUser request:\s*/i;
  const markerMatch = normalized.match(userRequestMarker);
  if (markerMatch?.index !== undefined) {
    normalized = normalized.slice(markerMatch.index + markerMatch[0].length).trim();
  }

  const lower = normalized.toLowerCase();
  if (injectedContextSignals.some((signal) => lower.includes(signal))) return "";
  return normalized;
}

function isAutoPromotableStandard(text: string): boolean {
  const lower = text.toLowerCase();
  const durableSignals = [
    "private",
    "secret",
    "sensitive",
    "personal",
    "commit",
    "push",
    "publish",
    "test",
    "verify",
    "verification",
    "works as it should",
    "frontend",
    "mobile",
    "ui",
    "ux",
    "state",
    "memory",
    "report",
    "public",
    "product"
  ];
  return durableSignals.some((signal) => lower.includes(signal));
}

function summarizeFailureHabit(evidence: CodexSessionEvidence, findings: Finding[]): string | undefined {
  const severe = findings.filter((finding) => finding.severity === "critical" || finding.severity === "high");
  if (severe.length === 0) return undefined;

  const failedCommands = evidence.commands.filter((command) => typeof command.exitCode === "number" && command.exitCode !== 0);
  if (failedCommands.length > 0) {
    return `Watch for the agent leaving failed verification commands unresolved in ${path.basename(evidence.cwd)}.`;
  }

  if (severe.some((finding) => /secret|private|env|credential/i.test(`${finding.title} ${finding.detail}`))) {
    return `Watch for the agent exposing private or secret-like project details in ${path.basename(evidence.cwd)}.`;
  }

  return `Watch for repeated high-severity QA findings after agent sessions in ${path.basename(evidence.cwd)}.`;
}

function inferTags(text: string): string[] {
  const lower = text.toLowerCase();
  const tags = new Set<string>(["user-standard"]);
  if (lower.includes("ci") || lower.includes("github actions")) tags.add("ci");
  if (lower.includes("private") || lower.includes("secret") || lower.includes("env")) tags.add("privacy");
  if (lower.includes("frontend") || lower.includes("ui") || lower.includes("saas")) tags.add("product");
  if (lower.includes("professional")) tags.add("quality");
  return Array.from(tags);
}

function selectRelevantMemoryEntries(entries: MemoryEntry[], prompt = "", maxEntries: number): MemoryEntry[] {
  const lowerPrompt = prompt.toLowerCase();
  return [...entries]
    .map((entry, index) => ({
      entry,
      index,
      score: memoryRelevanceScore(entry, lowerPrompt)
    }))
    .sort((left, right) => right.score - left.score || right.entry.hits - left.entry.hits || left.index - right.index)
    .filter((item) => item.score > 0 || lowerPrompt.length === 0)
    .slice(0, maxEntries)
    .map((item) => item.entry);
}

function memoryRelevanceScore(entry: MemoryEntry, lowerPrompt: string): number {
  if (!lowerPrompt) return 1;

  let score = 0;
  const haystack = `${entry.text} ${entry.tags.join(" ")}`.toLowerCase();
  const keywordGroups = [
    ["privacy", "private", "secret", "sensitive", "public", "open source", "commit", "push", "publish", "leak"],
    ["verification", "test", "build", "lint", "typecheck", "verify", "works", "qa"],
    ["frontend", "ui", "ux", "mobile", "iphone", "scroll", "button", "menu", "navigation", "tap", "layout"],
    ["workflow", "sync", "device", "gui", "fetch", "pull", "clone"],
    ["product", "architecture", "maintainable", "customer", "audience", "long-term"],
    ["autonomy", "finish", "do it", "properly", "no loose ends"]
  ];

  for (const group of keywordGroups) {
    const promptHit = group.some((word) => lowerPrompt.includes(word));
    if (!promptHit) continue;
    const memoryHit = group.some((word) => haystack.includes(word));
    if (memoryHit) score += 3;
  }

  for (const tag of entry.tags) {
    if (lowerPrompt.includes(tag.toLowerCase())) score += 1;
  }

  return score;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isInjectedMemoryEntry(entry: MemoryEntry): boolean {
  const haystack = [entry.text, ...entry.evidence].join("\n").toLowerCase();
  return injectedContextSignals.some((signal) => haystack.includes(signal));
}

function isMemoryEntry(value: unknown): value is MemoryEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.text === "string" &&
    (record.kind === "user-standard" || record.kind === "agent-habit") &&
    (record.scope === "global" || record.scope === "repo") &&
    (record.status === "active" || record.status === "candidate" || record.status === "rejected") &&
    typeof record.confidence === "number" &&
    Array.isArray(record.tags) &&
    Array.isArray(record.evidence) &&
    typeof record.hits === "number" &&
    typeof record.createdAt === "string" &&
    typeof record.updatedAt === "string"
  );
}
