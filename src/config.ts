import fs from "node:fs";
import path from "node:path";
import type {
  CodexLiveConfig,
  InteractionStep,
  QAunxiConfig,
  ReviewProfile,
  RunOptions,
  TargetConfig,
  ViewportConfig
} from "./core/types.ts";
import { DEFAULT_OPENAI_MODEL, DEFAULT_OPENAI_MODEL_ENV } from "./llm/defaults.ts";
import { defaultRunOutputDir, packageRootPath } from "./paths.ts";
import { Checker, withDefault, type IssuePath, type NumberRules } from "./utils/validate.ts";

/** Hard bounds keep document-rule parsing and downstream matching predictable. */
export const DOCUMENT_RULE_LIMITS = {
  maxEntriesPerField: 100,
  maxRuleLength: 512,
  maxExtensionLength: 32
} as const;

const modes = ["web-ui-ux", "visual-qa", "code-review", "codex-session", "post-run", "document-qa"] as const;
const profiles = ["quick", "auto", "deep", "release", "web", "document"] as const;
const severities = ["info", "low", "medium", "high", "critical"] as const;
const targetKinds = ["web", "repo", "codex-session", "document"] as const;
const interactionKinds = ["click", "fill", "press", "wait", "waitForUrl"] as const;
const targetIdPattern = /^[A-Za-z0-9._-]+$/;

const positiveInt: NumberRules = { int: true, above: 0 };
const nonnegativeInt: NumberRules = { int: true, min: 0 };

type ParsedConfig = Omit<QAunxiConfig, "profile" | "checks"> & {
  profile?: ReviewProfile;
  checks: Omit<QAunxiConfig["checks"], "viewports"> & { viewports?: ViewportConfig[] };
};

/**
 * Checks a config as read from JSON and fills in its defaults. Unknown keys are
 * dropped. Every problem is listed in one ValidationError.
 */
export function parseConfig(source: unknown): ParsedConfig {
  const c = new Checker();
  const root = c.object(source, []);
  if (!root) return c.done() as never;

  if (root.$schema !== undefined) c.string(root.$schema, ["$schema"]);
  const parsed = {
    mode: withDefault(root.mode, "web-ui-ux", (value) => c.oneOf(value, ["mode"], modes)),
    profile: root.profile === undefined ? undefined : c.oneOf(root.profile, ["profile"], profiles),
    projectName: withDefault(root.projectName, "QAunxi Project", (value) => c.string(value, ["projectName"], { min: 1 })),
    outputDir: withDefault(root.outputDir, defaultRunOutputDir(), (value) => c.string(value, ["outputDir"], { min: 1 })),
    targets: withDefault(root.targets, [], (value) => parseTargets(c, value)),
    checks: withDefault(root.checks, defaultChecks(), (value) => parseChecks(c, value)),
    llm: withDefault(root.llm, defaultLlm(), (value) => parseLlm(c, value)),
    learning: withDefault(root.learning, { enabled: true, autoPromoteExplicit: true }, (value) => parseLearning(c, value))
  };
  c.done();
  return withoutUndefined(parsed) as ParsedConfig;
}

function parseTargets(c: Checker, value: unknown): TargetConfig[] | undefined {
  const targets = c.array(value, ["targets"], (target, path) => parseTarget(c, target, path));
  if (!targets) return undefined;
  const firstIndexById = new Map<string, number>();
  for (const [index, target] of targets.entries()) {
    const firstIndex = firstIndexById.get(target.id);
    if (firstIndex === undefined) {
      firstIndexById.set(target.id, index);
      continue;
    }
    c.issue(["targets", index, "id"], `Target id "${target.id}" duplicates target ${firstIndex + 1}. Target ids must be unique.`);
  }
  return targets;
}

