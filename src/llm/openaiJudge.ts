import fs from "node:fs/promises";
import type { Finding, Severity } from "../core/types.ts";
import { DEFAULT_OPENAI_MODEL } from "./defaults.ts";
import { compactForJudge, type LlmJudge, type LlmReviewInput } from "./judge.ts";

type InputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail?: "low" | "high" | "auto" };

interface ResponsesRequest {
  model: string;
  input: Array<{ role: "system" | "user"; content: InputContent[] }>;
}

const severities = new Set<Severity>(["info", "low", "medium", "high", "critical"]);
const defaultBaseUrl = "https://api.openai.com/v1";
const requestTimeoutMs = 600_000;
const retryDelaysMs = [1_000, 2_000];

export class OpenAIJudge implements LlmJudge {
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model: string) {
    this.apiKey = apiKey;
    this.model = model;
  }

  async review(input: LlmReviewInput): Promise<Finding[]> {
    const content = await buildContent(input);
    const outputText = await createResponse(this.apiKey, {
      model: this.model,
      input: [
        {
          role: "system",
          content: [
            {
              type: "input_text",
              text: systemPrompt(input.config.mode)
            }
          ]
        },
        {
          role: "user",
          content
        }
      ]
    });

    return parseFindings(outputText);
  }
}

/**
 * POST /v1/responses with plain fetch: the same call the OpenAI SDK makes for
 * responses.create, without the dependency. Honors OPENAI_BASE_URL,
 * OPENAI_ORG_ID and OPENAI_PROJECT_ID like the SDK, retries twice on rate
 * limits, server errors and network failures, and times out after 10 minutes.
 */
export async function createResponse(apiKey: string, request: ResponsesRequest): Promise<string> {
  const baseUrl = (process.env.OPENAI_BASE_URL?.trim() || defaultBaseUrl).replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  if (process.env.OPENAI_ORG_ID) headers["OpenAI-Organization"] = process.env.OPENAI_ORG_ID;
  if (process.env.OPENAI_PROJECT_ID) headers["OpenAI-Project"] = process.env.OPENAI_PROJECT_ID;
  const body = JSON.stringify(request);

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/responses`, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(requestTimeoutMs)
      });
    } catch (error) {
      if (attempt < retryDelaysMs.length) {
        await delay(retryDelaysMs[attempt]!);
        continue;
      }
      throw new Error(`OpenAI API request failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }

    const text = await response.text();
    if (response.ok) return responseOutputText(parseJson(text));
    if (attempt < retryDelaysMs.length && (response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500)) {
      await delay(retryDelaysMs[attempt]!);
      continue;
    }
    throw new Error(`OpenAI API request failed: ${response.status} ${apiErrorMessage(parseJson(text)) ?? response.statusText}`.trim());
  }
}

