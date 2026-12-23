import fs from "node:fs/promises";
import path from "node:path";
import { qaunxiStateRootPath } from "../paths.ts";
import { ensurePrivateDir, writePrivateJson } from "../utils/files.ts";
import type { SocialPlatform } from "./historyAnalysis.ts";

export type { SocialPlatform } from "./historyAnalysis.ts";

export type SocialWorkflowStatus = "draft" | "planned" | "posted" | "skipped";

export interface SocialPostRecord {
  id: string;
  date: string;
  title: string;
  topics: string[];
  repositories: string[];
  platforms: Record<SocialPlatform, string>;
  characterCounts: Record<SocialPlatform, number>;
  visualCandidates: string[];
  quality?: {
    score?: number;
    label?: string;
    frustrated?: boolean;
    frustrationScore?: number;
    mistakeScore?: number;
    unresolvedFailedVerificationCount?: number;
  };
}

export interface ManagedSocialPost extends SocialPostRecord {
  status: SocialWorkflowStatus;
  platformStatus?: PlatformStatusEntry;
}

export interface PlatformStatusEntry {
  status: SocialWorkflowStatus;
  url?: string;
  note?: string;
  updatedAt: string;
}

export interface SocialPostListOptions {
  cataloguePath?: string;
  statusPath?: string;
  date?: string;
  status?: SocialWorkflowStatus;
  platform?: SocialPlatform;
  limit?: number;
}

export interface SocialPostShowOptions {
  cataloguePath?: string;
  statusPath?: string;
  platform?: SocialPlatform;
}

export interface UpdateSocialPostStatusOptions {
  cataloguePath?: string;
  statusPath?: string;
  platform?: SocialPlatform;
  status: SocialWorkflowStatus;
  url?: string;
  note?: string;
  now?: Date;
}

interface SocialCatalogueFile {
  generatedAt?: string;
  posts: SocialPostRecord[];
}

interface SocialStatusFile {
  updatedAt: string;
  posts: Record<string, { platforms: Partial<Record<SocialPlatform, PlatformStatusEntry>> }>;
}

export async function listSocialPosts(options: SocialPostListOptions = {}): Promise<ManagedSocialPost[]> {
  const platform = options.platform ?? "x";
  const catalogue = await readSocialCatalogue(options.cataloguePath);
  const statuses = await readSocialStatus(options.statusPath);
  const posts = catalogue.posts
    .map((post) => mergeStatus(post, statuses, platform))
    .filter((post) => !options.date || post.date === options.date)
    .filter((post) => !options.status || post.status === options.status)
    .sort((left, right) => right.date.localeCompare(left.date) || left.id.localeCompare(right.id));
  return typeof options.limit === "number" ? posts.slice(0, options.limit) : posts;
}

export async function getSocialPost(id: string, options: SocialPostShowOptions = {}): Promise<ManagedSocialPost> {
  const platform = options.platform ?? "x";
  const catalogue = await readSocialCatalogue(options.cataloguePath);
  const statuses = await readSocialStatus(options.statusPath);
  const post = catalogue.posts.find((item) => item.id === id);
  if (!post) {
    throw new Error(`Social post not found: ${id}. Run \`qaunxi codex socials list\` to see available IDs.`);
  }
  return mergeStatus(post, statuses, platform);
}

export async function updateSocialPostStatus(
  id: string,
  options: UpdateSocialPostStatusOptions
): Promise<{ post: ManagedSocialPost; statusPath: string }> {
  const platform = options.platform ?? "x";
  await getSocialPost(id, options);
  const statusPath = path.resolve(options.statusPath ?? defaultSocialStatusPath());
  const statusFile = await readSocialStatus(statusPath);
  const now = (options.now ?? new Date()).toISOString();
  const existing = statusFile.posts[id] ?? { platforms: {} };
  existing.platforms[platform] = {
    status: options.status,
    url: options.url,
    note: options.note,
    updatedAt: now
  };
  statusFile.posts[id] = existing;
  statusFile.updatedAt = now;
  await writePrivateJson(statusPath, statusFile);
  return {
    post: await getSocialPost(id, { cataloguePath: options.cataloguePath, statusPath, platform }),
    statusPath
  };
}

export function defaultSocialCataloguePath(): string {
  return path.join(qaunxiStateRootPath(), "codex", "history", "social-catalogue.json");
}

export function defaultSocialStatusPath(): string {
  return path.join(qaunxiStateRootPath(), "codex", "social-post-status.json");
}

export function parseSocialPlatform(value?: string): SocialPlatform {
  if (!value || value === "x") return "x";
  if (value === "generic" || value === "linkedin" || value === "mastodon") return value;
  throw new Error(`Invalid social platform: ${value}. Expected generic, x, linkedin, or mastodon.`);
}