function parseTarget(c: Checker, value: unknown, path: IssuePath): TargetConfig | undefined {
  const raw = c.object(value, path);
  if (!raw) return undefined;
  const kind = raw.kind;
  if (typeof kind !== "string" || !(targetKinds as readonly string[]).includes(kind)) {
    return c.issue([...path, "kind"], `Invalid discriminator value. Expected ${targetKinds.map((option) => `'${option}'`).join(" | ")}`);
  }
  const at = (key: string): IssuePath => [...path, key];
  const before = c.issues.length;
  const id = c.string(raw.id, at("id"), { min: 1, pattern: targetIdPattern });
  const optionalString = (key: string): string | undefined =>
    raw[key] === undefined ? undefined : c.string(raw[key], at(key), { min: 1 });
  const optionalPositive = (key: string): number | undefined =>
    raw[key] === undefined ? undefined : c.number(raw[key], at(key), positiveInt);
  let target: Record<string, unknown>;

  if (kind === "web") {
    target = {
      id,
      kind,
      url: c.string(raw.url, at("url"), { url: true }),
      productContext: optionalString("productContext"),
      audience: optionalString("audience"),
      requiredText: withDefault(raw.requiredText, [], (list) => c.array(list, at("requiredText"), (text, textPath) => c.string(text, textPath, { min: 1 }))),
      interactions: withDefault(raw.interactions, [], (list) => c.array(list, at("interactions"), (step, stepPath) => parseInteraction(c, step, stepPath)))
    };
  } else if (kind === "repo") {
    target = {
      id,
      kind,
      path: withDefault(raw.path, ".", (dir) => c.string(dir, at("path"), { min: 1 }))
    };
  } else if (kind === "codex-session") {
    target = {
      id,
      kind,
      cwd: withDefault(raw.cwd, ".", (dir) => c.string(dir, at("cwd"), { min: 1 })),
      agent: raw.agent === undefined ? undefined : c.oneOf(raw.agent, at("agent"), ["auto", "codex", "claude"] as const),
      codexHome: optionalString("codexHome"),
      claudeHome: optionalString("claudeHome"),
      sessionId: optionalString("sessionId"),
      threadId: optionalString("threadId"),
      recent: withDefault(raw.recent, true, (flag) => c.boolean(flag, at("recent"))),
      maxEvents: withDefault(raw.maxEvents, 600, (count) => c.number(count, at("maxEvents"), positiveInt)),
      live: withDefault(raw.live, { advisory: false, steering: false, minSeverity: "high" }, (live) => parseLive(c, live, at("live")))
    };
  } else {
    const ruleList = (key: string, max: number) =>
      withDefault(raw[key], [], (list) => c.array(list, at(key), (rule, rulePath) => c.string(rule, rulePath, { min: 1, max }), {
        max: DOCUMENT_RULE_LIMITS.maxEntriesPerField
      }));
    target = {
      id,
      kind,
      path: c.string(raw.path, at("path"), { min: 1 }),
      requiredFiles: ruleList("requiredFiles", DOCUMENT_RULE_LIMITS.maxRuleLength),
      forbiddenFiles: ruleList("forbiddenFiles", DOCUMENT_RULE_LIMITS.maxRuleLength),
      requiredText: ruleList("requiredText", DOCUMENT_RULE_LIMITS.maxRuleLength),
      forbiddenText: ruleList("forbiddenText", DOCUMENT_RULE_LIMITS.maxRuleLength),
      allowedExtensions: ruleList("allowedExtensions", DOCUMENT_RULE_LIMITS.maxExtensionLength),
      maxTotalBytes: optionalPositive("maxTotalBytes"),
      maxFileBytes: optionalPositive("maxFileBytes"),
      minPdfPages: optionalPositive("minPdfPages"),
      maxPdfPages: optionalPositive("maxPdfPages"),
      requireA4: withDefault(raw.requireA4, false, (flag) => c.boolean(flag, at("requireA4"))),
      render: withDefault(raw.render, "samples", (render) => c.oneOf(render, at("render"), ["none", "samples", "all"] as const))
    };
    if (c.issues.length === before && typeof target.minPdfPages === "number" && typeof target.maxPdfPages === "number" && target.minPdfPages > target.maxPdfPages) {
      c.issue(at("maxPdfPages"), "maxPdfPages must be greater than or equal to minPdfPages.");
    }
  }
  return c.issues.length === before ? withoutUndefined(target) as unknown as TargetConfig : undefined;
}

