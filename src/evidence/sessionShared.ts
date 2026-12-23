import type {
  CodexCommandEvent,
  CodexFileChangeEvent,
  CodexTextEvent,
  CodexToolCallEvent
} from "../core/types.ts";

/** What a session adapter (Codex, Claude Code) extracts from one transcript. */
export interface ParseState {
  userPrompts: CodexTextEvent[];
  assistantMessages: CodexTextEvent[];
  plans: CodexTextEvent[];
  commands: CodexCommandEvent[];
  toolCalls: CodexToolCallEvent[];
  fileChanges: CodexFileChangeEvent[];
  hookPrompts: CodexTextEvent[];
  truncated: boolean;
}

export const maxSampleChars = 3_000;

export function emptyParseState(): ParseState {
  return {
    userPrompts: [],
    assistantMessages: [],
    plans: [],
    commands: [],
    toolCalls: [],
    fileChanges: [],
    hookPrompts: [],
    truncated: false
  };
}

// A full list drops its oldest entry, not the new one: a long session is
// judged on what the agent did last, which is what "done" is said about.
export function pushBounded<T>(items: T[], item: T, maxItems: number, state: ParseState): void {
  if (items.length >= maxItems) {
    state.truncated = true;
    items.splice(0, items.length - maxItems + 1);
  }
  items.push(item);
}

// Each text is normalized once: comparing every new message with every kept
// one, normalized again each time, took 80% of a 27 s review of a long session.
const normalizedTexts = new WeakMap<CodexTextEvent, string>();

function normalizedText(item: CodexTextEvent): string {
  let text = normalizedTexts.get(item);
  if (text === undefined) {
    text = item.text.replace(/\s+/g, " ").trim();
    normalizedTexts.set(item, text);
  }
  return text;
}

export function pushTextBounded(
  items: CodexTextEvent[],
  item: CodexTextEvent,
  maxItems: number,
  state: ParseState
): void {
  const normalized = normalizedText(item);
  // Duplicate transport events can arrive close together, but identical
  // answers on opposite sides of a new request belong to different turns.
  const opposite = items === state.userPrompts ? state.assistantMessages : state.userPrompts;
  const boundary = opposite?.at(-1)?.timestamp;
  const duplicate = items.some((existing) => {
    if (normalizedText(existing) !== normalized) return false;
    if (!existing.timestamp || !item.timestamp) return true;
    if (boundary && Date.parse(existing.timestamp) < Date.parse(boundary) &&
        Date.parse(boundary) <= Date.parse(item.timestamp)) return false;
    return Math.abs(new Date(existing.timestamp).getTime() - new Date(item.timestamp).getTime()) <= 2_000;
  });
  if (duplicate) return;
  pushBounded(items, item, maxItems, state);
}

export function sample(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.length > maxSampleChars ? `${value.slice(0, maxSampleChars - 40)}\n[truncated to ${maxSampleChars} characters]` : value;
}

// Keep the runner summary at the end of long output. Redact before slicing
// so neither edge exposes fragments of a credential.
export function commandSample(value: string | undefined): string | undefined {
  const clean = redact(value);
  if (!clean || clean.length <= maxSampleChars) return clean;
  const half = Math.floor((maxSampleChars - 40) / 2);
  return clean.slice(0, half) + "\n[truncated command output]\n" + clean.slice(-half);
}

export function redact(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text
    .replace(/\b(OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|PASSWORD|PASS|TOKEN|SECRET|PRIVATE_KEY)=([^\s"']+)/gi, "$1=[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "Bearer [redacted]")
    .replace(/(sk-[A-Za-z0-9_-]{12,})/g, "[redacted-api-key]");
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// withoutHeredocBodies drops each heredoc's lines up to its end word
// (<<EOF, <<'EOF', <<-EOF), keeping the command around it: the body is text
// written somewhere, not a command run.
export function withoutHeredocBodies(command: string): string {
  return command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "<<$2");
}
