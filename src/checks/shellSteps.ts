// splitShellSteps cuts a command line at ; && || | and new lines outside
// quotes, keeping the separator after each step.
export function splitShellSteps(command: string): { text: string; after: string }[] {
  const parts: { text: string; after: string }[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < command.length; index++) {
    const char = command[index] ?? "";
    if (char === "\\" && quote !== "'" && index + 1 < command.length) {
      const next = command[++index];
      if (next !== "\n") current += char + next;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "#" && (!current || /\s$/.test(current))) {
      const newline = command.indexOf("\n", index);
      if (newline < 0) break;
      index = newline - 1;
      continue;
    }
    // A newline following a list operator continues the same chain.
    if (char === "\n" && !current.trim()) continue;
    const two = command.slice(index, index + 2);
    if (two === "&&" || two === "||" || two === "|&") {
      parts.push({ text: current, after: two === "|&" ? "|" : two });
      current = "";
      index++;
      continue;
    }
    const background = char === "&" && !/[<>]$/.test(current) && command[index + 1] !== ">";
    if (char === ";" || char === "\n" || char === "|" || background) {
      parts.push({ text: current, after: char });
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push({ text: current, after: "" });
  else if (parts.length && [";", "\n"].includes(parts[parts.length - 1].after)) {
    parts[parts.length - 1].after = "";
  }
  return parts;
}

// A zero shell status proves the final AND chain, not arbitrary earlier
// checks. Either side of an OR can be skipped or fail. Credit earlier pipeline
// stages only with explicit pipefail in a simple unconditional chain. Do not execute shell input to infer its status.
export function successfulSteps(command: string): string[] {
  const parts = splitShellSteps(command.trim().replace(/;$/, ""));
  const pipefail = /^set -[eu]*o pipefail$/.test(parts[0]?.text.trim() ?? "") &&
    [";", "\n", "&&"].includes(parts[0].after) &&
    parts.slice(1).every(({ text, after }) => ["&&", "|", ""].includes(after) &&
      !/^(?:!|set|eval|source|\.|if|while|until|for|case|then|else)\s/.test(text.trim()) &&
      !/\bpipefail\b/.test(text));
  const result: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const { text, after } = parts[i];
    if (after === "||") {
      result.shift();
      break;
    }
    if (after && after !== "&&" && !(pipefail && after === "|")) break;
    const step = text.trim();
    if (/^(?:!|if|while|until|for|case|then|else)\s|(?:^|\s)&(?:\s|$)/.test(step)) break;
    if (step) result.unshift(step);
  }
  return result;
}