function parseInteraction(c: Checker, value: unknown, path: IssuePath): InteractionStep | undefined {
  const raw = c.object(value, path);
  if (!raw) return undefined;
  const kind = raw.kind;
  if (typeof kind !== "string" || !(interactionKinds as readonly string[]).includes(kind)) {
    return c.issue([...path, "kind"], `Invalid discriminator value. Expected ${interactionKinds.map((option) => `'${option}'`).join(" | ")}`);
  }
  const at = (key: string): IssuePath => [...path, key];
  const before = c.issues.length;
  const selector = (): string | undefined => c.string(raw.selector, at("selector"), { min: 1 });
  // Checked after the step's other fields, so issues come in the order the step lists them.
  const timeoutMs = (): number | undefined =>
    raw.timeoutMs === undefined ? undefined : c.number(raw.timeoutMs, at("timeoutMs"), positiveInt);
  let step: Record<string, unknown>;
  if (kind === "click") step = { kind, selector: selector(), timeoutMs: timeoutMs() };
  else if (kind === "fill") step = { kind, selector: selector(), value: c.string(raw.value, at("value")), timeoutMs: timeoutMs() };
  else if (kind === "press") step = { kind, selector: selector(), key: c.string(raw.key, at("key"), { min: 1 }), timeoutMs: timeoutMs() };
  // A wait step takes no timeout; one given there is dropped unread, as zod did.
  else if (kind === "wait") step = { kind, ms: c.number(raw.ms, at("ms"), nonnegativeInt) };
  else step = { kind, url: c.string(raw.url, at("url"), { min: 1 }), timeoutMs: timeoutMs() };
  return c.issues.length === before ? withoutUndefined(step) as unknown as InteractionStep : undefined;
}

function parseLive(c: Checker, value: unknown, path: IssuePath): CodexLiveConfig | undefined {
  const raw = c.object(value, path);
  if (!raw) return undefined;
  return {
    advisory: withDefault(raw.advisory, false, (flag) => c.boolean(flag, [...path, "advisory"]))!,
    steering: withDefault(raw.steering, false, (flag) => c.boolean(flag, [...path, "steering"]))!,
    minSeverity: withDefault(raw.minSeverity, "high", (severity) => c.oneOf(severity, [...path, "minSeverity"], severities))!
  };
}

function defaultChecks(): ParsedConfig["checks"] {
  return {
    minTapTargetSize: 32,
    maxConsoleErrors: 0,
    maxFailedRequests: 0,
    maxSafeInteractions: 1,
    maxJourneySeeds: 1,
    maxJourneySteps: 1,
    maxHoverCandidates: 1,
    maxMenuToggles: 1,
    maxVisualScrollScreenshots: 8
  };
}

function parseChecks(c: Checker, value: unknown): ParsedConfig["checks"] | undefined {
  const raw = c.object(value, ["checks"]);
  if (!raw) return undefined;
  const defaults = defaultChecks();
  const count = (key: Exclude<keyof typeof defaults, "viewports">, rules: NumberRules): number =>
    withDefault(raw[key], defaults[key], (number) => c.number(number, ["checks", key], rules))!;
  return withoutUndefined({
    viewports: raw.viewports === undefined
      ? undefined
      : c.array(raw.viewports, ["checks", "viewports"], (viewport, path) => parseViewport(c, viewport, path), { min: 1 }),
    minTapTargetSize: count("minTapTargetSize", positiveInt),
    maxConsoleErrors: count("maxConsoleErrors", nonnegativeInt),
    maxFailedRequests: count("maxFailedRequests", nonnegativeInt),
    maxSafeInteractions: count("maxSafeInteractions", nonnegativeInt),
    maxJourneySeeds: count("maxJourneySeeds", nonnegativeInt),
    maxJourneySteps: count("maxJourneySteps", positiveInt),
    maxHoverCandidates: count("maxHoverCandidates", nonnegativeInt),
    maxMenuToggles: count("maxMenuToggles", nonnegativeInt),
    maxVisualScrollScreenshots: count("maxVisualScrollScreenshots", positiveInt)
  });
}

function parseViewport(c: Checker, value: unknown, path: IssuePath): ViewportConfig | undefined {
  const raw = c.object(value, path);
  if (!raw) return undefined;
  const before = c.issues.length;
  const viewport = {
    name: c.string(raw.name, [...path, "name"], { min: 1 }),
    width: c.number(raw.width, [...path, "width"], positiveInt),
    height: c.number(raw.height, [...path, "height"], positiveInt),
    isMobile: withDefault(raw.isMobile, false, (flag) => c.boolean(flag, [...path, "isMobile"]))
  };
  return c.issues.length === before ? viewport as ViewportConfig : undefined;
}

function defaultLlm(): QAunxiConfig["llm"] {
  return {
    enabled: false,
    provider: "openai",
    apiKeyEnv: "OPENAI_API_KEY",
    model: DEFAULT_OPENAI_MODEL,
    modelEnv: DEFAULT_OPENAI_MODEL_ENV
  };
}

