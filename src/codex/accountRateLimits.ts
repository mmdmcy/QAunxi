import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { qaunxiStateRootPath } from "../paths.ts";
import { securePrivateTree, writePrivateJson } from "../utils/files.ts";

export const DEFAULT_CODEX_COMMAND = "codex";
export const CODEX_APP_SERVER_RATE_LIMITS_METHOD = "account/rateLimits/read";
export const CODEX_APP_SERVER_RESET_CREDITS_SOURCE = "codex-app-server";

export interface AccountRateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: string;
}

export interface AccountRateLimitBucket {
  limitId?: string;
  limitName?: string;
  primary?: AccountRateLimitWindow;
  secondary?: AccountRateLimitWindow | null;
  rateLimitReachedType?: string | null;
}

export interface AccountResetCreditSnapshot {
  status: "available" | "redeeming" | "redeemed" | "unknown";
  resetType?: string;
  grantedAt?: string;
  expiresAt?: string;
  title?: string;
}

export interface AccountRateLimitsSnapshot {
  fetchedAt: string;
  source: typeof CODEX_APP_SERVER_RESET_CREDITS_SOURCE;
  availableCount: number | null;
  credits: AccountResetCreditSnapshot[];
  rateLimits: Record<string, AccountRateLimitBucket>;
}

export interface ReadAccountRateLimitsOptions {
  command?: string;
  now?: Date;
  timeoutMs?: number;
  outDir?: string;
  save?: boolean;
  spawnFn?: typeof spawn;
}

export interface ReadAccountRateLimitsResult {
  snapshot: AccountRateLimitsSnapshot;
  savedPath?: string;
  latestPath?: string;
}

export async function readAccountRateLimits(options: ReadAccountRateLimitsOptions = {}): Promise<ReadAccountRateLimitsResult> {
  const snapshot = await readViaAppServer(options);
  if (options.save === false) return { snapshot };

  const outDir = path.resolve(options.outDir ?? defaultAccountRateLimitsDir());
  await securePrivateTree(outDir);
  const stamp = snapshot.fetchedAt.replace(/[:.]/g, "-");
  const savedPath = path.join(outDir, `account-${stamp}.json`);
  const latestPath = path.join(outDir, "account-latest.json");
  await writePrivateJson(savedPath, snapshot);
  await writePrivateJson(latestPath, snapshot);
  return { snapshot, savedPath, latestPath };
}

export function defaultAccountRateLimitsDir(): string {
  return path.join(qaunxiStateRootPath(), "codex", "reset-credits");
}

export function normalizeAccountRateLimits(value: unknown, now = new Date()): AccountRateLimitsSnapshot {
  const record = isRecord(value) ? value : {};
  const resetCredits = isRecord(record.rateLimitResetCredits) ? record.rateLimitResetCredits : undefined;
  const rawCredits = resetCredits && Array.isArray(resetCredits.credits) ? resetCredits.credits : [];
  const rateLimits: Record<string, AccountRateLimitBucket> = {};
  const rawByLimitId = isRecord(record.rateLimitsByLimitId) ? record.rateLimitsByLimitId : undefined;
  if (rawByLimitId) {
    for (const [limitId, bucket] of Object.entries(rawByLimitId)) {
      rateLimits[limitId] = normalizeBucket(bucket);
    }
  }
  if (isRecord(record.rateLimits)) {
    const limitId = stringValue(record.rateLimits.limitId) ?? "default";
    if (!rateLimits[limitId]) rateLimits[limitId] = normalizeBucket(record.rateLimits);
  }

  return {
    fetchedAt: now.toISOString(),
    source: CODEX_APP_SERVER_RESET_CREDITS_SOURCE,
    availableCount: resetCredits ? numberValue(resetCredits.availableCount) ?? 0 : null,
    credits: rawCredits.map((credit) => normalizeCredit(credit)).filter(isPresent),
    rateLimits
  };
}

async function readViaAppServer(options: ReadAccountRateLimitsOptions): Promise<AccountRateLimitsSnapshot> {
  const command = options.command ?? process.env.CODEX_BIN ?? DEFAULT_CODEX_COMMAND;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const spawnFn = options.spawnFn ?? spawn;

  const response = await new Promise<unknown>((resolve, reject) => {
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcessWithoutNullStreams;

    const finish = (callback: () => void): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      callback();
    };

    try {
      child = spawnFn(command, ["app-server", "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      reject(new Error(`Could not start Codex app-server: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }

    if (!child.stdin || !child.stdout) {
      finish(() => reject(new Error("Codex app-server did not expose stdio pipes.")));
      return;
    }

    const output = readline.createInterface({ input: child.stdout });
    const close = (): void => {
      output.close();
      if (!child.killed) child.kill();
    };
    const fail = (message: string): void => finish(() => {
      close();
      reject(new Error(message));
    });

    output.on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line) as unknown;
      } catch {
        return;
      }
      if (!isRecord(message) || message.id !== 2) return;
      if (isRecord(message.error)) {
        const detail = stringValue(message.error.message) ?? "unknown app-server error";
        fail(`Codex account rate-limit read failed: ${detail}`);
        return;
      }
      finish(() => {
        close();
        resolve(message.result);
      });
    });
    child.once("error", (error) => fail(`Codex app-server failed: ${error.message}`));
    child.once("close", (code) => {
      if (!finished) fail(`Codex app-server exited before returning account rate limits${code === null ? "" : ` (code ${code})`}.`);
    });
    timer = setTimeout(() => fail(`Codex app-server rate-limit read timed out after ${timeoutMs} ms.`), timeoutMs);

    const clientInfo = {
      name: "qaunxi-readonly",
      title: "QAunxi read-only account observer",
      version: "0.1.0"
    };
    child.stdin.write(`${JSON.stringify({ method: "initialize", id: 1, params: { clientInfo, capabilities: { experimentalApi: true } } })}\n`);
    child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ method: CODEX_APP_SERVER_RATE_LIMITS_METHOD, id: 2 })}\n`);
  });

  return normalizeAccountRateLimits(response, options.now ?? new Date());
}

function normalizeBucket(value: unknown): AccountRateLimitBucket {
  const record = isRecord(value) ? value : {};
  return {
    limitId: stringValue(record.limitId),
    limitName: stringValue(record.limitName),
    primary: normalizeWindow(record.primary),
    secondary: record.secondary === null ? null : normalizeWindow(record.secondary),
    rateLimitReachedType: stringValue(record.rateLimitReachedType) ?? null
  };
}

function normalizeWindow(value: unknown): AccountRateLimitWindow | undefined {
  if (!isRecord(value)) return undefined;
  return {
    usedPercent: numberValue(value.usedPercent),
    windowDurationMins: numberValue(value.windowDurationMins),
    resetsAt: unixSecondsToIso(value.resetsAt)
  };
}

function normalizeCredit(value: unknown): AccountResetCreditSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const status = value.status === "available" || value.status === "redeeming" || value.status === "redeemed"
    ? value.status
    : "unknown";
  return {
    status,
    resetType: stringValue(value.resetType),
    grantedAt: unixSecondsToIso(value.grantedAt),
    expiresAt: unixSecondsToIso(value.expiresAt),
    title: stringValue(value.title)
  };
}

function unixSecondsToIso(value: unknown): string | undefined {
  const seconds = numberValue(value);
  if (seconds === undefined) return undefined;
  const date = new Date(seconds * 1_000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresent<T>(value: T | undefined): value is T {
  return value !== undefined;
}
