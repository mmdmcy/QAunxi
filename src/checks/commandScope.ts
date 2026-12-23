import path from "node:path";
import type { CodexCommandEvent } from "../core/types.ts";
import { withoutHeredocBodies } from "../evidence/sessionShared.ts";
import { splitShellSteps, successfulSteps } from "./shellSteps.ts";

export function scopedSteps(command: CodexCommandEvent, root: string): Array<{text: string; cwd: string; inTarget: boolean; proven: boolean}> {
  const shell = withoutHeredocBodies(command.command)
    .replace(/(^|&&|;|\n)\s*"(?:\$\(go env GOROOT\)|\/[\w./-]+)\/bin\/go"(?=\s)/g, "$1 go");
  const parts = splitShellSteps(shell.trim().replace(/;$/, ""));
  const eligible = successfulSteps(shell);
  let eligibleIndex = eligible.length - 1;
  const proven = new Set<number>();
  // Match from the end: identical earlier steps must not inherit credit.
  for (let i = parts.length - 1; i >= 0 && eligibleIndex >= 0; i--) {
    if (parts[i].text.trim() !== eligible[eligibleIndex]) break;
    proven.add(i);
    eligibleIndex--;
  }
  const target = path.resolve(root);
  let cwd = path.resolve(target, command.cwd ?? ".");
  let known = true;
  const inside = (location: string) => {
    const rel = path.relative(target, location);
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  return parts.map((part, i) => {
    const text = part.text.trim();
    // Explicit filesystem operands can select a different project even when
    // the shell itself remains in the target directory.
    const operands = text.replace(/^\S+\s+/, " ").replace(/\s+\d*>>?\s*\S+/g, " ")
      .replace(/["']/g, "").match(/(?:^|\s)(?:--prefix(?:=|\s+)|-C\s+)?(?:\.\.?\/|\/)[^\s;&|]*/g) ?? [];
    const pathsInside = operands.every((operand) => {
      const value = operand.trim().replace(/^(?:--prefix(?:=|\s+)|-C\s+)/, "");
      return inside(path.resolve(cwd, value));
    });
    const result = { text, cwd, inTarget: known && inside(cwd) && pathsInside, proven: proven.has(i) && known };
    const cd = text.match(/^cd\s+(?:--\s+)?(?:(['"])([^'"$`\\]+)\1|([^\s;$`\\]+))\s*$/);
    if (/^cd(?:\s|$)/.test(text)) {
      const destination = cd?.[2] ?? cd?.[3];
      if (destination && destination !== "-" && !destination.startsWith("~") && ["&&", ";", "\n"].includes(part.after) && known) {
        const next = path.resolve(cwd, destination);
        // With a semicolon cd may fail; both possible directories must be safe.
        if (part.after !== "&&" && (!inside(cwd) || !inside(next))) known = false;
        cwd = next;
      } else known = false;
    }
    return result;
  });
}
