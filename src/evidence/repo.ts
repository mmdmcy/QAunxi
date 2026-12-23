import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { RepoEvidence, RepoFileExcerpt, RepoTargetConfig } from "../core/types.ts";

const execFileAsync = promisify(execFile);

const ignoredDirs = [".git", "node_modules", "dist", ".qaunxi", "coverage"];
const reviewExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md"]);
const preferredFiles = new Set(["README.md", "package.json", "qaunxi.config.example.json"]);
const maxDiffChars = 40_000;
const maxFileChars = 6_000;
const maxTotalExcerptChars = 60_000;
const maxExcerptFiles = 24;

export async function captureRepoTarget(target: RepoTargetConfig): Promise<RepoEvidence> {
  const started = Date.now();
  const rootPath = path.resolve(target.path);
  const gitAvailable = await isGitRepo(rootPath);
  const status = gitAvailable ? await gitOutput(rootPath, ["status", "--short"]) : "";
  const aheadOfUpstream = gitAvailable ? await commitsAheadOfUpstream(rootPath) : undefined;
  const oldestUnpushedAt = aheadOfUpstream ? await oldestUnpushedCommitTime(rootPath) : undefined;
  const unstagedDiff = gitAvailable ? await gitOutput(rootPath, ["diff", "--", "."]) : "";
  const stagedDiff = gitAvailable ? await gitOutput(rootPath, ["diff", "--cached", "--", "."]) : "";
  const diff = truncateText([stagedDiff, unstagedDiff].filter(Boolean).join("\n"), maxDiffChars);
  const sourceEvidence = await collectExcerpts(rootPath);

  return {
    targetId: target.id,
    rootPath,
    gitAvailable,
    aheadOfUpstream,
    oldestUnpushedAt,
    status: truncateText(status, 12_000),
    diff,
    excerpts: sourceEvidence.excerpts,
    truncated:
      diff.length >= maxDiffChars ||
      sourceEvidence.truncated ||
      sourceEvidence.excerpts.some((excerpt) => excerpt.truncated),
    ignoredDirs,
    durationMs: Date.now() - started
  };
}

async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    await gitOutput(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

async function commitsAheadOfUpstream(cwd: string): Promise<number | undefined> {
  try {
    const count = Number((await gitOutput(cwd, ["rev-list", "--count", "@{upstream}..HEAD"])).trim());
    return Number.isInteger(count) ? count : undefined;
  } catch {
    return undefined;
  }
}

async function oldestUnpushedCommitTime(cwd: string): Promise<string | undefined> {
  try {
    return (await gitOutput(cwd, ["log", "--format=%cI", "@{upstream}..HEAD"])).trim().split("\n").at(-1) || undefined;
  } catch {
    return undefined;
  }
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 1024 * 1024 * 10
  });
  return stdout;
}

async function collectExcerpts(rootPath: string): Promise<{ excerpts: RepoFileExcerpt[]; truncated: boolean }> {
  const files = await listReviewFiles(rootPath);
  const excerpts: RepoFileExcerpt[] = [];
  let totalChars = 0;

  for (const filePath of files) {
    if (excerpts.length >= maxExcerptFiles || totalChars >= maxTotalExcerptChars) break;

    const absolutePath = path.join(rootPath, filePath);
    const content = await readTextFile(absolutePath);
    if (content === undefined) continue;

    const remainingChars = maxTotalExcerptChars - totalChars;
    const limit = Math.min(maxFileChars, remainingChars);
    const excerpt = truncateText(content, limit);
    excerpts.push({
      path: filePath,
      content: excerpt,
      truncated: content.length > excerpt.length
    });
    totalChars += excerpt.length;
  }

  return {
    excerpts,
    truncated: files.length > excerpts.length || totalChars >= maxTotalExcerptChars
  };
}

async function listReviewFiles(rootPath: string): Promise<string[]> {
  const files: string[] = [];
  await walk(rootPath, rootPath, files);
  return files.sort(compareReviewPaths);
}

async function walk(rootPath: string, dirPath: string, files: string[]): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const absolutePath = path.join(dirPath, entry.name);
    const relativePath = path.relative(rootPath, absolutePath).split(path.sep).join("/");

    if (entry.isDirectory()) {
      if (!ignoredDirs.includes(entry.name)) {
        await walk(rootPath, absolutePath, files);
      }
      continue;
    }

    if (entry.isFile() && shouldReviewFile(entry.name)) {
      files.push(relativePath);
    }
  }
}

function shouldReviewFile(fileName: string): boolean {
  return preferredFiles.has(fileName) || reviewExtensions.has(path.extname(fileName));
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function compareReviewPaths(left: string, right: string): number {
  const leftScore = reviewPathScore(left);
  const rightScore = reviewPathScore(right);
  return leftScore === rightScore ? left.localeCompare(right) : leftScore - rightScore;
}

function reviewPathScore(filePath: string): number {
  const fileName = path.basename(filePath);
  if (preferredFiles.has(fileName)) return 0;
  if (filePath.startsWith("src/")) return 1;
  if (filePath.startsWith("docs/")) return 2;
  if (filePath.startsWith("scripts/")) return 3;
  return 4;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 40))}\n[truncated to ${maxChars} characters]`;
}
