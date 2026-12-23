export type Severity = "info" | "low" | "medium" | "high" | "critical";

export type ReviewMode = "web-ui-ux" | "visual-qa" | "code-review" | "codex-session" | "post-run" | "document-qa";

export type ReviewProfile = "quick" | "auto" | "deep" | "release" | "web" | "document";

export type QaCheckModule = "core" | "privacy" | "release" | "code" | "web" | "product" | "memory" | "documents";

export type TargetKind = "web" | "repo" | "codex-session" | "document";

/** The coding agent whose session transcript is reviewed. */
export type SessionAgent = "codex" | "claude";

/** Which agent's session to review; auto picks whichever ran most recently in the folder. */
export type SessionAgentChoice = SessionAgent | "auto";

export interface ViewportConfig {
  name: string;
  width: number;
  height: number;
  isMobile?: boolean;
}

export type InteractionStep =
  | {
      kind: "click";
      selector: string;
      timeoutMs?: number;
    }
  | {
      kind: "fill";
      selector: string;
      value: string;
      timeoutMs?: number;
    }
  | {
      kind: "press";
      selector: string;
      key: string;
      timeoutMs?: number;
    }
  | {
      kind: "wait";
      ms: number;
    }
  | {
      kind: "waitForUrl";
      url: string;
      timeoutMs?: number;
    };

export interface WebTargetConfig {
  id: string;
  kind: "web";
  url: string;
  productContext?: string;
  audience?: string;
  requiredText?: string[];
  interactions?: InteractionStep[];
}

export interface RepoTargetConfig {
  id: string;
  kind: "repo";
  path: string;
}

/**
 * An agent session to review: a Codex rollout or a Claude Code transcript.
 * The kind keeps its original name so existing configs stay valid.
 */
export interface CodexSessionTargetConfig {
  id: string;
  kind: "codex-session";
  cwd: string;
  agent?: SessionAgentChoice;
  codexHome?: string;
  claudeHome?: string;
  sessionId?: string;
  threadId?: string;
  recent?: boolean;
  maxEvents?: number;
  live?: CodexLiveConfig;
}

/**
 * A local document or document folder to review. Rules are intentionally
 * declarative so the same target can be reused for different deliverables.
 * No document text is retained in the evidence object; only bounded metadata
 * and rule matches are reported.
 */
export interface DocumentTargetConfig {
  id: string;
  kind: "document";
  path: string;
  requiredFiles?: string[];
  forbiddenFiles?: string[];
  requiredText?: string[];
  forbiddenText?: string[];
  allowedExtensions?: string[];
  maxTotalBytes?: number;
  maxFileBytes?: number;
  minPdfPages?: number;
  maxPdfPages?: number;
  requireA4?: boolean;
  render?: "none" | "samples" | "all";
}

export interface CodexLiveConfig {
  advisory: boolean;
  steering: boolean;
  minSeverity: Severity;
}

export type TargetConfig = WebTargetConfig | RepoTargetConfig | CodexSessionTargetConfig | DocumentTargetConfig;

export interface ChecksConfig {
  viewports: ViewportConfig[];
  minTapTargetSize: number;
  maxConsoleErrors: number;
  maxFailedRequests: number;
  maxSafeInteractions: number;
  maxJourneySeeds: number;
  maxJourneySteps: number;
  maxHoverCandidates: number;
  maxMenuToggles: number;
  maxVisualScrollScreenshots: number;
}

export interface LlmConfig {
  enabled: boolean;
  provider: "openai";
  apiKeyEnv: string;
  model: string;
  modelEnv?: string;
}

export interface LearningConfig {
  enabled: boolean;
  globalPath?: string;
  repoPath?: string;
  autoPromoteExplicit: boolean;
}

export interface QAunxiConfig {
  mode: ReviewMode;
  profile: ReviewProfile;
  projectName: string;
  outputDir: string;
  targets: TargetConfig[];
  checks: ChecksConfig;
  llm: LlmConfig;
  learning: LearningConfig;
}

export interface ConsoleEvent {
  type: string;
  text: string;
  location?: string;
}

export interface NetworkEvent {
  url: string;
  method: string;
  status?: number;
  failureText?: string;
}

export interface DomSnapshot {
  title: string;
  finalUrl: string;
  h1: string[];
  textLength: number;
  visibleTextSample: string;
  imageCount: number;
  imagesMissingAlt: number;
  buttonCount: number;
  unnamedButtons: number;
  inputCount: number;
  unlabeledInputs: number;
  tinyTapTargets: number;
  tinyTapTargetDetails: TapTargetDetail[];
  textOverlaps: TextOverlapDetail[];
  mutedImages: MutedImageDetail[];
  duplicateVisuals: DuplicateVisualDetail[];
  heavyEffects: HeavyEffectDetail[];
  layoutImbalances: LayoutImbalanceDetail[];
  navigationClutter: NavigationClutterDetail[];
  navigationItems: NavigationItemDetail[];
  menuToggleCandidates: MenuToggleDetail[];
  confusingCopy: CopyIssueDetail[];
  copySurfaces: CopySurfaceDetail[];
  interactionCandidates: InteractionCandidate[];
  hasHorizontalOverflow: boolean;
  documentWidth: number;
  viewportWidth: number;
}