/** The SDK's output_text: every output_text part of the response's messages, joined. */
export function responseOutputText(value: unknown): string {
  if (!isRecord(value)) return "";
  if (typeof value.output_text === "string") return value.output_text;
  const output = Array.isArray(value.output) ? value.output : [];
  return output
    .flatMap((item) => (isRecord(item) && item.type === "message" && Array.isArray(item.content) ? item.content : []))
    .map((part) => (isRecord(part) && part.type === "output_text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function apiErrorMessage(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value.error)) return undefined;
  return typeof value.error.message === "string" ? value.error.message : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createOpenAIJudgeFromEnv(
  apiKeyEnv: string,
  modelEnv?: string,
  defaultModel = DEFAULT_OPENAI_MODEL
): OpenAIJudge {
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new Error(`LLM review is enabled, but ${apiKeyEnv} is not set.`);
  }

  const model = modelEnv ? process.env[modelEnv]?.trim() || defaultModel : defaultModel;

  return new OpenAIJudge(apiKey, model);
}

/**
 * The follow-through classes from docs/qa-agent-doctrine.md, for reviews of
 * what an agent did. Deterministic checks cover the detectable part; the
 * judge covers the rest.
 */
export const followThroughGuidance =
  "Check every completion claim against the evidence it needs, after the last change: a visual change needs a screenshot or rendered view, " +
  "'live' needs a visit or fetch of the live result, 'tests pass' needs a passing run, 'pushed' needs nothing left unpushed, 'sent' needs the sent item, " +
  "numbers need a source and equal comparison periods, and 'missing' or 'nobody replied' needs a search. " +
  "Flag a build, preview, grep or file read used as proof of what a real user or recipient sees. " +
  "Flag a fix applied to one instance when similar instances exist, parts of the request left undone, facts that trace to no source in the session, " +
  "steps handed back to the user that the agent's own tools and instructions allowed, giving up after one failed step, " +
  "work done in a different environment, account or profile than the instructions name, unrequested or destructive changes, and corrections the user had to repeat. " +
  "For messages, documents and other deliverables, judge fit for the reader: tone, the channel's conventions, length, nothing internal (paths, tool names, process notes), " +
  "and nothing the reader cannot know or act on. ";

export function systemPrompt(mode: LlmReviewInput["config"]["mode"]): string {
  const common =
    "You are QAunxi, the outside product QA perspective for AI coding-agent output. " +
    "Judge whether the work is directionally right for the product, audience, customer journey, and user's intent, not only whether it is technically valid. " +
    "Return only JSON with a top-level findings array. Do not repeat deterministic findings unless you add new reasoning. ";

  if (mode === "code-review") {
    return (
      common +
      "Review the repository evidence like a senior code reviewer. Prioritize concrete bugs, setup friction, unnecessary complexity, " +
      "missing tests, brittle public interfaces, and KISS violations such as redundant OpenAI setup values. State recommended fixes directly."
    );
  }

  if (mode === "codex-session") {
    return (
      common +
      "Review the coding-agent session (Codex or Claude Code) as a QA reviewer for AI-agent output. Prioritize whether the agent satisfied the user's intent, " +
      "respected learned user standards, avoided private or secret exposure, verified changes, and left the repository in a professional state. " +
      followThroughGuidance +
      "Use README evidence only as a weak signal when it conflicts with prompts, diffs, manifests, or current files."
    );
  }

  if (mode === "visual-qa") {
    return (
      common +
      "Review the rendered web page from a fast screenshot-only visual QA pass. Treat the ordered screenshots as the primary evidence, " +
      "including scroll progression, desktop/mobile framing, visible layout, imagery, navigation, copy, CTAs, responsive behavior, missing states, and anything that looks broken, awkward, overlapping, cropped, empty, or untrustworthy. " +
      "Do not assume interaction, hover, route, or performance evidence exists unless it is explicitly present. Flag concrete visible issues and state which screenshot or viewport shows them."
    );
  }

  if (mode === "document-qa") {
    return (
      common +
      "Review the local document deliverable using only the bounded structural metadata and deterministic findings supplied. " +
      "Do not infer document content that is not present in the evidence, and do not treat a placeholder signal as proof of an error. " +
      "Prioritize actionable submission risks such as missing required files, unreadable/corrupt files, disallowed material, size/page constraints, " +
      "and clearly unresolved markers. Never request or reproduce private document text."
    );
  }

  if (mode === "post-run") {
    return (
      common +
      "Review the completed coding-agent run (Codex or Claude Code) and the actual rendered output together. Compare what the user asked for, what the agent claimed or changed, " +
      "what verification was run, repository evidence, and browser evidence from the real app/site. Prioritize mismatches between intent and output, " +
      "broken or missing customer journeys, copy or UX that misses the product/audience context, unverified claims, private leakage, and cases where the code may be technically valid but the visible result misses the mark. " +
      "If a rendered web target is present, treat screenshots, copy surfaces, CTAs, navigation, interactions, and customer journey evidence as the strongest signal for what actually shipped. " +
      followThroughGuidance
    );
  }

  return (
    common +
    "Review the rendered web product like a senior product QA reviewer, not a phrase blacklist. " +
    "Infer the product promise, target audience, business intent, and primary customer journeys from productContext, audience, page title, headings, screenshots, copy surfaces, CTAs, and journey evidence. " +
    "Inspect every public surface provided in copySurfaces, especially header, hero, main sections, forms, dialogs, and footer. " +
    "Flag copy, links, CTAs, banners, imagery, or states that do not belong on that surface, undermine trust, confuse the customer, reveal internal implementation/business strategy, narrow the product incorrectly, or distract from conversion. " +
    "Examples of misplaced surface content include operational/account-management warnings on marketing pages, developer/debug copy, irrelevant browser/local storage or implementation details, legal/privacy text outside appropriate legal/account contexts, slogans that do not support buying intent, outdated demo positioning, and controls that make a core flow harder to use. " +
    "Do not flag implementation details merely because they exist; flag them only when they affect the visible journey, trust/privacy expectations, product promise, or user task. " +
    "Do not require an exact forbidden phrase; judge contextual product relevance. Also avoid false positives: legal/account copy can be appropriate on legal, privacy, billing, or profile pages. " +
    "Find concrete user-facing defects, UX problems, missing states, visual issues, accessibility problems, and likely regressions."
  );
}

async function buildContent(input: LlmReviewInput) {
  const compact = compactForJudge(input);
  const content: InputContent[] = [
    {
      type: "input_text",
      text:
        "Review this QA run. Return JSON as {\"findings\":[{\"severity\":\"medium\",\"category\":\"llm\",\"title\":\"...\",\"detail\":\"...\",\"recommendation\":\"...\",\"targetId\":\"optional\",\"viewport\":\"optional\",\"evidence\":[\"optional\"]}]}. " +
        `Evidence:\n${JSON.stringify(compact, null, 2)}`
    }
  ];

  for (const targetResult of input.targetResults) {
    for (const evidence of targetResult.browserEvidence) {
      const image = await fs.readFile(evidence.screenshotPath);
      content.push({
        type: "input_text",
        text: `Screenshot: target=${targetResult.target.id}, viewport=${evidence.viewport.name}, path=${evidence.screenshotPath}`
      });
      content.push({
        type: "input_image",
        image_url: `data:image/png;base64,${image.toString("base64")}`,
        detail: "high"
      });
    }
  }

  return content;
}

function parseFindings(text: string): Finding[] {
  const parsed = parseJsonObject(text);
  const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];

  return rawFindings.map((item, index) => {
    const record = isRecord(item) ? item : {};
    const severity = typeof record.severity === "string" && severities.has(record.severity as Severity)
      ? (record.severity as Severity)
      : "medium";
    const evidence = Array.isArray(record.evidence)
      ? record.evidence.filter((value): value is string => typeof value === "string")
      : undefined;

    return {
      id: typeof record.id === "string" ? record.id : `llm:${index + 1}`,
      targetId: typeof record.targetId === "string" ? record.targetId : undefined,
      viewport: typeof record.viewport === "string" ? record.viewport : undefined,
      severity,
      category: "llm",
      title: stringOrFallback(record.title, "LLM QA finding"),
      detail: stringOrFallback(record.detail, "The LLM judge flagged a quality issue."),
      recommendation: stringOrFallback(record.recommendation, "Review and address this issue before accepting the output."),
      evidence
    } satisfies Finding;
  });
}

function parseJsonObject(text: string): { findings?: unknown[] } | undefined {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return undefined;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

function stringOrFallback(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
