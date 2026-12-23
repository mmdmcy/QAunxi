import type { BrowserEvidence, ChecksConfig, Finding, WebTargetConfig } from "../core/types.ts";

export function evaluateWebEvidence(
  target: WebTargetConfig,
  evidenceSet: BrowserEvidence[],
  checks: ChecksConfig
): Finding[] {
  const findings: Finding[] = [];

  for (const evidence of evidenceSet) {
    findings.push(...runtimeFindings(evidence, checks));
    findings.push(...networkFindings(evidence, checks));
    findings.push(...flowFindings(evidence));
    findings.push(...interactionFindings(evidence));
    findings.push(...autonomousJourneyFindings(evidence));
    findings.push(...performanceFindings(evidence));
    findings.push(...visualFindings(evidence));
    findings.push(...responsiveFindings(evidence));
    findings.push(...accessibilityFindings(evidence));
    findings.push(...contentFindings(target, evidence));
  }
  findings.push(...customerJourneyFindings(evidenceSet));

  return findings;
}

export function evaluateVisualEvidence(evidenceSet: BrowserEvidence[]): Finding[] {
  return evidenceSet.flatMap((evidence) => visualFindings(evidence));
}

function customerJourneyFindings(evidenceSet: BrowserEvidence[]): Finding[] {
  const reference = evidenceSet
    .filter((evidence) => !evidence.viewport.isMobile)
    .sort((left, right) => right.viewport.width - left.viewport.width)
    .find((evidence) => primaryNavigationLabels(evidence).length >= 3);

  if (!reference) return [];

  const referenceLabels = primaryNavigationLabels(reference);
  const findings: Finding[] = [];

  for (const mobile of evidenceSet.filter((evidence) => evidence.viewport.isMobile)) {
    const mobileLabels = primaryNavigationLabels(mobile);
    const revealedLabels = revealedMenuPrimaryLabels(mobile);
    const mobileReachableLabels = Array.from(new Set([...mobileLabels, ...revealedLabels]));
    const missing = referenceLabels.filter((label) => !mobileReachableLabels.some((mobileLabel) => labelsMatch(label, mobileLabel)));
    const hasMenuToggle = mobile.dom.menuToggleCandidates.length > 0;
    const menuErrors = mobile.dom.menuToggleCandidates
      .map((toggle) => toggle.error)
      .filter((error): error is string => Boolean(error));
    const severe = mobileLabels.length === 0 && !hasMenuToggle;

    if (missing.length >= 2 && !hasMenuToggle) {
      findings.push({
        id: findingId(mobile, "mobile-navigation-unreachable"),
        targetId: mobile.targetId,
        viewport: mobile.viewport.name,
        severity: severe ? "high" : "medium",
        category: "flow",
        title: "Mobile navigation is not reachable",
        detail: `Desktop/tablet exposes ${referenceLabels.length} primary navigation destination(s), but mobile exposes ${mobileLabels.length} and has no obvious menu toggle.`,
        recommendation: "Provide a visible, accessible mobile menu or equivalent navigation path so consumers can reach the main site areas without guessing.",
        evidence: [
          `desktop/tablet navigation: ${referenceLabels.join(", ")}`,
          `mobile navigation: ${mobileLabels.length > 0 ? mobileLabels.join(", ") : "none detected"}`,
          `mobile menu toggles: ${mobile.dom.menuToggleCandidates.length}`,
          mobile.screenshotPath
        ]
      });
    } else if (missing.length >= 2 && revealedLabels.length === 0) {
      findings.push({
        id: findingId(mobile, "mobile-menu-does-not-reveal-navigation"),
        targetId: mobile.targetId,
        viewport: mobile.viewport.name,
        severity: "high",
        category: "flow",
        title: "Mobile menu does not reveal navigation",
        detail: `Mobile has ${mobile.dom.menuToggleCandidates.length} menu toggle candidate(s), but activating them did not reveal the desktop/tablet primary destinations.`,
        recommendation: "Make the mobile menu open reliably and reveal the main destinations a normal customer needs to continue the journey.",
        evidence: [
          `desktop/tablet navigation: ${referenceLabels.join(", ")}`,
          `mobile navigation before menu: ${mobileLabels.length > 0 ? mobileLabels.join(", ") : "none detected"}`,
          `mobile revealed menu labels: none detected`,
          ...menuErrors.slice(0, 3),
          mobile.screenshotPath
        ]
      });
    } else if (missing.length >= 2) {
      findings.push({
        id: findingId(mobile, "mobile-menu-missing-primary-destinations"),
        targetId: mobile.targetId,
        viewport: mobile.viewport.name,
        severity: "medium",
        category: "flow",
        title: "Mobile menu misses primary destinations",
        detail: `The mobile menu reveals some destinations, but ${missing.length} desktop/tablet primary destination(s) are still missing.`,
        recommendation: "Keep the mobile journey equivalent to desktop for primary destinations, or provide another obvious path to those areas.",
        evidence: [
          `desktop/tablet navigation: ${referenceLabels.join(", ")}`,
          `mobile reachable navigation: ${mobileReachableLabels.length > 0 ? mobileReachableLabels.join(", ") : "none detected"}`,
          `missing: ${missing.join(", ")}`,
          mobile.screenshotPath
        ]
      });
    }
  }

  return findings;
}

