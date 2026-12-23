import { DEFAULT_CHATGPT_TOKEN_ENV } from "./defaults.ts";
import path from "node:path";
import { qaunxiStateRootPath } from "../paths.ts";
import { securePrivateTree, writePrivateJson } from "../utils/files.ts";

export const CHATGPT_RESET_CREDITS_ENDPOINT = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
export { DEFAULT_CHATGPT_TOKEN_ENV } from "./defaults.ts";

export interface ResetCreditSnapshot {
  status?: string;
  resetType?: string;
  grantedAt?: string;
  expiresAt?: string;
  redeemedAt?: string | null;
  expiresInHours?: number;
  expiresInDays?: number;
  expiresInLabel?: string;
}

export interface ResetCreditsSnapshot {
  fetchedAt: string;
  endpoint: string;
  availableCount: number;
  credits: ResetCreditSnapshot[];
}

export interface ResetCreditsResult {
  snapshot: ResetCreditsSnapshot;
  savedPath?: string;
  latestPath?: string;
}

export interface FetchResetCreditsOptions {
  token?: string;
  tokenEnv?: string;
  endpoint?: string;
  outDir?: string;
  save?: boolean;
  now?: Date;
  fetchFn?: FetchLike;
}

type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<FetchLikeResponse>;

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}

export async function fetchResetCredits(options: FetchResetCreditsOptions = {}): Promise<ResetCreditsResult> {
  const tokenEnv = options.tokenEnv ?? DEFAULT_CHATGPT_TOKEN_ENV;
  const token = options.token ?? process.env[tokenEnv];
  if (!token) {
    throw new Error(`Missing ChatGPT bearer token. Set ${tokenEnv} and rerun this command.`);
  }

  const endpoint = options.endpoint ?? CHATGPT_RESET_CREDITS_ENDPOINT;
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(endpoint, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(`ChatGPT reset-credit request failed with HTTP ${response.status} ${response.statusText}`);
  }

  const parsed = await response.json();
  const snapshot = normalizeResetCredits(parsed, {
    endpoint,
    now: options.now ?? new Date()
  });

  if (options.save === false) {
    return { snapshot };
  }

  const outDir = path.resolve(options.outDir ?? defaultResetCreditsDir());
  await securePrivateTree(outDir);
  const stamp = snapshot.fetchedAt.replace(/[:.]/g, "-");
  const savedPath = path.join(outDir, `${stamp}.json`);
  const latestPath = path.join(outDir, "latest.json");
  await writePrivateJson(savedPath, snapshot);
  await writePrivateJson(latestPath, snapshot);
  return { snapshot, savedPath, latestPath };
}

export function normalizeResetCredits(
  value: unknown,
  options: { endpoint?: string; now?: Date } = {}
): ResetCreditsSnapshot {
  const record = isRecord(value) ? value : {};
  const now = options.now ?? new Date();
  const credits = Array.isArray(record.credits) ? record.credits : [];
  return {
    fetchedAt: now.toISOString(),
    endpoint: options.endpoint ?? CHATGPT_RESET_CREDITS_ENDPOINT,
    availableCount: numberValue(record.available_count) ?? credits.filter(isAvailableCredit).length,
    credits: credits.map((credit) => normalizeCredit(credit, now))
  };
}

export function defaultResetCreditsDir(): string {
  return path.join(qaunxiStateRootPath(), "codex", "reset-credits");
}

function normalizeCredit(value: unknown, now: Date): ResetCreditSnapshot {
  const record = isRecord(value) ? value : {};
  const expiresAt = stringValue(record.expires_at);
  const remaining = expiresAt ? remainingTime(expiresAt, now) : undefined;
  return {
    status: stringValue(record.status),
    resetType: stringValue(record.reset_type),
    grantedAt: stringValue(record.granted_at),
    expiresAt,
    redeemedAt: stringValue(record.redeemed_at) ?? null,
    expiresInHours: remaining?.hours,
    expiresInDays: remaining?.days,
    expiresInLabel: remaining?.label
  };
}

function remainingTime(expiresAt: string, now: Date): { hours: number; days: number; label: string } | undefined {
  const expires = new Date(expiresAt);
  const expiresMs = expires.getTime();
  if (!Number.isFinite(expiresMs)) return undefined;

  const diffMs = expiresMs - now.getTime();
  const absHours = Math.abs(diffMs) / 3_600_000;
  const hours = round2(diffMs / 3_600_000);
  const days = round2(diffMs / 86_400_000);
  const wholeDays = Math.floor(absHours / 24);
  const wholeHours = Math.floor(absHours % 24);
  const parts = [
    wholeDays > 0 ? `${wholeDays}d` : undefined,
    wholeHours > 0 || wholeDays === 0 ? `${wholeHours}h` : undefined
  ].filter(Boolean);
  const label = diffMs >= 0 ? `in ${parts.join(" ")}` : `${parts.join(" ")} ago`;
  return { hours, days, label };
}

function isAvailableCredit(value: unknown): boolean {
  return isRecord(value) && value.status === "available";
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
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
