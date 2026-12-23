import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodexCommandEvent, CodexSessionEvidence } from "../core/types.ts";
import { withoutHeredocBodies } from "../evidence/sessionShared.ts";
import { splitShellSteps } from "./shellSteps.ts";

// A read-only device review may keep its harness outside the launch repo.
// Require the same subject in both messages and an existing, non-Git QA folder.
function evidenceDir(dir: string, request: Set<string>, reply: Set<string>): boolean {
  const name = path.basename(dir).toLowerCase().match(/^([a-z][\w-]{2,})[-_]qa$/)?.[1];
  if (!name || !request.has(name) || !reply.has(name)) return false;
  try {
    if (fs.realpathSync(dir) !== dir || !fs.statSync(dir).isDirectory()) return false;
    for (;;) {
      try { fs.lstatSync(path.join(dir, ".git")); return false; }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false; }
      if (dir === path.dirname(dir)) return true;
      dir = path.dirname(dir);
    }
  } catch { return false; }
}

export function scenarioRuns(session: CodexSessionEvidence, start: number) {
  const words = (s = "") => new Set(s.toLowerCase().match(/[a-z][\w-]+/g));
  const request = words(session.userPrompts.at(-1)?.text);
  const reply = words(session.assistantMessages.at(-1)?.text);
  const runs = new Map<number, CodexCommandEvent>();
  const summaries: CodexCommandEvent[] = [];
  const dirs = new Set<string>();
  session.commands.forEach((source, index) => {
    if (!(Date.parse(source.timestamp ?? "") >= start) || source.exitCode === undefined ||
        !/\bverify(?:-results)?\.py\b/.test(source.command)) return;
    const parts = splitShellSteps(withoutHeredocBodies(source.command));
    const strict = /^set -e[Cuo]*(?: pipefail)?$/.test(parts[0]?.text.trim());
    let cwd = path.resolve(session.cwd, source.cwd ?? ".");
    for (const [i, part] of parts.entries()) {
      const step = part.text.trim();
      if (part.after && ![";", "\n", "&&"].includes(part.after)) return;
      if (!i && strict) continue;
      // Setup can create fixtures. Arbitrary output-producing prefixes
      // could supply the PASS lines themselves.
      if (/^(?:umask [0-7]+|mkdir (?:\$HOME)?[\w./-]+|cat\s*>\s*[\w.-]+\s*<<\w+)$/.test(step)) continue;
      if (/^cd\b/.test(step)) {
        const dir = step.match(/^cd\s+((?:\$HOME)?\/[\w./-]+)$/)?.[1];
        if (!dir || (!strict && part.after !== "&&")) return;
        cwd = path.resolve(dir.replace(/^\$HOME/, os.homedir()));
        continue;
      }
      const match = step.match(/^python3? (?:\.\/)?verify(-results)?\.py((?: [\w-]+)*)$/);
      if (!match || (!strict && part.after) || !evidenceDir(cwd, request, reply)) return;
      if (part.after && (!match[1] || i + 2 !== parts.length || !/^python3? - <<\w+$/.test(parts[i+1].text.trim()))) return;
      const output = source.outputSample ?? "";
      const command = { ...source, cwd, command: step };
      if (source.exitCode === 0 && /\b(?:FAIL(?:ED)?|SKIP(?:PED)?|mock|fake|stub)\b/i.test(output)) return;
      dirs.add(cwd);
      if (match[1] && source.exitCode === 0) summaries.push(command);
      else runs.set(index, command);
      return;
    }
  });
  if (dirs.size !== 1) return new Map<number, CodexCommandEvent>();
  for (const [index, command] of runs) {
    if (command.exitCode !== 0) continue;
    const cases = command.command.split(/\s+/).slice(2);
    const output = command.outputSample?.split(/\r?\n/) ?? [];
    const matches = cases.filter(name => output.includes(name + " PASS"));
    if (!matches.length) runs.delete(index);
    else if (matches.length !== cases.length) {
      const summary = output.includes("[truncated command output]") && summaries.find(c =>
        Date.parse(c.timestamp!) >= Date.parse(command.completedAt ?? command.timestamp!) &&
        cases.every(name => c.outputSample?.split(/\r?\n/).includes("PASS " + name)));
      if (summary) command.completedAt = summary.completedAt ?? summary.timestamp;
      else runs.delete(index);
    }
  }
  return runs;
}

export function scenarioRuntime(command: CodexCommandEvent): boolean {
  const out = command.outputSample ?? "";
  return /^python3? (?:\.\/)?verify\.py /.test(command.command) &&
    /\bisolated profile true\b/i.test(out) && /\b(?:renderer|worker|page|POST|GET)\b/i.test(out) &&
    command.command.split(/\s+/).slice(2).some(name => out.split(/\r?\n/).includes(name + " PASS"));
}