function parseLlm(c: Checker, value: unknown): QAunxiConfig["llm"] | undefined {
  const raw = c.object(value, ["llm"]);
  if (!raw) return undefined;
  const defaults = defaultLlm();
  const text = (key: "apiKeyEnv" | "model" | "modelEnv"): string =>
    withDefault(raw[key], defaults[key]!, (name) => c.string(name, ["llm", key], { min: 1 }))!;
  return {
    enabled: withDefault(raw.enabled, false, (flag) => c.boolean(flag, ["llm", "enabled"]))!,
    provider: withDefault(raw.provider, "openai", (provider) => c.oneOf(provider, ["llm", "provider"], ["openai"] as const))!,
    apiKeyEnv: text("apiKeyEnv"),
    model: text("model"),
    modelEnv: text("modelEnv")
  };
}

function parseLearning(c: Checker, value: unknown): QAunxiConfig["learning"] | undefined {
  const raw = c.object(value, ["learning"]);
  if (!raw) return undefined;
  return withoutUndefined({
    enabled: withDefault(raw.enabled, true, (flag) => c.boolean(flag, ["learning", "enabled"]))!,
    globalPath: raw.globalPath === undefined ? undefined : c.string(raw.globalPath, ["learning", "globalPath"], { min: 1 }),
    repoPath: raw.repoPath === undefined ? undefined : c.string(raw.repoPath, ["learning", "repoPath"], { min: 1 }),
    autoPromoteExplicit: withDefault(raw.autoPromoteExplicit, true, (flag) => c.boolean(flag, ["learning", "autoPromoteExplicit"]))!
  });
}

/** Drops keys whose value is undefined, as zod left out optional keys that were not given. */
function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

const defaultViewports = [
  { name: "desktop", width: 1440, height: 1000, isMobile: false },
  { name: "mobile", width: 390, height: 844, isMobile: true }
];