export interface TapTargetDetail {
  label: string;
  tag: string;
  role?: string;
  href?: string;
  width: number;
  height: number;
}

export interface TextOverlapDetail {
  scrollY: number;
  firstText: string;
  secondText: string;
  firstRect: RectDetail;
  secondRect: RectDetail;
  overlapWidth: number;
  overlapHeight: number;
}

export interface MutedImageDetail {
  src: string;
  alt?: string;
  width: number;
  height: number;
  opacity: number;
  filter: string;
  mixBlendMode: string;
}

export interface DuplicateVisualDetail {
  src: string;
  occurrenceCount: number;
  sectionLabel: string;
  items: DuplicateVisualItemDetail[];
}

export interface DuplicateVisualItemDetail {
  sourceType: "img" | "background";
  label: string;
  tag: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HeavyEffectDetail {
  label: string;
  tag: string;
  position: string;
  areaRatio: number;
  filter: string;
  backdropFilter: string;
  animationName: string;
  transitionDuration: string;
}

export interface LayoutImbalanceDetail {
  imageAlt?: string;
  imageSrc: string;
  imageRect: RectDetail;
  containerRect: RectDetail;
  imageAreaRatio: number;
  emptyAreaRatio: number;
}

export interface NavigationClutterDetail {
  containerTag: string;
  containerLabel: string;
  duplicateLabels: string[];
  localeControlCount: number;
  localeControlLabels: string[];
  nativeSelectorLabels: string[];
  localeControlWidthRatio: number;
  containerWidth: number;
  viewportWidth: number;
}

export interface NavigationItemDetail {
  label: string;
  normalizedLabel: string;
  tag: string;
  href?: string;
  role?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isLocaleControl: boolean;
  isMenuToggle: boolean;
  isBrandLike: boolean;
}

export interface MenuToggleDetail {
  label: string;
  tag: string;
  role?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  revealedLabels?: string[];
  error?: string;
}

export interface CopyIssueDetail {
  phrase: string;
  category: "internal" | "business" | "technical";
  snippet: string;
}

export interface CopySurfaceDetail {
  role: "header" | "hero" | "nav" | "main" | "section" | "article" | "aside" | "form" | "dialog" | "footer" | "body";
  label: string;
  text: string;
  actions: string[];
  links: string[];
  rect: RectDetail;
  areaRatio: number;
  aboveFold: boolean;
}

export interface InteractionCandidate {
  index: number;
  label: string;
  tag: string;
  href?: string;
  role?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RectDetail {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisualMetrics {
  width: number;
  height: number;
  uniqueColorBuckets: number;
  entropy: number;
  mostlyBlank: boolean;
  darkRatio: number;
  lightRatio: number;
}

export interface PerformanceMetrics {
  scrollTested: boolean;
  cpuThrottleRate: number;
  scrollDistance: number;
  durationMs: number;
  frameCount: number;
  averageFps: number;
  worstFrameMs: number;
  longFramesOver50Ms: number;
}

export interface InteractionExploration {
  attempted: InteractionAttempt[];
  hoverStabilityIssues: HoverStabilityIssue[];
  skipped: InteractionCandidate[];
}

export interface CustomerJourneyExploration {
  journeys: CustomerJourneyAttempt[];
  skipped: InteractionCandidate[];
}

export interface CustomerJourneyAttempt {
  entryLabel: string;
  entryTag: string;
  entryHref?: string;
  inferredGoal: string;
  ok: boolean;
  endedReason: "progressed" | "dead-end" | "loop" | "blocked" | "error" | "max-depth";
  steps: CustomerJourneyStep[];
  error?: string;
}

export interface CustomerJourneyStep {
  stepNumber: number;
  actionLabel: string;
  actionTag: string;
  beforeUrl: string;
  afterUrl: string;
  title: string;
  h1: string[];
  changedUrl: boolean;
  changedText: boolean;
  textSample: string;
  availableActions: string[];
  continuationActions: string[];
  pageErrors: string[];
}

export interface HoverStabilityIssue {
  triggerLabel: string;
  triggerTag: string;
  optionLabel?: string;
  movedElements: number;
  maxDeltaX: number;
  maxDeltaY: number;
  maxSizeDelta: number;
  evidence: string[];
}

export interface InteractionAttempt {
  label: string;
  tag: string;
  href?: string;
  action: "click";
  ok: boolean;
  beforeUrl: string;
  afterUrl?: string;
  title?: string;
  h1?: string[];
  textSample?: string;
  changedUrl: boolean;
  changedText: boolean;
  transitionPerformance?: InteractionPerformanceMetrics;
  primaryActionShift?: InteractionLayoutShift;
  error?: string;
}

export interface InteractionLayoutShift {
  labelBefore: string;
  labelAfter: string;
  tag: string;
  beforeY: number;
  afterY: number;
  deltaY: number;
  beforeHeight: number;
  afterHeight: number;
}

export interface InteractionPerformanceMetrics {
  tested: boolean;
  unavailableReason?: string;
  cpuThrottleRate: number;
  durationMs: number;
  frameCount: number;
  averageFps: number;
  worstFrameMs: number;
  longFramesOver50Ms: number;
}

export interface BrowserEvidence {
  targetId: string;
  viewport: ViewportConfig;
  screenshotPath: string;
  consoleEvents: ConsoleEvent[];
  pageErrors: string[];
  flowErrors: string[];
  failedRequests: NetworkEvent[];
  riskyResponses: NetworkEvent[];
  dom: DomSnapshot;
  visual: VisualMetrics;
  performance: PerformanceMetrics;
  interactionExploration: InteractionExploration;
  customerJourneyExploration: CustomerJourneyExploration;
  durationMs: number;
}

export interface RepoEvidence {
  targetId: string;
  rootPath: string;
  gitAvailable: boolean;
  /** Commits on HEAD that its upstream does not have; absent without an upstream. */
  aheadOfUpstream?: number;
  /** Commit time (ISO) of the oldest of those commits. */
  oldestUnpushedAt?: string;
  status: string;
  diff: string;
  excerpts: RepoFileExcerpt[];
  truncated: boolean;
  ignoredDirs: string[];
  durationMs: number;
}

export interface RepoFileExcerpt {
  path: string;
  content: string;
  truncated: boolean;
}

export type DocumentFileKind = "pdf" | "office" | "archive" | "text" | "image" | "unknown";
export type DocumentArchiveIntegrity = "pass" | "fail" | "unavailable" | "not-applicable";
export type DocumentPdfMetadataStatus = "pass" | "fail" | "unavailable" | "not-applicable";
export type DocumentTextExtractionStatus = "complete" | "partial" | "unavailable" | "not-applicable";
export type DocumentHashStatus = "complete" | "skipped-file-limit" | "skipped-budget" | "unavailable";
export type DocumentPdfRenderFailureReason = "tool-failed" | "missing-output" | "invalid-output" | "output-too-large" | "budget-exhausted";

export interface DocumentPdfRenderArtifact {
  page: number;
  artifactPath: string;
}

export interface DocumentPdfRenderFailure {
  page: number;
  reason: DocumentPdfRenderFailureReason;
}

export interface DocumentPdfRenderEvidence {
  mode: "samples" | "all";
  pageCap: number;
  eligiblePageCount: number;
  attemptedPages: number[];
  artifacts: DocumentPdfRenderArtifact[];
  failures: DocumentPdfRenderFailure[];
  truncated: boolean;
  unavailableReason?: string;
}

export interface DocumentBudgetUsage {
  directoriesVisited: number;
  hashBytesRead: number;
  extractedTextChars: number;
  toolCalls: number;
  toolElapsedMs: number;
}

export interface DocumentToolAvailability {
  pdfinfo: boolean;
  pdftotext: boolean;
  pdftoppm: boolean;
  unzip: boolean;
}

export interface DocumentFileEvidence {
  path: string;
  extension: string;
  kind: DocumentFileKind;
  sizeBytes: number;
  sha256: string;
  hashStatus: DocumentHashStatus;
  hashBytes: number;
  readable: boolean;
  extractionAvailable: boolean;
  textExtractionStatus: DocumentTextExtractionStatus;
  textExtractionLimitations: string[];
  textLength: number;
  textTruncated: boolean;
  requiredTextHits: string[];
  forbiddenTextHits: string[];
  placeholderHits: string[];
  pdfPageCount?: number;
  pdfPageSize?: string;
  pdfA4?: boolean;
  pdfMetadata: DocumentPdfMetadataStatus;
  pdfRender?: DocumentPdfRenderEvidence;
  archiveIntegrity: DocumentArchiveIntegrity;
  error?: string;
}

export interface DocumentEvidence {
  targetId: string;
  rootPath: string;
  sourceType: "file" | "directory" | "unsupported";
  files: DocumentFileEvidence[];
  totalBytes: number;
  requiredFilesMissing: string[];
  requiredFilesUnverified: string[];
  forbiddenFilesPresent: string[];
  forbiddenFilesPresentCount: number;
  forbiddenFilesPresentSamplesTruncated: boolean;
  forbiddenFileMatchingComplete: boolean;
  forbiddenFilesUnverified: string[];
  requiredTextMissing: string[];
  requiredTextUnverified: string[];
  forbiddenTextHits: string[];
  forbiddenTextUnverified: string[];
  placeholderHits: string[];
  discoveryErrors: string[];
  discoveryLimitations: string[];
  discoveryLimitationCount: number;
  captureLimitations: string[];
  captureLimitationCount: number;
  incomplete: boolean;
  budgetUsage: DocumentBudgetUsage;
  tools: DocumentToolAvailability;
  durationMs: number;
  truncated: boolean;
  error?: string;
}

/** Evidence from one agent session (Codex or Claude Code); the name is historical. */
export interface CodexSessionEvidence {
  targetId: string;
  /** Which agent wrote the session; absent in reports from before Claude Code support (Codex). */
  agent?: SessionAgent;
  codexHome: string;
  claudeHome?: string;
  cwd: string;
  sessionId?: string;
  threadId?: string;
  sourcePath?: string;
  sourceFound: boolean;
  hookEvent?: CodexHookEvent;
  sessionMeta?: CodexSessionMeta;
  userPrompts: CodexTextEvent[];
  assistantMessages: CodexTextEvent[];
  plans: CodexTextEvent[];
  commands: CodexCommandEvent[];
  toolCalls: CodexToolCallEvent[];
  fileChanges: CodexFileChangeEvent[];
  hookPrompts: CodexTextEvent[];
  activeStandards: string[];
  truncated: boolean;
  durationMs: number;
}

export interface CodexHookEvent {
  eventName?: string;
  sessionId?: string;
  threadId?: string;
  turnId?: string;
  cwd?: string;
  prompt?: string;
  toolName?: string;
  stoppedReason?: string;
}

export interface CodexSessionMeta {
  id?: string;
  timestamp?: string;
  cwd?: string;
  originator?: string;
  cliVersion?: string;
  source?: string;
  threadSource?: string;
  modelProvider?: string;
}

export interface CodexTextEvent {
  timestamp?: string;
  text: string;
  phase?: string;
}

export interface CodexCommandEvent {
  timestamp?: string;
  completedAt?: string;
  command: string;
  cwd?: string;
  status?: string;
  exitCode?: number;
  durationMs?: number;
  outputSample?: string;
}

export interface CodexToolCallEvent {
  reviewStartedAt?: string;
  timestamp?: string;
  name: string;
  argumentsSample?: string;
  ok?: boolean;
  outputSample?: string;
  durationMs?: number;
}

export interface CodexFileChangeEvent {
  timestamp?: string;
  path?: string;
  kind?: string;
  status?: string;
  summary?: string;
}

export interface Finding {
  id: string;
  targetId?: string;
  viewport?: string;
  severity: Severity;
  category:
    | "runtime"
    | "network"
    | "visual"
    | "responsive"
    | "accessibility"
    | "content"
    | "flow"
    | "code"
    | "performance"
    | "document"
    | "llm"
    | "system";
  title: string;
  detail: string;
  recommendation: string;
  evidence?: string[];
}

export type VerificationKind = "test" | "build" | "lint" | "typecheck" | "security" | "generic";

export interface VerificationDecision {
  kind: VerificationKind | "check";
  suite?: string;
  status: "verified" | "unverified" | "contradicted";
  reason: string;
  /** Index into the captured command list, not a second copy of its output. */
  commandIndex?: number;
}

export interface TargetResult {
  verification?: VerificationDecision[];
  target: TargetConfig;
  browserEvidence: BrowserEvidence[];
  repoEvidence?: RepoEvidence;
  codexSessionEvidence?: CodexSessionEvidence;
  documentEvidence?: DocumentEvidence;
  findings: Finding[];
}

export interface QAReport {
  runId: string;
  runDir?: string;
  reportPath?: string;
  reportJsonPath?: string;
  mode: ReviewMode;
  profile: ReviewProfile;
  checkModules: QaCheckModule[];
  projectName: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  summary: {
    status: "pass" | "warn" | "fail";
    findingCounts: Record<Severity, number>;
  };
  targets: TargetResult[];
  llmFindings: Finding[];
}

export interface RunOptions {
  configPath?: string;
  url?: string;
  documents?: string;
  productContext?: string;
  audience?: string;
  outDir?: string;
  llm?: boolean;
  headful?: boolean;
  mode?: ReviewMode;
  profile?: ReviewProfile;
  sessionId?: string;
  agent?: SessionAgentChoice;
  codexHome?: string;
  claudeHome?: string;
  codexHookEvent?: string;
  codexHookPayload?: unknown;
  learning?: boolean;
  report?: boolean;
  progress?: (message: string) => void;
}
