import { fileURLToPath } from "node:url";
import path from "node:path";
import type { CodexCommandEvent } from "../core/types.ts";
import { commandSample, isRecord, redact } from "./sessionShared.ts";

// Unified exec emits the actual shell invocation separately from the tool
// wrapper. Only the event envelope supplies its status and working directory.
export function completedCommand(item: unknown, completedAt?: string): CodexCommandEvent | undefined {
  if (!isRecord(item) || item.type !== "CommandExecution" || !completedAt ||
      !["completed", "failed"].includes(String(item.status)) || typeof item.exit_code !== "number" ||
      (item.status === "completed") !== (item.exit_code === 0) ||
      typeof item.cwd !== "string" || !Array.isArray(item.command)) return;
  const [shell, flag, script] = item.command;
  if (item.command.length !== 3 || typeof shell !== "string" || !/^(?:ba|z|da)?sh$/.test(path.basename(shell)) ||
      !["-lc", "-c"].includes(flag) || typeof script !== "string") return;
  let cwd = item.cwd;
  if (cwd.startsWith("file://")) {
    try { cwd = fileURLToPath(cwd); } catch { return; }
  }
  if (!path.isAbsolute(cwd)) return;
  const duration = item.duration;
  const end = Date.parse(completedAt);
  if (!Number.isFinite(end) || !isRecord(duration) || typeof duration.secs !== "number" ||
      typeof duration.nanos !== "number" || duration.secs < 0 || duration.nanos < 0 || duration.nanos >= 1e9) return;
  const start = new Date(end - Math.ceil(duration.secs * 1000 + duration.nanos / 1e6));
  if (!Number.isFinite(start.getTime())) return;
  return { timestamp: start.toISOString(), completedAt, cwd, command: redact(script)!, status: String(item.status),
    exitCode: item.exit_code, outputSample: typeof item.aggregated_output === "string" ? commandSample(item.aggregated_output) : undefined };
}