function primaryNavigationLabels(evidence: BrowserEvidence): string[] {
  const labels = evidence.dom.navigationItems
    .filter((item) => !item.isLocaleControl && !item.isMenuToggle && !item.isBrandLike)
    .map((item) => item.normalizedLabel);

  return filterPrimaryLabels(labels);
}

function revealedMenuPrimaryLabels(evidence: BrowserEvidence): string[] {
  return filterPrimaryLabels(evidence.dom.menuToggleCandidates.flatMap((toggle) => toggle.revealedLabels ?? []));
}

function filterPrimaryLabels(labels: string[]): string[] {
  const ignored = new Set([
    "home",
    "logo",
    "theme",
    "switch to dark theme",
    "switch to light theme",
    "swap",
    "account"
  ]);
  const localeTerms = [
    "language",
    "english",
    "nederlands",
    "dutch",
    "greek",
    "deutsch",
    "francais",
    "français",
    "espanol",
    "español",
    "italiano",
    "portugues",
    "português",
    "japanese",
    "hebrew",
    "russian",
    "chinese",
    "korean"
  ];
  const primaryLabels = labels
    .map(normalizePrimaryLabel)
    .filter((label) => label.length >= 3 && !ignored.has(label) && !label.includes("theme"))
    .filter((label) => !localeTerms.some((term) => label.includes(term)))
    .filter((label) => !(label.includes("swap") && label.includes("direction")))
    .filter((label) => !label.startsWith("#"));

  return Array.from(new Set(primaryLabels)).slice(0, 12);
}

function normalizePrimaryLabel(label: string): string {
  const normalized = label.replace(/\s+/g, " ").trim();
  if (!normalized) return normalized;

  const words = normalized.split(" ");
  for (let chunkSize = 1; chunkSize <= Math.floor(words.length / 2); chunkSize += 1) {
    if (words.length % chunkSize !== 0) continue;

    const chunk = words.slice(0, chunkSize).join(" ");
    const repeated = Array.from({ length: words.length / chunkSize }, (_, index) =>
      words.slice(index * chunkSize, (index + 1) * chunkSize).join(" ")
    );
    if (repeated.every((part) => part === chunk)) {
      return chunk;
    }
  }

  return normalized;
}

function labelsMatch(reference: string, candidate: string): boolean {
  if (reference === candidate) return true;
  if (reference.includes(candidate) || candidate.includes(reference)) return true;

  const compactReference = compactLabel(reference);
  const compactCandidate = compactLabel(candidate);
  return compactReference === compactCandidate ||
    compactReference.includes(compactCandidate) ||
    compactCandidate.includes(compactReference);
}

function compactLabel(label: string): string {
  return label.replace(/[^a-z0-9]+/g, "");
}

