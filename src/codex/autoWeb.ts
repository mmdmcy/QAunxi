import fs from "node:fs/promises";
import path from "node:path";

export interface AutoWebDetection {
  url?: string;
  framework?: string;
  packagePath?: string;
  reason: string;
}

export interface DetectAutoWebOptions {
  cwd: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
}

type FetchLike = (
  url: string,
  init?: {
    method?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  status: number;
  headers: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}>;

interface PackageCandidate {
  packagePath: string;
  dir: string;
  framework: string;
  ports: number[];
}

const skippedDirs = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".qaunxi",
  ".codex",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out"
]);

export async function detectAutoWebTarget(options: DetectAutoWebOptions): Promise<AutoWebDetection> {
  const cwd = path.resolve(options.cwd);
  const timeoutMs = options.timeoutMs ?? 600;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch as FetchLike | undefined;

  const explicitUrl = normalizeUrl(options.env?.QAUNXI_AUTO_WEB_URL ?? options.env?.QAUNXI_WEB_URL);
  if (explicitUrl) {
    if (!fetchImpl || await isLikelyHtmlApp(explicitUrl, fetchImpl, timeoutMs)) {
      return {
        url: explicitUrl,
        reason: "using QAUNXI_AUTO_WEB_URL/QAUNXI_WEB_URL override"
      };
    }
    return {
      reason: `configured auto-web URL did not respond like a running HTML app: ${explicitUrl}`
    };
  }

  if (!fetchImpl) {
    return { reason: "fetch is not available for local dev-server probing" };
  }

  const candidates = await findPackageCandidates(cwd);
  if (candidates.length === 0) {
    return { reason: "no recognized frontend package was found" };
  }

  for (const candidate of candidates) {
    for (const port of candidate.ports) {
      for (const host of ["localhost", "127.0.0.1"]) {
        const url = `http://${host}:${port}`;
        if (await isLikelyHtmlApp(url, fetchImpl, timeoutMs)) {
          return {
            url,
            framework: candidate.framework,
            packagePath: candidate.packagePath,
            reason: `detected running ${candidate.framework} dev server`
          };
        }
      }
    }
  }

  const frameworks = Array.from(new Set(candidates.map((candidate) => candidate.framework))).join(", ");
  const ports = Array.from(new Set(candidates.flatMap((candidate) => candidate.ports))).join(", ");
  return {
    reason: `recognized frontend package (${frameworks}) but no running HTML app responded on candidate ports: ${ports}`
  };
}

async function findPackageCandidates(cwd: string): Promise<PackageCandidate[]> {
  const packagePaths = await findPackageJsonFiles(cwd);
  const candidates: PackageCandidate[] = [];

  for (const packagePath of packagePaths) {
    const parsed = await readPackageJson(packagePath);
    if (!parsed) continue;
    const detected = detectFramework(parsed);
    if (!detected) continue;
    candidates.push({
      packagePath,
      dir: path.dirname(packagePath),
      ...detected
    });
  }

  return candidates;
}

async function findPackageJsonFiles(cwd: string): Promise<string[]> {
  const results: string[] = [];
  await walkPackages(cwd, 0, results);
  return results.sort((a, b) => scorePackagePath(cwd, a) - scorePackagePath(cwd, b));
}

async function walkPackages(dir: string, depth: number, results: string[]): Promise<void> {
  if (depth > 3 || results.length >= 40) return;

  let entries: Array<{
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  if (entries.some((entry) => entry.isFile() && entry.name === "package.json")) {
    results.push(path.join(dir, "package.json"));
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || skippedDirs.has(entry.name)) continue;
    await walkPackages(path.join(dir, entry.name), depth + 1, results);
  }
}

function scorePackagePath(cwd: string, packagePath: string): number {
  const relative = path.relative(cwd, packagePath);
  const depth = relative.split(path.sep).length;
  const preferred = /^(?:package\.json|apps[/\\]|packages[/\\]|frontend[/\\]|web[/\\]|client[/\\]|app[/\\])/.test(relative) ? 0 : 10;
  return preferred + depth;
}

async function readPackageJson(packagePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(packagePath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function detectFramework(pkg: Record<string, unknown>): { framework: string; ports: number[] } | undefined {
  const scripts = isRecord(pkg.scripts) ? Object.values(pkg.scripts).filter((value): value is string => typeof value === "string") : [];
  const scriptText = scripts.join("\n");
  const deps = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const values = isRecord(pkg[field]) ? Object.keys(pkg[field]) : [];
    for (const value of values) deps.add(value);
  }

  const scriptPorts = extractPorts(scriptText);
  const detectors: Array<[string, boolean, number[]]> = [
    ["Next.js", deps.has("next") || /\bnext\s+dev\b/.test(scriptText), [3000, 3001]],
    ["Vite", deps.has("vite") || /\bvite(?:\s|$)/.test(scriptText), [5173, 5174, 4173]],
    ["Astro", deps.has("astro") || /\bastro\s+dev\b/.test(scriptText), [4321, 4322]],
    ["SvelteKit", deps.has("@sveltejs/kit") || /\bsvelte-kit\s+dev\b/.test(scriptText), [5173, 5174]],
    ["Nuxt", deps.has("nuxt") || /\bnuxt\s+dev\b|\bnuxi\s+dev\b/.test(scriptText), [3000, 3001]],
    ["Remix", deps.has("@remix-run/dev") || /\bremix\s+dev\b/.test(scriptText), [3000, 5173]],
    ["Create React App", deps.has("react-scripts") || /\breact-scripts\s+start\b/.test(scriptText), [3000]],
    ["Angular", deps.has("@angular/cli") || /\bng\s+serve\b/.test(scriptText), [4200]],
    ["Vue CLI", deps.has("@vue/cli-service") || /\bvue-cli-service\s+serve\b/.test(scriptText), [8080]],
    ["Parcel", deps.has("parcel") || /\bparcel\b/.test(scriptText), [1234]]
  ];

  for (const [framework, matched, ports] of detectors) {
    if (matched) {
      return {
        framework,
        ports: uniquePorts([...scriptPorts, ...ports])
      };
    }
  }

  return undefined;
}

function extractPorts(scriptText: string): number[] {
  const ports: number[] = [];
  const patterns = [
    /\b(?:PORT|VITE_PORT|NEXT_PORT|NUXT_PORT|ASTRO_PORT)\s*=\s*(\d{2,5})\b/g,
    /(?:^|\s)(?:--port|-p)\s+(\d{2,5})\b/g,
    /(?:^|\s)(?:--port=|-p=)(\d{2,5})\b/g
  ];

  for (const pattern of patterns) {
    for (const match of scriptText.matchAll(pattern)) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.push(port);
    }
  }

  return uniquePorts(ports);
}

function uniquePorts(ports: number[]): number[] {
  return Array.from(new Set(ports)).filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

async function isLikelyHtmlApp(url: string, fetchImpl: FetchLike, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: controller.signal
    });
    if (response.status < 200 || response.status >= 400) return false;
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text().catch(() => "");
    if (/html/i.test(contentType)) return true;
    return /<!doctype html|<html\b|<div id=["'](?:root|app|__next|svelte)/i.test(text.slice(0, 4096));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
