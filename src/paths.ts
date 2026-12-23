import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeFilePart } from "./utils/files.ts";

export function packageRootPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

// QAunxi's own state (reports, memory, Codex history): `.qaunxi` in the
// package, or the folder QAUNXI_STATE_DIR names. Tests point it at a folder
// of their own, so they never share the one the real hook runs write into.
export function qaunxiStateRootPath(): string {
  const configured = process.env.QAUNXI_STATE_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(packageRootPath(), ".qaunxi");
}

export function defaultRunOutputDir(): string {
  return path.join(qaunxiStateRootPath(), "runs");
}

export function defaultGlobalMemoryPath(): string {
  return path.join(qaunxiStateRootPath(), "memory", "global.json");
}

export function defaultRepoMemoryPath(cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  const repoKey = `${sanitizeFilePart(path.basename(resolvedCwd))}-${hashPath(resolvedCwd)}`;
  return path.join(qaunxiStateRootPath(), "memory", "repos", `${repoKey}.json`);
}

function hashPath(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}