export function loadConfig(options: RunOptions): QAunxiConfig {
  if (options.documents && options.configPath) {
    throw new Error("Choose either --documents for an ad-hoc document review or --config for configured targets, not both.");
  }

  if (options.url && options.mode === "code-review") {
    throw new Error("Code review mode reviews a repository, not a web URL. Remove --url or use --mode web-ui-ux.");
  }

  if (options.url && options.mode === "codex-session") {
    throw new Error("Session mode reviews local agent output (Codex or Claude Code), not a web URL. Remove --url, use --mode web-ui-ux, or use --mode post-run to combine both.");
  }

  if (options.url && options.mode === "document-qa") {
    throw new Error("Document QA reviews local files or folders, not a web URL. Remove --url or use --mode web-ui-ux.");
  }

  if (options.documents && options.url) {
    throw new Error("Document QA reviews local files or folders, not a web URL. Remove --url when using --documents.");
  }

  if (options.documents && options.mode && options.mode !== "document-qa") {
    throw new Error("Document QA requires document-qa mode. Remove --mode or use --mode document-qa.");
  }

  const configPath = options.configPath ?? findDefaultConfigPath(process.cwd());
  const raw = configPath ? readJson(configPath) : undefined;

  const fromUrl = options.url
    ? {
        mode: options.mode ?? "web-ui-ux",
        projectName: path.basename(process.cwd()),
        targets: [{
          id: "ad-hoc-web",
          kind: "web",
          url: options.url,
          productContext: options.productContext,
          audience: options.audience
        }]
      }
    : undefined;

  const fromDocuments = options.documents
    ? {
        mode: options.mode ?? "document-qa",
        projectName: path.basename(path.resolve(options.documents)),
        targets: [{
          id: "documents",
          kind: "document",
          path: options.documents
        }]
      }
    : undefined;

  const fromMode =
    options.mode === "code-review"
      ? {
          mode: "code-review",
          projectName: path.basename(process.cwd()),
          targets: []
        }
      : options.mode === "codex-session"
        ? {
            mode: "codex-session",
            projectName: path.basename(process.cwd()),
            targets: []
          }
        : options.mode === "post-run"
          ? {
              mode: "post-run",
              projectName: path.basename(process.cwd()),
              targets: []
            }
        : options.mode === "visual-qa"
            ? {
                mode: "visual-qa",
                projectName: path.basename(process.cwd()),
                targets: []
              }
        : options.mode === "document-qa"
          ? {
              mode: "document-qa",
              projectName: path.basename(process.cwd()),
              targets: []
            }
        : undefined;

  const source = fromDocuments ?? fromUrl ?? raw ?? fromMode;
  if (!source) {
    throw new Error(
      "No QA target supplied. Run qaunxi review, pass --url, or create qaunxi.config.json from qaunxi.config.example.json."
    );
  }

  const parsed = parseConfig(source);
  const mode = options.mode ?? parsed.mode;
  const outputDir = options.outDir ?? resolvePackageLocalPath(parsed.outputDir);
  const targets = applyRunTargetOverrides(
    normalizeTargets(mode, parsed.targets, source === fromMode && options.mode === "document-qa"),
    options
  );
  const hasWebTarget = targets.some((target) => target.kind === "web");
  const profileWasExplicit = Boolean(options.profile ?? parsed.profile);
  const profile = options.profile ?? parsed.profile ?? defaultProfileFor(mode, hasWebTarget);
  if (profile === "document" && mode !== "document-qa") {
    throw new Error("The document review profile requires document-qa mode. Remove --profile document or use document-qa mode.");
  }
  const rawChecks = sourceChecks(source);

  return {
    mode,
    profile,
    projectName: parsed.projectName,
    outputDir,
    targets,
    checks: {
      viewports: parsed.checks.viewports ?? profileViewports(profile),
      minTapTargetSize: parsed.checks.minTapTargetSize,
      maxConsoleErrors: parsed.checks.maxConsoleErrors,
      maxFailedRequests: parsed.checks.maxFailedRequests,
      maxSafeInteractions: profileBudget(profile, parsed.checks.maxSafeInteractions, profileWasExplicit, rawChecks, "maxSafeInteractions", {
        quick: 0,
        auto: hasWebTarget ? 1 : 0,
        deep: parsed.checks.maxSafeInteractions,
        release: 0,
        web: Math.max(parsed.checks.maxSafeInteractions, 2),
        document: 0
      }),
      maxJourneySeeds: profileBudget(profile, parsed.checks.maxJourneySeeds, profileWasExplicit, rawChecks, "maxJourneySeeds", {
        quick: 0,
        auto: hasWebTarget ? 1 : 0,
        deep: parsed.checks.maxJourneySeeds,
        release: 0,
        web: Math.max(parsed.checks.maxJourneySeeds, 2),
        document: 0
      }),
      maxJourneySteps: profileBudget(profile, parsed.checks.maxJourneySteps, profileWasExplicit, rawChecks, "maxJourneySteps", {
        quick: 1,
        auto: parsed.checks.maxJourneySteps,
        deep: parsed.checks.maxJourneySteps,
        release: 1,
        web: Math.max(parsed.checks.maxJourneySteps, 2),
        document: 1
      }),
      maxHoverCandidates: profileBudget(profile, parsed.checks.maxHoverCandidates, profileWasExplicit, rawChecks, "maxHoverCandidates", {
        quick: 0,
        auto: hasWebTarget ? 1 : 0,
        deep: parsed.checks.maxHoverCandidates,
        release: 0,
        web: Math.max(parsed.checks.maxHoverCandidates, 2),
        document: 0
      }),
      maxMenuToggles: profileBudget(profile, parsed.checks.maxMenuToggles, profileWasExplicit, rawChecks, "maxMenuToggles", {
        quick: 0,
        auto: hasWebTarget ? 1 : 0,
        deep: parsed.checks.maxMenuToggles,
        release: 0,
        web: Math.max(parsed.checks.maxMenuToggles, 2),
        document: 0
      }),
      maxVisualScrollScreenshots: profileBudget(profile, parsed.checks.maxVisualScrollScreenshots, profileWasExplicit, rawChecks, "maxVisualScrollScreenshots", {
        quick: Math.min(parsed.checks.maxVisualScrollScreenshots, 4),
        auto: parsed.checks.maxVisualScrollScreenshots,
        deep: parsed.checks.maxVisualScrollScreenshots,
        release: Math.min(parsed.checks.maxVisualScrollScreenshots, 4),
        web: parsed.checks.maxVisualScrollScreenshots,
        document: 0
      })
    },
    llm: {
      ...parsed.llm,
      enabled: options.llm ?? parsed.llm.enabled
    },
    learning: {
      ...parsed.learning,
      enabled: options.learning ?? parsed.learning.enabled
    }
  };
}