export function parseSocialWorkflowStatus(value?: string): SocialWorkflowStatus {
  if (value === "draft" || value === "planned" || value === "posted" || value === "skipped") return value;
  throw new Error(`Invalid social status: ${value}. Expected draft, planned, posted, or skipped.`);
}

async function readSocialCatalogue(cataloguePath?: string): Promise<SocialCatalogueFile> {
  const resolved = path.resolve(cataloguePath ?? defaultSocialCataloguePath());
  const parsed = await readJson(resolved);
  if (!isRecord(parsed) || !Array.isArray(parsed.posts)) {
    throw new Error(`Social catalogue not found or invalid: ${resolved}. Run \`qaunxi codex history analyze\` first.`);
  }
  return {
    generatedAt: stringValue(parsed.generatedAt),
    posts: parsed.posts.map(normalizeSocialPost).filter(isPresent)
  };
}

async function readSocialStatus(statusPath?: string): Promise<SocialStatusFile> {
  const resolved = path.resolve(statusPath ?? defaultSocialStatusPath());
  const parsed = await readJson(resolved);
  if (!isRecord(parsed)) {
    await ensurePrivateDir(path.dirname(resolved));
    return { updatedAt: new Date(0).toISOString(), posts: {} };
  }
  return {
    updatedAt: stringValue(parsed.updatedAt) ?? new Date(0).toISOString(),
    posts: normalizeStatusPosts(parsed.posts)
  };
}

function mergeStatus(post: SocialPostRecord, statuses: SocialStatusFile, platform: SocialPlatform): ManagedSocialPost {
  const platformStatus = statuses.posts[post.id]?.platforms[platform];
  return {
    ...post,
    status: platformStatus?.status ?? "draft",
    platformStatus
  };
}

function normalizeSocialPost(value: unknown): SocialPostRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = stringValue(value.id);
  const date = stringValue(value.date);
  const title = stringValue(value.title);
  if (!id || !date || !title) return undefined;
  const platforms = normalizePlatforms(value.platforms);
  if (!platforms) return undefined;
  return {
    id,
    date,
    title,
    topics: stringArray(value.topics),
    repositories: stringArray(value.repositories),
    platforms,
    characterCounts: normalizeCharacterCounts(value.characterCounts, platforms),
    visualCandidates: stringArray(value.visualCandidates),
    quality: isRecord(value.quality)
      ? {
          score: numberValue(value.quality.score),
          label: stringValue(value.quality.label),
          frustrated: booleanValue(value.quality.frustrated),
          frustrationScore: numberValue(value.quality.frustrationScore),
          mistakeScore: numberValue(value.quality.mistakeScore),
          unresolvedFailedVerificationCount: numberValue(value.quality.unresolvedFailedVerificationCount)
        }
      : undefined
  };
}

function normalizePlatforms(value: unknown): Record<SocialPlatform, string> | undefined {
  if (!isRecord(value)) return undefined;
  const generic = stringValue(value.generic);
  const x = stringValue(value.x);
  const linkedin = stringValue(value.linkedin);
  const mastodon = stringValue(value.mastodon);
  if (!generic || !x || !linkedin || !mastodon) return undefined;
  return { generic, x, linkedin, mastodon };
}

function normalizeCharacterCounts(value: unknown, platforms: Record<SocialPlatform, string>): Record<SocialPlatform, number> {
  const record = isRecord(value) ? value : {};
  return {
    generic: numberValue(record.generic) ?? platforms.generic.length,
    x: numberValue(record.x) ?? platforms.x.length,
    linkedin: numberValue(record.linkedin) ?? platforms.linkedin.length,
    mastodon: numberValue(record.mastodon) ?? platforms.mastodon.length
  };
}

function normalizeStatusPosts(value: unknown): SocialStatusFile["posts"] {
  if (!isRecord(value)) return {};
  const posts: SocialStatusFile["posts"] = {};
  for (const [id, rawEntry] of Object.entries(value)) {
    if (!isRecord(rawEntry) || !isRecord(rawEntry.platforms)) continue;
    const platforms: Partial<Record<SocialPlatform, PlatformStatusEntry>> = {};
    for (const platform of ["generic", "x", "linkedin", "mastodon"] as SocialPlatform[]) {
      const entry = normalizePlatformStatus(rawEntry.platforms[platform]);
      if (entry) platforms[platform] = entry;
    }
    posts[id] = { platforms };
  }
  return posts;
}

function normalizePlatformStatus(value: unknown): PlatformStatusEntry | undefined {
  if (!isRecord(value)) return undefined;
  const status = value.status === "draft" || value.status === "planned" || value.status === "posted" || value.status === "skipped"
    ? value.status
    : undefined;
  const updatedAt = stringValue(value.updatedAt);
  if (!status || !updatedAt) return undefined;
  return {
    status,
    url: stringValue(value.url),
    note: stringValue(value.note),
    updatedAt
  };
}

async function readJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isPresent<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