function interactionFindings(evidence: BrowserEvidence): Finding[] {
  const failed = evidence.interactionExploration.attempted.filter((attempt) => !attempt.ok);
  const inert = evidence.interactionExploration.attempted.filter(
    (attempt) => attempt.ok &&
      !isThemeToggleAttempt(attempt) &&
      !attempt.changedUrl &&
      !attempt.changedText
  );
  const primaryActionShifts = evidence.interactionExploration.attempted.filter(
    (attempt) => attempt.primaryActionShift && attempt.primaryActionShift.deltaY >= 80
  );
  const hoverShift = evidence.interactionExploration.hoverStabilityIssues;
  const findings: Finding[] = [];

  if (failed.length > 0) {
    findings.push({
      id: findingId(evidence, "auto-interaction-failures"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "flow",
      title: "Safe interaction exploration failed",
      detail: `${failed.length} visible non-destructive interaction(s) failed when QAunxi tried to use the page.`,
      recommendation: "Fix broken buttons, links, routes, or client-side errors so real users can complete primary actions.",
      evidence: failed.slice(0, 6).map((attempt) => `${attempt.tag} "${attempt.label}" failed: ${attempt.error ?? "unknown error"}`)
    });
  }

  if (inert.length > 0) {
    findings.push({
      id: findingId(evidence, "inert-interactions"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "flow",
      title: "Interactions appear inert",
      detail: `${inert.length} visible interaction(s) did not change URL or visible page text when clicked.`,
      recommendation: "Make primary controls provide clear feedback, navigation, state changes, or disabled/loading states.",
      evidence: inert.slice(0, 6).map((attempt) => `${attempt.tag} "${attempt.label}" did not visibly change the page`)
    });
  }

  if (hoverShift.length > 0) {
    const severe = hoverShift.some((issue) => issue.maxDeltaY >= 8 || issue.maxSizeDelta >= 8 || issue.movedElements >= 3);
    findings.push({
      id: findingId(evidence, "hover-layout-shift"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: severe ? "high" : "medium",
      category: "visual",
      title: "Hovering menu options shifts surrounding UI",
      detail: `${hoverShift.length} menu/dropdown interaction(s) moved surrounding layout when QAunxi hovered between options.`,
      recommendation: "Make popovers, dropdown options, and hover states overlay the page without changing surrounding layout or control dimensions.",
      evidence: formatHoverStabilityIssues(hoverShift)
    });
  }

  if (primaryActionShifts.length > 0) {
    const severe = primaryActionShifts.some((attempt) => (attempt.primaryActionShift?.deltaY ?? 0) >= 140);
    findings.push({
      id: findingId(evidence, "primary-action-shift"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: evidence.viewport.isMobile || severe ? "high" : "medium",
      category: "visual",
      title: "Interaction pushes the primary action away",
      detail: `${primaryActionShifts.length} interaction(s) moved a primary continuation control downward on the same page.`,
      recommendation: "Keep the next action in a stable position after feedback appears, using fixed-height feedback areas, overlays, or sticky action bars.",
      evidence: formatPrimaryActionShifts(primaryActionShifts)
    });
  }

  return findings;
}

function isThemeToggleAttempt(attempt: BrowserEvidence["interactionExploration"]["attempted"][number]): boolean {
  return /\b(switch to dark theme|switch to light theme|theme)\b/i.test(attempt.label);
}

function autonomousJourneyFindings(evidence: BrowserEvidence): Finding[] {
  const journeys = evidence.customerJourneyExploration.journeys;
  const findings: Finding[] = [];

  if (journeys.length === 0) {
    const visibleActions = evidence.dom.interactionCandidates
      .map((candidate) => candidate.label.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 8);

    findings.push({
      id: findingId(evidence, "no-obvious-customer-journey-entry"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: evidence.viewport.isMobile ? "high" : "medium",
      category: "flow",
      title: "No obvious customer journey entry point",
      detail: "QAunxi could not infer a safe, high-intent first step for a normal customer from the visible controls.",
      recommendation: "Expose a clear primary action such as starting, trying, learning, practicing, viewing plans, or creating an account.",
      evidence: [
        `visible actions: ${visibleActions.length > 0 ? visibleActions.join(", ") : "none detected"}`,
        evidence.screenshotPath
      ]
    });
    return findings;
  }

  const broken = journeys.filter((journey) =>
    !journey.ok || journey.endedReason === "dead-end" || journey.endedReason === "loop" || journey.endedReason === "error"
  );
  if (broken.length === 0) return findings;

  const allBroken = broken.length === journeys.length;
  findings.push({
    id: findingId(evidence, "autonomous-customer-journey-breakdown"),
    targetId: evidence.targetId,
    viewport: evidence.viewport.name,
    severity: allBroken || evidence.viewport.isMobile ? "high" : "medium",
    category: "flow",
    title: "Autonomous customer journey breaks down",
    detail: `${broken.length} of ${journeys.length} inferred customer journey(s) ended in a dead end, loop, or browser error.`,
    recommendation: "Make each primary customer path continue with an obvious next action, stable route change, or clear terminal state.",
    evidence: [...formatJourneyBreakdowns(broken), evidence.screenshotPath]
  });

  return findings;
}

function formatJourneyBreakdowns(journeys: BrowserEvidence["customerJourneyExploration"]["journeys"]): string[] {
  return journeys.slice(0, 6).map((journey) => {
    const lastStep = journey.steps[journey.steps.length - 1];
    const lastUrl = lastStep?.afterUrl ?? "not reached";
    const next = lastStep && lastStep.continuationActions.length > 0
      ? lastStep.continuationActions.join(", ")
      : "none detected";
    const error = journey.error ? `; error: ${summarizeAutomationError(journey.error)}` : "";
    return `"${journey.entryLabel}" (${journey.inferredGoal}) ended as ${journey.endedReason} after ${journey.steps.length} step(s) at ${lastUrl}; next actions: ${next}${error}`;
  });
}

function summarizeAutomationError(error: string): string {
  return error
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && line !== "Call log:")
    .slice(0, 2)
    .join(" ")
    .slice(0, 240);
}

function formatHoverStabilityIssues(issues: BrowserEvidence["interactionExploration"]["hoverStabilityIssues"]): string[] {
  return issues.slice(0, 6).flatMap((issue) => {
    const option = issue.optionLabel ? ` option "${issue.optionLabel}"` : "";
    return [
      `${issue.triggerTag} "${issue.triggerLabel}"${option} moved ${issue.movedElements} surrounding element(s); max movement ${issue.maxDeltaX}px x, ${issue.maxDeltaY}px y, max size delta ${issue.maxSizeDelta}px`,
      ...issue.evidence.slice(0, 2)
    ];
  });
}

function formatPrimaryActionShifts(attempts: BrowserEvidence["interactionExploration"]["attempted"]): string[] {
  return attempts.slice(0, 6).flatMap((attempt) => {
    const shift = attempt.primaryActionShift;
    if (!shift) return [];
    return `${attempt.tag} "${attempt.label}" moved ${shift.tag} from "${shift.labelBefore}" at y=${shift.beforeY}px to "${shift.labelAfter}" at y=${shift.afterY}px, delta ${shift.deltaY}px`;
  });
}

function performanceFindings(evidence: BrowserEvidence): Finding[] {
  const metrics = evidence.performance;
  const findings: Finding[] = [];
  const jankyTransitions = evidence.interactionExploration.attempted.filter((attempt) => {
    if (isMenuToggleAttempt(attempt)) return false;

    const transition = attempt.transitionPerformance;
    if (!transition?.tested) return false;
    const lowFps = transition.averageFps > 0 && transition.averageFps < 40;
    const repeatedLongFrames = transition.longFramesOver50Ms >= 4;
    const severeClusteredStall = transition.worstFrameMs >= 220 && transition.longFramesOver50Ms >= 3;
    const severeSingleFrame = transition.worstFrameMs >= 300;
    return lowFps || repeatedLongFrames || severeClusteredStall || severeSingleFrame;
  });

  const lowFps = metrics.averageFps > 0 && metrics.averageFps < 45;
  const severeFps = metrics.averageFps > 0 && metrics.averageFps < 30;
  const longFrames = metrics.longFramesOver50Ms >= 3;
  const severeLongFrame = metrics.worstFrameMs >= 300 || (metrics.worstFrameMs >= 180 && metrics.longFramesOver50Ms >= 3);
  if (metrics.scrollTested && (lowFps || longFrames || metrics.worstFrameMs >= 100)) {
    findings.push({
      id: findingId(evidence, "scroll-jank"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: severeFps || severeLongFrame ? "high" : "medium",
      category: "performance",
      title: "Scroll interaction is janky",
      detail: `Measured ${metrics.averageFps.toFixed(1)} average FPS while scrolling ${metrics.scrollDistance}px under ${metrics.cpuThrottleRate}x CPU throttle; worst frame was ${metrics.worstFrameMs}ms with ${metrics.longFramesOver50Ms} frame(s) over 50ms.`,
      recommendation: "Reduce expensive animations, filters, layout work, large paints, or scroll-linked effects so navigation feels responsive.",
      evidence: [
        `CPU throttle: ${metrics.cpuThrottleRate}x`,
        `average FPS: ${metrics.averageFps.toFixed(1)}`,
        `worst frame: ${metrics.worstFrameMs}ms`,
        `frames over 50ms: ${metrics.longFramesOver50Ms}`
      ]
    });
  }

  if (jankyTransitions.length > 0) {
    const severe = jankyTransitions.some((attempt) => {
      const transition = attempt.transitionPerformance;
      return Boolean(transition && (transition.averageFps < 30 || transition.worstFrameMs >= 180));
    });
    findings.push({
      id: findingId(evidence, "click-transition-jank"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: severe ? "high" : "medium",
      category: "performance",
      title: "Click transitions are janky",
      detail: `${jankyTransitions.length} safe interaction(s) showed low FPS or long frames immediately after click under CPU throttle.`,
      recommendation: "Profile route transitions, expensive effects, layout work, and client-side hydration so clicks feel responsive.",
      evidence: formatTransitionJank(jankyTransitions)
    });
  }

  if (evidence.dom.heavyEffects.length > 0) {
    findings.push({
      id: findingId(evidence, "heavy-effects"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "performance",
      title: "Heavy visual effects may cause jank",
      detail: `${evidence.dom.heavyEffects.length} large fixed, filtered, animated, or transition-heavy element(s) can make navigation feel slow on lower-powered devices.`,
      recommendation: "Reduce backdrop blurs, large filtered layers, and broad transitions on sticky navigation or hero sections.",
      evidence: formatHeavyEffects(evidence)
    });
  }

  return findings;
}

function isMenuToggleAttempt(attempt: BrowserEvidence["interactionExploration"]["attempted"][number]): boolean {
  return attempt.tag === "button" && /\b(open|close)?\s*(navigation\s*)?menu\b/i.test(attempt.label);
}

function formatTransitionJank(attempts: BrowserEvidence["interactionExploration"]["attempted"]): string[] {
  return attempts.slice(0, 6).map((attempt) => {
    const transition = attempt.transitionPerformance;
    if (!transition?.tested) return `${attempt.tag} "${attempt.label}" transition performance was not available`;
    return `${attempt.tag} "${attempt.label}" averaged ${transition.averageFps.toFixed(1)} FPS after click under ${transition.cpuThrottleRate}x CPU; worst frame ${transition.worstFrameMs}ms, frames over 50ms ${transition.longFramesOver50Ms}`;
  });
}

function flowFindings(evidence: BrowserEvidence): Finding[] {
  if (evidence.flowErrors.length === 0) return [];

  return [
    {
      id: findingId(evidence, "flow-errors"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "flow",
      title: "Configured user flow failed",
      detail: `${evidence.flowErrors.length} scripted interaction step(s) failed before the screenshot was captured.`,
      recommendation: "Fix the UI flow, selector, route, or app state so a real user can complete the configured path.",
      evidence: [...evidence.flowErrors.slice(0, 5), evidence.screenshotPath]
    }
  ];
}

function runtimeFindings(evidence: BrowserEvidence, checks: ChecksConfig): Finding[] {
  const errors = evidence.consoleEvents.filter((event) => event.type === "error");
  const findings: Finding[] = [];

  if (evidence.pageErrors.length > 0) {
    findings.push({
      id: findingId(evidence, "page-errors"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "critical",
      category: "runtime",
      title: "Unhandled browser exception",
      detail: `${evidence.pageErrors.length} page exception(s) occurred while loading or exercising the UI.`,
      recommendation: "Fix the unhandled client-side exception before treating the output as shippable.",
      evidence: evidence.pageErrors.slice(0, 5)
    });
  }

  if (errors.length > checks.maxConsoleErrors) {
    findings.push({
      id: findingId(evidence, "console-errors"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: errors.length > 5 ? "high" : "medium",
      category: "runtime",
      title: "Browser console errors",
      detail: `${errors.length} console error(s) were emitted. Allowed threshold is ${checks.maxConsoleErrors}.`,
      recommendation: "Inspect and fix console errors; they often hide broken rendering, failed assets, or uncaught app state issues.",
      evidence: errors.slice(0, 8).map((event) => `${event.text}${event.location ? ` (${event.location})` : ""}`)
    });
  }

  return findings;
}

function networkFindings(evidence: BrowserEvidence, checks: ChecksConfig): Finding[] {
  const findings: Finding[] = [];
  const serverFailures = evidence.riskyResponses.filter((event) => (event.status ?? 0) >= 500);
  const clientFailures = evidence.riskyResponses.filter((event) => {
    const status = event.status ?? 0;
    return status >= 400 && status < 500;
  });

  if (evidence.failedRequests.length > checks.maxFailedRequests) {
    findings.push({
      id: findingId(evidence, "failed-requests"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "network",
      title: "Network requests failed",
      detail: `${evidence.failedRequests.length} request(s) failed at the browser/network layer.`,
      recommendation: "Fix missing assets, blocked API calls, or service startup issues so the real UI can load reliably.",
      evidence: evidence.failedRequests.slice(0, 8).map((event) => `${event.method} ${event.url}: ${event.failureText ?? "failed"}`)
    });
  }

  if (serverFailures.length > 0) {
    findings.push({
      id: findingId(evidence, "server-responses"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "network",
      title: "Server error responses",
      detail: `${serverFailures.length} request(s) returned HTTP 5xx.`,
      recommendation: "Treat backend or dev-server errors as blocking quality issues for this run.",
      evidence: serverFailures.slice(0, 8).map((event) => `${event.status} ${event.method} ${event.url}`)
    });
  }

  if (clientFailures.length > 0) {
    findings.push({
      id: findingId(evidence, "client-responses"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "network",
      title: "Client error responses",
      detail: `${clientFailures.length} request(s) returned HTTP 4xx.`,
      recommendation: "Verify these are intentional. Broken image, script, route, or API URLs usually degrade the user experience.",
      evidence: clientFailures.slice(0, 8).map((event) => `${event.status} ${event.method} ${event.url}`)
    });
  }

  return findings;
}

function visualFindings(evidence: BrowserEvidence): Finding[] {
  const findings: Finding[] = [];

  if (evidence.visual.mostlyBlank) {
    findings.push({
      id: findingId(evidence, "mostly-blank"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "visual",
      title: "Screenshot appears blank or visually empty",
      detail: `The screenshot has low visual entropy (${evidence.visual.entropy.toFixed(2)}) and ${evidence.visual.uniqueColorBuckets} color bucket(s).`,
      recommendation: "Open the screenshot and verify the app rendered meaningful UI instead of a blank, loading, or crashed screen.",
      evidence: [evidence.screenshotPath]
    });
  }

  if (evidence.dom.textOverlaps.length > 0) {
    findings.push({
      id: findingId(evidence, "text-overlap"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: evidence.viewport.isMobile ? "high" : "medium",
      category: "visual",
      title: "Visible text overlaps",
      detail: `${evidence.dom.textOverlaps.length} overlapping text pair(s) were detected across sampled scroll positions.`,
      recommendation: "Fix sticky headers, absolute positioning, transforms, or responsive spacing so text does not collide.",
      evidence: [...formatTextOverlaps(evidence), evidence.screenshotPath]
    });
  }

  if (evidence.dom.mutedImages.length > 0) {
    findings.push({
      id: findingId(evidence, "muted-images"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "visual",
      title: "Prominent images appear visually muted",
      detail: `${evidence.dom.mutedImages.length} prominent image(s) use opacity, filters, or blend modes that can make them look faded or hard to inspect.`,
      recommendation: "Use full-strength product imagery unless the muted treatment is intentional and still legible on the page background.",
      evidence: [...formatMutedImages(evidence), evidence.screenshotPath]
    });
  }

  if (evidence.dom.duplicateVisuals.length > 0) {
    findings.push({
      id: findingId(evidence, "duplicate-visuals"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "visual",
      title: "Same large visual appears more than once in a section",
      detail: `${evidence.dom.duplicateVisuals.length} repeated media asset(s) were detected in the same content section.`,
      recommendation: "Render each large product, mascot, or illustrative asset once per section unless the repetition is explicitly part of the design.",
      evidence: [...formatDuplicateVisuals(evidence), evidence.screenshotPath]
    });
  }

  if (evidence.dom.layoutImbalances.length > 0) {
    findings.push({
      id: findingId(evidence, "layout-imbalance"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "visual",
      title: "Image layout feels unbalanced",
      detail: `${evidence.dom.layoutImbalances.length} image/content block(s) leave unusually large empty space around the media.`,
      recommendation: "Resize, crop, reposition, or pair imagery with nearby content so sections feel intentionally composed.",
      evidence: [...formatLayoutImbalances(evidence), evidence.screenshotPath]
    });
  }

  if (evidence.dom.navigationClutter.length > 0) {
    findings.push({
      id: findingId(evidence, "navigation-selector-clutter"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "visual",
      title: "Navigation controls are cluttered or duplicated",
      detail: `${evidence.dom.navigationClutter.length} navigation area(s) show duplicated labels or bulky locale controls that consume too much header space.`,
      recommendation: "Collapse repeated selectors into one compact control and keep high-frequency navigation chrome short, especially for language or locale choices.",
      evidence: [...formatNavigationClutter(evidence), evidence.screenshotPath]
    });
  }

  return findings;
}

function formatTextOverlaps(evidence: BrowserEvidence): string[] {
  return evidence.dom.textOverlaps.slice(0, 6).map((overlap) => {
    return `"${overlap.firstText}" overlaps "${overlap.secondText}" by ${overlap.overlapWidth}x${overlap.overlapHeight}px at scrollY ${overlap.scrollY}`;
  });
}

function formatMutedImages(evidence: BrowserEvidence): string[] {
  return evidence.dom.mutedImages.slice(0, 6).map((image) => {
    const label = image.alt ? `"${image.alt}"` : image.src;
    return `${label} is ${image.width}x${image.height}px with opacity ${image.opacity}, filter ${image.filter}, blend ${image.mixBlendMode}`;
  });
}

function formatDuplicateVisuals(evidence: BrowserEvidence): string[] {
  return evidence.dom.duplicateVisuals.slice(0, 6).map((visual) => {
    const items = visual.items
      .map((item) => `${item.sourceType} ${item.tag} "${item.label}" ${item.width}x${item.height}px at ${item.x},${item.y}`)
      .join("; ");
    return `${visual.src} appears ${visual.occurrenceCount} times in "${visual.sectionLabel}": ${items}`;
  });
}

function formatHeavyEffects(evidence: BrowserEvidence): string[] {
  return evidence.dom.heavyEffects.slice(0, 6).map((effect) => {
    return `${effect.tag} "${effect.label}" covers ${Math.round(effect.areaRatio * 100)}% of the viewport with position ${effect.position}, filter ${effect.filter}, backdrop ${effect.backdropFilter}, animation ${effect.animationName}, transition ${effect.transitionDuration}`;
  });
}

function formatLayoutImbalances(evidence: BrowserEvidence): string[] {
  return evidence.dom.layoutImbalances.slice(0, 6).map((item) => {
    const label = item.imageAlt ? `"${item.imageAlt}"` : item.imageSrc;
    return `${label} occupies ${Math.round(item.imageAreaRatio * 100)}% of its container, leaving ${Math.round(item.emptyAreaRatio * 100)}% empty space`;
  });
}

function formatNavigationClutter(evidence: BrowserEvidence): string[] {
  return evidence.dom.navigationClutter.slice(0, 6).map((item) => {
    const duplicate = item.duplicateLabels.length > 0 ? ` repeated selector labels: ${item.duplicateLabels.join(", ")};` : "";
    const locale = item.localeControlCount > 0
      ? ` locale controls: ${item.localeControlCount} (${item.localeControlLabels.join(", ")}) using ${Math.round(item.localeControlWidthRatio * 100)}% of viewport width;`
      : "";
    const nativeSelectors = item.nativeSelectorLabels.length > 0
      ? ` native/text selectors: ${item.nativeSelectorLabels.join(", ")};`
      : "";
    return `${item.containerTag} "${item.containerLabel}" has${duplicate}${locale}${nativeSelectors} container ${item.containerWidth}px in ${item.viewportWidth}px viewport`;
  });
}

function responsiveFindings(evidence: BrowserEvidence): Finding[] {
  if (!evidence.dom.hasHorizontalOverflow) return [];

  return [
    {
      id: findingId(evidence, "horizontal-overflow"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: evidence.viewport.isMobile ? "high" : "medium",
      category: "responsive",
      title: "Horizontal overflow detected",
      detail: `Document width is ${evidence.dom.documentWidth}px while the viewport is ${evidence.dom.viewportWidth}px.`,
      recommendation: "Constrain fixed-width layout, media, tables, or toolbars so users do not need sideways scrolling.",
      evidence: [evidence.screenshotPath]
    }
  ];
}

function accessibilityFindings(evidence: BrowserEvidence): Finding[] {
  const findings: Finding[] = [];

  if (evidence.dom.unnamedButtons > 0) {
    findings.push({
      id: findingId(evidence, "unnamed-buttons"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "accessibility",
      title: "Interactive buttons lack accessible names",
      detail: `${evidence.dom.unnamedButtons} of ${evidence.dom.buttonCount} button-like element(s) have no visible text, title, or aria-label.`,
      recommendation: "Add visible labels or aria-labels so icon-only controls are understandable to screen readers and QA reviewers.",
      evidence: [evidence.screenshotPath]
    });
  }

  if (evidence.dom.unlabeledInputs > 0) {
    findings.push({
      id: findingId(evidence, "unlabeled-inputs"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "accessibility",
      title: "Form controls lack labels",
      detail: `${evidence.dom.unlabeledInputs} of ${evidence.dom.inputCount} input-like element(s) have no associated label.`,
      recommendation: "Associate inputs with visible labels or aria labels so forms are testable and accessible.",
      evidence: [evidence.screenshotPath]
    });
  }

  if (evidence.dom.imagesMissingAlt > 0) {
    findings.push({
      id: findingId(evidence, "missing-alt"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "low",
      category: "accessibility",
      title: "Images are missing alt attributes",
      detail: `${evidence.dom.imagesMissingAlt} of ${evidence.dom.imageCount} image(s) are missing alt attributes.`,
      recommendation: "Add meaningful alt text for content images and empty alt attributes for decorative images.",
      evidence: [evidence.screenshotPath]
    });
  }

  if (evidence.dom.tinyTapTargets > 0) {
    findings.push({
      id: findingId(evidence, "tiny-tap-targets"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: evidence.viewport.isMobile ? "medium" : "low",
      category: "accessibility",
      title: "Small interactive targets",
      detail: `${evidence.dom.tinyTapTargets} interactive element(s) are smaller than the configured tap target size.`,
      recommendation: "Increase hit areas for compact controls, especially on touch-oriented viewports.",
      evidence: [...formatTinyTapTargets(evidence), evidence.screenshotPath]
    });
  }

  return findings;
}

function formatTinyTapTargets(evidence: BrowserEvidence): string[] {
  return evidence.dom.tinyTapTargetDetails.map((target) => {
    const role = target.role ? ` role=${target.role}` : "";
    const href = target.href ? ` href=${target.href}` : "";
    return `${target.tag}${role}${href} "${target.label}" is ${target.width}x${target.height}px`;
  });
}

function contentFindings(target: WebTargetConfig, evidence: BrowserEvidence): Finding[] {
  const findings: Finding[] = [];

  if (evidence.dom.confusingCopy.length > 0) {
    findings.push({
      id: findingId(evidence, "confusing-copy"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "medium",
      category: "content",
      title: "Customer-facing copy uses weak internal framing",
      detail: `${evidence.dom.confusingCopy.length} phrase(s) look like technical, business, conversion, or implementation language that can confuse normal customers or undercut the value proposition.`,
      recommendation: "Rewrite landing-page copy around customer value and paid product outcomes; move implementation or conversion strategy language out of the public page.",
      evidence: evidence.dom.confusingCopy.slice(0, 8).map((issue) => `${issue.category}: "${issue.phrase}" in "${issue.snippet}"`)
    });
  }

  const requiredText = target.requiredText ?? [];
  if (requiredText.length === 0) return findings;

  const missing = requiredText.filter((text) => !pageEvidenceContains(evidence, text));
  if (missing.length === 0) return findings;

  findings.push({
      id: findingId(evidence, "missing-required-text"),
      targetId: evidence.targetId,
      viewport: evidence.viewport.name,
      severity: "high",
      category: "content",
      title: "Required UI text is missing",
      detail: `Missing required text: ${missing.join(", ")}.`,
      recommendation: "Confirm the configured user-facing copy appears after the page and scripted interactions finish.",
      evidence: [evidence.screenshotPath]
    });

  return findings;
}

function pageEvidenceContains(evidence: BrowserEvidence, text: string): boolean {
  const haystack = [
    evidence.dom.title,
    evidence.dom.finalUrl,
    ...evidence.dom.h1,
    evidence.dom.visibleTextSample
  ].join("\n");
  return haystack.toLocaleLowerCase().includes(text.toLocaleLowerCase());
}

function findingId(evidence: BrowserEvidence, suffix: string): string {
  return `${evidence.targetId}:${evidence.viewport.name}:${suffix}`;
}