function normalizeTargets(
  mode: QAunxiConfig["mode"],
  targets: QAunxiConfig["targets"],
  allowImplicitDocumentTarget: boolean
): QAunxiConfig["targets"] {
  if (mode === "document-qa") {
    const documentTargets = targets.filter((target) => target.kind === "document");
    if (documentTargets.length > 0) return documentTargets;
    if (allowImplicitDocumentTarget) return [{ id: "documents", kind: "document", path: "." }];
    throw new Error("Document QA config requires at least one document target. Add a document target or use --mode document-qa without --config for the current directory.");
  }

  if (mode === "code-review") {
    const repoTargets = targets.filter((target) => target.kind === "repo");
    return repoTargets.length > 0 ? repoTargets : [{ id: "repo", kind: "repo", path: "." }];
  }

  if (mode === "codex-session") {
    const codexTargets = targets.filter((target) => target.kind === "codex-session");
    const defaultTarget = defaultCodexSessionTarget();
    return codexTargets.length > 0 ? codexTargets : [defaultTarget];
  }

  if (mode === "post-run") {
    const codexTargets = targets.filter((target) => target.kind === "codex-session");
    const webTargets = targets.filter((target) => target.kind === "web");
    const repoTargets = targets.filter((target) => target.kind === "repo");
    return [
      ...(codexTargets.length > 0 ? codexTargets : [defaultCodexSessionTarget()]),
      ...webTargets,
      ...repoTargets
    ];
  }

  const webTargets = targets.filter((target) => target.kind === "web");
  if (webTargets.length === 0) {
    const label = mode === "visual-qa" ? "Visual QA mode" : "Web UI/UX mode";
    throw new Error(`${label} requires at least one web target. Pass --url or configure a web target.`);
  }
  return webTargets;
}

function defaultCodexSessionTarget(): QAunxiConfig["targets"][number] {
  return {
    id: "codex-session",
    kind: "codex-session",
    cwd: ".",
    sessionId: undefined,
    codexHome: undefined
  };
}

function applyRunTargetOverrides(targets: QAunxiConfig["targets"], options: RunOptions): QAunxiConfig["targets"] {
  return targets.map((target) => {
    if (target.kind !== "codex-session") return target;
    return {
      ...target,
      sessionId: options.sessionId ?? target.sessionId,
      agent: options.agent ?? target.agent,
      codexHome: options.codexHome ?? target.codexHome,
      claudeHome: options.claudeHome ?? target.claudeHome
    };
  });
}

function resolvePackageLocalPath(filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.join(packageRootPath(), filePath);
}

function profileViewports(profile: ReviewProfile): QAunxiConfig["checks"]["viewports"] {
  if (profile === "quick" || profile === "release") return [defaultViewports[0]!];
  return defaultViewports;
}

function profileBudget(
  profile: ReviewProfile,
  configured: number,
  profileWasExplicit: boolean,
  rawChecks: Record<string, unknown>,
  key: string,
  values: Record<ReviewProfile, number>
): number {
  if (!profileWasExplicit && Object.prototype.hasOwnProperty.call(rawChecks, key)) return configured;
  return Math.max(0, values[profile]);
}

function defaultProfileFor(mode: QAunxiConfig["mode"], hasWebTarget: boolean): ReviewProfile {
  if (mode === "document-qa") return "document";
  if (hasWebTarget || mode === "web-ui-ux" || mode === "visual-qa" || mode === "post-run") return "auto";
  return "quick";
}

function sourceChecks(source: unknown): Record<string, unknown> {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const checks = (source as Record<string, unknown>).checks;
  return checks && typeof checks === "object" && !Array.isArray(checks) ? checks as Record<string, unknown> : {};
}

export function writeStarterConfig(destination = "qaunxi.config.json"): string {
  const absolutePath = path.resolve(destination);
  if (fs.existsSync(absolutePath)) {
    throw new Error(`Refusing to overwrite existing config: ${absolutePath}`);
  }
  const examplePath = path.join(packageRootPath(), "qaunxi.config.example.json");
  fs.copyFileSync(examplePath, absolutePath);
  return absolutePath;
}

function findDefaultConfigPath(cwd: string): string | undefined {
  const candidates = ["qaunxi.config.json", "qaunxi.config.local.json"];
  for (const candidate of candidates) {
    const absolutePath = path.join(cwd, candidate);
    if (fs.existsSync(absolutePath)) {
      return absolutePath;
    }
  }
  return undefined;
}

function readJson(filePath: string): unknown {
  const absolutePath = path.resolve(filePath);
  const text = fs.readFileSync(absolutePath, "utf8");
  return JSON.parse(text);
}
