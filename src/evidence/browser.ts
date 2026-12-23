import fs from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Locator, Page } from "playwright";
import type {
  BrowserEvidence,
  ChecksConfig,
  ConsoleEvent,
  CustomerJourneyExploration,
  CustomerJourneyStep,
  DomSnapshot,
  HoverStabilityIssue,
  InteractionCandidate,
  InteractionExploration,
  InteractionLayoutShift,
  InteractionPerformanceMetrics,
  InteractionStep,
  NetworkEvent,
  PerformanceMetrics,
  ViewportConfig,
  WebTargetConfig
} from "../core/types.ts";
import { launchChromium } from "../utils/chromium.ts";
import { ensureDir, sanitizeFilePart } from "../utils/files.ts";
import { measurePng } from "./visual.ts";

export interface CaptureWebTargetOptions {
  target: WebTargetConfig;
  checks: ChecksConfig;
  evidenceDir: string;
  headful?: boolean;
  progress?: (message: string) => void;
}

export async function captureWebTarget(options: CaptureWebTargetOptions): Promise<BrowserEvidence[]> {
  await ensureDir(options.evidenceDir);
  const browser = await launchChromium({ headless: !options.headful });
  const results: BrowserEvidence[] = [];

  try {
    for (const viewport of options.checks.viewports) {
      options.progress?.(`web ${options.target.id}: capture ${viewport.name}`);
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        deviceScaleFactor: viewport.isMobile ? 2 : 1
      });
      try {
        results.push(await captureViewport(context, options.target, viewport, options));
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  return results;
}

export async function captureVisualScrollTarget(options: CaptureWebTargetOptions): Promise<BrowserEvidence[]> {
  await ensureDir(options.evidenceDir);
  const browser = await launchChromium({ headless: !options.headful });
  const results: BrowserEvidence[] = [];

  try {
    for (const viewport of options.checks.viewports) {
      options.progress?.(`visual ${options.target.id}: capture ${viewport.name}`);
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        deviceScaleFactor: viewport.isMobile ? 2 : 1
      });
      try {
        results.push(...await captureVisualScrollViewport(context, options.target, viewport, options));
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  return results;
}

async function captureVisualScrollViewport(
  context: BrowserContext,
  target: WebTargetConfig,
  viewport: ViewportConfig,
  options: CaptureWebTargetOptions
): Promise<BrowserEvidence[]> {
  const started = Date.now();
  const page = await context.newPage();
  const consoleEvents: ConsoleEvent[] = [];
  const pageErrors: string[] = [];
  let flowErrors: string[] = [];
  const failedRequests: NetworkEvent[] = [];
  const riskyResponses: NetworkEvent[] = [];
  const evidence: BrowserEvidence[] = [];

  page.on("console", (message) => {
    consoleEvents.push({
      type: message.type(),
      text: message.text(),
      location: formatConsoleLocation(message.location())
    });
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.stack || error.message);
  });
  page.on("requestfailed", (request) => {
    failedRequests.push({
      url: request.url(),
      method: request.method(),
      failureText: request.failure()?.errorText
    });
  });
  page.on("response", (response) => {
    const status = response.status();
    if (status >= 400) {
      riskyResponses.push({
        url: response.url(),
        method: response.request().method(),
        status
      });
    }
  });

  try {
    await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 2_000 }).catch(() => undefined);
    flowErrors = await runInteractions(page, target.interactions ?? []);
    await page.waitForTimeout(200);
    await waitForMeaningfulBodyText(page, 1_500);

    const positions = await visualScrollPositions(page, options.checks.maxVisualScrollScreenshots);
    for (const [index, scrollY] of positions.entries()) {
      await page.evaluate((y) => window.scrollTo(0, y), scrollY).catch(() => undefined);
      await page.waitForTimeout(180);
      const actualY = await page.evaluate(() => Math.round(window.scrollY)).catch(() => scrollY);
      const label = `${viewport.name}-visual-${formatVisualIndex(index + 1)}`;
      options.progress?.(`visual ${target.id}: screenshot ${label} y=${actualY}`);
      const screenshotFileName = [
        sanitizeFilePart(target.id),
        sanitizeFilePart(viewport.name),
        "visual",
        formatVisualIndex(index + 1),
        `y${actualY}`
      ].join("-") + ".png";
      const screenshotPath = path.join(options.evidenceDir, screenshotFileName);
      const screenshot = await page.screenshot({ fullPage: false, path: screenshotPath });
      const dom = await collectVisualDomSnapshot(page);
      await fs.writeFile(
        path.join(options.evidenceDir, screenshotFileName.replace(/\.png$/, ".dom.json")),
        `${JSON.stringify(dom, null, 2)}\n`
      );

      evidence.push({
        targetId: target.id,
        viewport: { ...viewport, name: label },
        screenshotPath,
        consoleEvents: [...consoleEvents],
        pageErrors: [...pageErrors],
        flowErrors: [...flowErrors],
        failedRequests: [...failedRequests],
        riskyResponses: [...riskyResponses],
        dom,
        visual: measurePng(screenshot),
        performance: emptyPerformanceMetrics(),
        interactionExploration: emptyInteractionExploration(),
        customerJourneyExploration: emptyCustomerJourneyExploration(),
        durationMs: Date.now() - started
      });
    }
  } finally {
    await page.close().catch(() => undefined);
  }

  return evidence;
}

async function visualScrollPositions(page: Page, maxScreenshots: number): Promise<number[]> {
  return page.evaluate((limit) => {
    const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    const maxScroll = Math.max(
      0,
      document.documentElement.scrollHeight - document.documentElement.clientHeight
    );
    const cappedLimit = Math.max(1, Math.floor(limit));
    if (maxScroll <= 0 || cappedLimit === 1) return [0];

    const naturalStep = Math.max(1, Math.floor(viewportHeight * 0.85));
    const naturalPositions = [];
    for (let y = 0; y < maxScroll; y += naturalStep) {
      naturalPositions.push(Math.round(y));
    }
    naturalPositions.push(Math.round(maxScroll));

    const uniqueNaturalPositions = Array.from(new Set(naturalPositions));
    if (uniqueNaturalPositions.length <= cappedLimit) return uniqueNaturalPositions;

    return Array.from({ length: cappedLimit }, (_, index) =>
      Math.round((maxScroll * index) / Math.max(1, cappedLimit - 1))
    );
  }, maxScreenshots);
}

function formatVisualIndex(index: number): string {
  return index.toString().padStart(2, "0");
}

function emptyPerformanceMetrics(): PerformanceMetrics {
  return {
    scrollTested: false,
    cpuThrottleRate: 1,
    scrollDistance: 0,
    durationMs: 0,
    frameCount: 0,
    averageFps: 0,
    worstFrameMs: 0,
    longFramesOver50Ms: 0
  };
}

function emptyInteractionExploration(): InteractionExploration {
  return {
    attempted: [],
    hoverStabilityIssues: [],
    skipped: []
  };
}

function emptyCustomerJourneyExploration(): CustomerJourneyExploration {
  return {
    journeys: [],
    skipped: []
  };
}

async function captureViewport(
  context: BrowserContext,
  target: WebTargetConfig,
  viewport: ViewportConfig,
  options: CaptureWebTargetOptions
): Promise<BrowserEvidence> {
  const started = Date.now();
  const page = await context.newPage();
  const consoleEvents: ConsoleEvent[] = [];
  const pageErrors: string[] = [];
  let flowErrors: string[] = [];
  const failedRequests: NetworkEvent[] = [];
  const riskyResponses: NetworkEvent[] = [];

  page.on("console", (message) => {
    consoleEvents.push({
      type: message.type(),
      text: message.text(),
      location: formatConsoleLocation(message.location())
    });
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.stack || error.message);
  });
  page.on("requestfailed", (request) => {
    failedRequests.push({
      url: request.url(),
      method: request.method(),
      failureText: request.failure()?.errorText
    });
  });
  page.on("response", (response) => {
    const status = response.status();
    if (status >= 400) {
      riskyResponses.push({
        url: response.url(),
        method: response.request().method(),
        status
      });
    }
  });

  await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  flowErrors = await runInteractions(page, target.interactions ?? []);
  await page.waitForTimeout(250);
  await waitForMeaningfulBodyText(page, 4_000);

  options.progress?.(`web ${target.id}: measure scroll ${viewport.name}`);
  const performance = await measureScrollPerformance(context, page);
  await restoreViewportTop(page);
  options.progress?.(`web ${target.id}: inspect DOM ${viewport.name}`);
  const dom = await collectDomSnapshot(page, options.checks.minTapTargetSize);
  options.progress?.(`web ${target.id}: inspect menus ${viewport.name}`);
  dom.menuToggleCandidates = await inspectMenuToggleDisclosures(context, target, dom.menuToggleCandidates, options.checks);
  options.progress?.(`web ${target.id}: explore interactions ${viewport.name}`);
  const interactionExploration = await exploreSafeInteractions(context, target, dom.interactionCandidates, options.checks);
  options.progress?.(`web ${target.id}: explore journeys ${viewport.name}`);
  const customerJourneyExploration = await exploreCustomerJourneys(context, target, dom.interactionCandidates, options.checks);
  options.progress?.(`web ${target.id}: inspect hover stability ${viewport.name}`);
  interactionExploration.hoverStabilityIssues = await exploreHoverStability(context, target, options.checks);
  options.progress?.(`web ${target.id}: screenshot ${viewport.name}`);
  const screenshotFileName = `${sanitizeFilePart(target.id)}-${sanitizeFilePart(viewport.name)}.png`;
  const screenshotPath = path.join(options.evidenceDir, screenshotFileName);
  const screenshot = await page.screenshot({ fullPage: true, path: screenshotPath });
  await fs.writeFile(path.join(options.evidenceDir, `${sanitizeFilePart(target.id)}-${sanitizeFilePart(viewport.name)}.dom.json`), `${JSON.stringify(dom, null, 2)}\n`);

  return {
    targetId: target.id,
    viewport,
    screenshotPath,
    consoleEvents,
    pageErrors,
    flowErrors,
    failedRequests,
    riskyResponses,
    dom,
    visual: measurePng(screenshot),
    performance,
    interactionExploration,
    customerJourneyExploration,
    durationMs: Date.now() - started
  };
}

async function measureScrollPerformance(context: BrowserContext, page: Page): Promise<PerformanceMetrics> {
  const cpuThrottleRate = 4;
  const cdp = await context.newCDPSession(page).catch(() => undefined);
  const measuredThrottleRate = cdp ? cpuThrottleRate : 1;
  await cdp?.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottleRate }).catch(() => undefined);

  const script = `
    (async () => {
      const maxScroll = Math.max(
        0,
        document.documentElement.scrollHeight - document.documentElement.clientHeight
      );
      const testDistance = Math.min(maxScroll, 2400);
      if (testDistance < 400) {
        return {
          scrollTested: false,
          cpuThrottleRate: 1,
          scrollDistance: testDistance,
          durationMs: 0,
          frameCount: 0,
          averageFps: 0,
          worstFrameMs: 0,
          longFramesOver50Ms: 0
        };
      }

      const startY = window.scrollY;
      const durationMs = 1400;
      const frameIntervals = [];
      let startedAt = 0;
      let previousTimestamp = 0;

      await new Promise((resolve) => {
        const step = (timestamp) => {
          if (!startedAt) {
            startedAt = timestamp;
            previousTimestamp = timestamp;
          }

          const elapsed = timestamp - startedAt;
          if (elapsed > 0) {
            frameIntervals.push(timestamp - previousTimestamp);
          }
          previousTimestamp = timestamp;

          const progress = Math.min(1, elapsed / durationMs);
          const eased = 0.5 - Math.cos(progress * Math.PI) / 2;
          window.scrollTo(0, Math.round(startY + testDistance * eased));

          if (progress < 1) {
            requestAnimationFrame(step);
          } else {
            resolve(undefined);
          }
        };

        requestAnimationFrame(step);
      });

      window.scrollTo(0, startY);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

      const testedDuration = frameIntervals.reduce((sum, value) => sum + value, 0);
      const worstFrameMs = frameIntervals.length > 0 ? Math.max(...frameIntervals) : 0;
      return {
        scrollTested: true,
        cpuThrottleRate: 1,
        scrollDistance: testDistance,
        durationMs: Math.round(testedDuration),
        frameCount: frameIntervals.length,
        averageFps: testedDuration > 0 ? Math.round((frameIntervals.length / testedDuration) * 100000) / 100 : 0,
        worstFrameMs: Math.round(worstFrameMs),
        longFramesOver50Ms: frameIntervals.filter((value) => value > 50).length
      };
    })()
  `;

  try {
    const metrics = await page.evaluate(script) as PerformanceMetrics;
    return { ...metrics, cpuThrottleRate: measuredThrottleRate };
  } finally {
    await cdp?.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => undefined);
  }
}

async function waitForMeaningfulBodyText(page: Page, timeoutMs: number): Promise<void> {
  await page.waitForFunction(
    () => (document.body?.innerText || "").replace(/\s+/g, " ").trim().length >= 80,
    undefined,
    { timeout: timeoutMs }
  ).catch(() => undefined);
}

async function restoreViewportTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
  await page.waitForTimeout(100);
}

async function exploreSafeInteractions(
  context: BrowserContext,
  target: WebTargetConfig,
  candidates: InteractionCandidate[],
  checks: ChecksConfig
): Promise<InteractionExploration> {
  const safeCandidates = candidates
    .filter((candidate) => isSafeInteractionCandidate(target.url, candidate))
    .slice(0, checks.maxSafeInteractions);
  const attempted: InteractionExploration["attempted"] = [];

  for (const candidate of safeCandidates) {
    const probe = await context.newPage();
    const pageErrors: string[] = [];
    probe.on("pageerror", (error) => pageErrors.push(error.stack || error.message));

    try {
      await probe.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await probe.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      await waitForMeaningfulBodyText(probe, 4_000);
      const beforeUrl = probe.url();
      const beforeText = await visibleTextSample(probe);
      const beforePrimaryAction = await primaryActionSnapshot(probe);
      const locator = await resolveCandidateLocator(probe, candidate, "a[href], button, [role='button']");
      const transitionPerformance = await clickWithTransitionMetrics(context, probe, locator, candidate);
      await probe.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
      await probe.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
      await probe.waitForTimeout(250);

      const afterUrl = probe.url();
      const afterText = await visibleTextSample(probe);
      const changedUrl = normalizeUrl(beforeUrl) !== normalizeUrl(afterUrl);
      const primaryActionShift = changedUrl ? undefined : describePrimaryActionShift(
        beforePrimaryAction,
        await primaryActionSnapshot(probe)
      );
      attempted.push({
        label: candidate.label,
        tag: candidate.tag,
        href: candidate.href,
        action: "click",
        ok: pageErrors.length === 0,
        beforeUrl,
        afterUrl,
        title: await probe.title(),
        h1: await probe.locator("h1").evaluateAll((nodes) =>
          nodes.map((node) => (node.textContent || "").trim()).filter(Boolean)
        ).catch(() => []),
        textSample: afterText.slice(0, 500),
        changedUrl,
        changedText: beforeText !== afterText,
        transitionPerformance,
        primaryActionShift,
        error: pageErrors[0]
      });
    } catch (error) {
      attempted.push({
        label: candidate.label,
        tag: candidate.tag,
        href: candidate.href,
        action: "click",
        ok: false,
        beforeUrl: target.url,
        changedUrl: false,
        changedText: false,
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      await probe.close().catch(() => undefined);
    }
  }

  return {
    attempted,
    hoverStabilityIssues: [],
    skipped: candidates.filter((candidate) => !safeCandidates.includes(candidate)).slice(0, 12)
  };
}

async function primaryActionSnapshot(page: Page): Promise<InteractionLayoutShift | undefined> {
  return page.evaluate<InteractionLayoutShift | undefined>(`
    (() => {
      const actionPattern = /\\b(continue|check|next|submit|start|reveal|practice this|try again)\\b/i;
      const candidates = Array.from(document.querySelectorAll("button, [role='button'], a[href]"))
        .map((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          const label = [
            element.getAttribute("aria-label"),
            element.getAttribute("title"),
            element.textContent
          ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
          return {
            label,
            tag: element.tagName.toLowerCase(),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            visible: rect.width > 0 &&
              rect.height > 0 &&
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              Number.parseFloat(style.opacity || "1") > 0.05
          };
        })
        .filter((candidate) => candidate.visible && actionPattern.test(candidate.label))
        .sort((left, right) => {
          const leftScore = /\\b(continue|check|next|submit)\\b/i.test(left.label) ? 0 : 1;
          const rightScore = /\\b(continue|check|next|submit)\\b/i.test(right.label) ? 0 : 1;
          return leftScore - rightScore || right.width * right.height - left.width * left.height || left.y - right.y;
        });
      const action = candidates[0];
      if (!action) return undefined;
      return {
        labelBefore: action.label.slice(0, 80),
        labelAfter: action.label.slice(0, 80),
        tag: action.tag,
        beforeY: action.y,
        afterY: action.y,
        deltaY: 0,
        beforeHeight: action.height,
        afterHeight: action.height
      };
    })()
  `).catch(() => undefined);
}

function describePrimaryActionShift(
  before: InteractionLayoutShift | undefined,
  after: InteractionLayoutShift | undefined
): InteractionLayoutShift | undefined {
  if (!before || !after) return undefined;
  const deltaY = after.afterY - before.beforeY;
  const heightDelta = Math.abs(after.afterHeight - before.beforeHeight);
  if (deltaY < 56 && heightDelta < 32) return undefined;

  return {
    labelBefore: before.labelBefore,
    labelAfter: after.labelAfter,
    tag: after.tag || before.tag,
    beforeY: before.beforeY,
    afterY: after.afterY,
    deltaY,
    beforeHeight: before.beforeHeight,
    afterHeight: after.afterHeight
  };
}

async function exploreCustomerJourneys(
  context: BrowserContext,
  target: WebTargetConfig,
  candidates: InteractionCandidate[],
  checks: ChecksConfig
): Promise<CustomerJourneyExploration> {
  const ranked = rankJourneyCandidates(target.url, candidates);
  const seeds = ranked.slice(0, checks.maxJourneySeeds);
  const journeys: CustomerJourneyExploration["journeys"] = [];

  for (const seed of seeds) {
    journeys.push(await runCustomerJourney(context, target, seed, checks.maxJourneySteps));
  }

  return {
    journeys,
    skipped: ranked.filter((candidate) => !seeds.includes(candidate)).slice(0, 12)
  };
}

async function runCustomerJourney(
  context: BrowserContext,
  target: WebTargetConfig,
  entry: InteractionCandidate,
  maxSteps: number
): Promise<CustomerJourneyExploration["journeys"][number]> {
  const probe = await context.newPage();
  const pageErrors: string[] = [];
  const steps: CustomerJourneyStep[] = [];
  const visitedUrls = new Set<string>();
  const usedLabels = new Set<string>();
  let nextAction = entry;

  probe.on("pageerror", (error) => pageErrors.push(error.stack || error.message));

  try {
    await probe.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await probe.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    await waitForMeaningfulBodyText(probe, 4_000);
    visitedUrls.add(normalizeUrl(probe.url()));

    for (let stepNumber = 1; stepNumber <= maxSteps; stepNumber += 1) {
      const beforeUrl = probe.url();
      const beforeText = await visibleTextSample(probe);
      await clickJourneyAction(probe, nextAction);
      await probe.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
      await probe.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
      await probe.waitForTimeout(250);

      const afterUrl = probe.url();
      const afterText = await visibleTextSample(probe);
      const changedUrl = normalizeUrl(beforeUrl) !== normalizeUrl(afterUrl);
      const changedText = beforeText !== afterText;
      usedLabels.add(normalizeActionLabel(nextAction.label));

      const allActions = await collectJourneyCandidates(probe, target.url);
      const continuationActions = rankJourneyCandidates(target.url, allActions)
        .filter((candidate) => isUsefulContinuation(candidate, afterUrl, usedLabels, visitedUrls))
        .slice(0, 6);
      const step: CustomerJourneyStep = {
        stepNumber,
        actionLabel: nextAction.label,
        actionTag: nextAction.tag,
        beforeUrl,
        afterUrl,
        title: await probe.title().catch(() => ""),
        h1: await probe.locator("h1").evaluateAll((nodes) =>
          nodes.map((node) => (node.textContent || "").trim()).filter(Boolean)
        ).catch(() => []),
        changedUrl,
        changedText,
        textSample: afterText.slice(0, 500),
        availableActions: uniqueLabels(allActions).slice(0, 12),
        continuationActions: uniqueLabels(continuationActions).slice(0, 8),
        pageErrors: [...pageErrors]
      };
      steps.push(step);

      if (pageErrors.length > 0) {
        return buildJourneyResult(entry, "error", false, steps, pageErrors[0]);
      }

      if (!changedUrl && !changedText) {
        return buildJourneyResult(entry, "dead-end", false, steps);
      }

      const normalizedAfterUrl = normalizeUrl(afterUrl);
      if (visitedUrls.has(normalizedAfterUrl) && stepNumber > 1 && !changedText) {
        return buildJourneyResult(entry, "loop", false, steps);
      }
      visitedUrls.add(normalizedAfterUrl);

      if (continuationActions.length === 0 && isBlockedJourneyState(afterUrl, afterText)) {
        return buildJourneyResult(entry, "blocked", true, steps);
      }

      if (changedUrl && isMeaningfulDestinationState(afterUrl, afterText, step)) {
        return buildJourneyResult(entry, "progressed", true, steps);
      }

      if (isProgressState(afterUrl, afterText, step)) {
        return buildJourneyResult(entry, "progressed", true, steps);
      }

      if (continuationActions.length === 0) {
        return buildJourneyResult(entry, "dead-end", false, steps);
      }

      if (stepNumber === maxSteps) {
        return buildJourneyResult(entry, "max-depth", true, steps);
      }

      nextAction = continuationActions[0];
    }

    return buildJourneyResult(entry, "max-depth", true, steps);
  } catch (error) {
    return buildJourneyResult(entry, "error", false, steps, error instanceof Error ? error.message : String(error));
  } finally {
    await probe.close().catch(() => undefined);
  }
}

function buildJourneyResult(
  entry: InteractionCandidate,
  endedReason: CustomerJourneyExploration["journeys"][number]["endedReason"],
  ok: boolean,
  steps: CustomerJourneyStep[],
  error?: string
): CustomerJourneyExploration["journeys"][number] {
  return {
    entryLabel: entry.label,
    entryTag: entry.tag,
    entryHref: entry.href,
    inferredGoal: inferJourneyGoal(entry.label),
    ok,
    endedReason,
    steps,
    error
  };
}

async function clickJourneyAction(page: Page, action: InteractionCandidate): Promise<void> {
  const locator = await resolveCandidateLocator(page, action, "a[href], button, [role='button']");
  await clickLocatorWithAnimationFallback(page, locator, clickTimeoutForCandidate(action), action);
}

async function clickLocatorWithAnimationFallback(
  page: Page,
  locator: Locator,
  timeoutMs: number,
  candidate?: InteractionCandidate
): Promise<void> {
  try {
    await locator.click({ timeout: timeoutMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isLocatorClickTimeout(message) && await navigateToCandidateHref(page, candidate)) return;
    if (!isLikelyAnimationClickTimeout(message)) throw error;

    try {
      await locator.click({ force: true, timeout: Math.min(timeoutMs, 3_000) });
    } catch (forceError) {
      if (await navigateToCandidateHref(page, candidate)) return;

      throw forceError;
    }
  }
}

function clickTimeoutForCandidate(candidate?: InteractionCandidate): number {
  return candidate?.href && candidate.tag === "a" ? 2_500 : 5_000;
}

function isLocatorClickTimeout(message: string): boolean {
  const normalized = message.toLowerCase();

  return normalized.includes("locator.click") && normalized.includes("timeout");
}

function isLikelyAnimationClickTimeout(message: string): boolean {
  const normalized = message.toLowerCase();

  return (
    isLocatorClickTimeout(message) &&
    (normalized.includes("stable") ||
      normalized.includes("intercepts pointer events") ||
      normalized.includes("receives pointer events"))
  );
}

async function navigateToCandidateHref(page: Page, candidate?: InteractionCandidate): Promise<boolean> {
  if (!candidate?.href || candidate.tag !== "a") return false;

  try {
    const current = new URL(page.url());
    const destination = new URL(candidate.href, current);
    if (destination.origin !== current.origin) return false;

    await page.goto(destination.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

async function resolveCandidateLocator(
  page: Page,
  candidate: InteractionCandidate,
  fallbackSelector: string
): Promise<Locator> {
  const name = candidate.label.trim();

  if (candidate.tag === "a" && name) {
    const byRole = page.getByRole("link", { name: exactAccessibleName(name) }).first();
    if (await byRole.count().catch(() => 0) > 0) return byRole;
  }

  if ((candidate.tag === "button" || candidate.role === "button") && name) {
    const byRole = page.getByRole("button", { name: exactAccessibleName(name) }).first();
    if (await byRole.count().catch(() => 0) > 0) return byRole;
  }

  if (candidate.href) {
    const byHref = page.locator(`a[href="${escapeAttributeValue(candidate.href)}"]`).first();
    if (await byHref.count().catch(() => 0) > 0) return byHref;
  }

  return page.locator(fallbackSelector).nth(candidate.index);
}

function exactAccessibleName(label: string): RegExp {
  return new RegExp(`^\\s*${escapeRegExp(label)}\\s*$`, "i");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

async function collectJourneyCandidates(page: Page, baseUrl: string): Promise<InteractionCandidate[]> {
  const candidates = await page.evaluate<InteractionCandidate[]>(`
    (() => {
      const selector = "a[href], button, [role='button']";
      const controls = Array.from(document.querySelectorAll(selector));
      const textOf = (element) => {
        const explicit = [
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          element.textContent
        ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
        return explicit || element.getAttribute("href") || "";
      };
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom >= 0 &&
          rect.top <= window.innerHeight &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number.parseFloat(style.opacity || "1") > 0.05;
      };

      return controls.map((element, index) => {
        const rect = element.getBoundingClientRect();
        const label = textOf(element) || element.tagName.toLowerCase();
        return {
          index,
          label: label.slice(0, 120),
          tag: element.tagName.toLowerCase(),
          href: element.getAttribute("href") || undefined,
          role: element.getAttribute("role") || undefined,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          visible: visible(element)
        };
      }).filter((candidate) => candidate.visible && candidate.label.trim().length > 0)
        .map(({ visible, ...candidate }) => candidate)
        .slice(0, 80);
    })()
  `);

  return candidates.filter((candidate) => isSafeInteractionCandidate(baseUrl, candidate));
}

function rankJourneyCandidates(baseUrl: string, candidates: InteractionCandidate[]): InteractionCandidate[] {
  const safe = candidates
    .filter((candidate) => isSafeInteractionCandidate(baseUrl, candidate))
    .map((candidate) => ({ candidate, score: journeyCandidateScore(candidate) }))
    .filter((item) => item.score < 80)
    .sort((left, right) => left.score - right.score || left.candidate.y - right.candidate.y || left.candidate.x - right.candidate.x);

  const seen = new Set<string>();
  return safe
    .map((item) => item.candidate)
    .filter((candidate) => {
      const key = normalizeActionLabel(candidate.label);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function journeyCandidateScore(candidate: InteractionCandidate): number {
  const label = normalizeActionLabel(candidate.label);
  if (!label || isLowValueJourneyLabel(label)) return 100;

  let score = 45;
  const highIntent = [
    "get started",
    "start",
    "try",
    "begin",
    "continue",
    "next",
    "free",
    "demo"
  ];
  const productIntent = [
    "learn",
    "practice",
    "lesson",
    "course",
    "exercise",
    "drill",
    "play",
    "open"
  ];
  const conversionIntent = [
    "sign up",
    "signup",
    "create account",
    "register",
    "join",
    "pricing",
    "plans",
    "upgrade"
  ];
  const secondaryIntent = [
    "dashboard",
    "profile",
    "leaderboard",
    "account"
  ];

  if (highIntent.some((term) => label.includes(term))) score = 0;
  else if (productIntent.some((term) => label.includes(term))) score = 8;
  else if (conversionIntent.some((term) => label.includes(term))) score = 16;
  else if (secondaryIntent.some((term) => label.includes(term))) score = 30;

  if (candidate.y > 900) score += 18;
  else if (candidate.y > 650) score += 8;
  if (candidate.y < 120) score += 12;
  if (candidate.width >= 120 && candidate.height >= 36) score -= 4;
  if (candidate.tag === "button") score -= 2;

  return score;
}

function isUsefulContinuation(
  candidate: InteractionCandidate,
  currentUrl: string,
  usedLabels: Set<string>,
  visitedUrls: Set<string>
): boolean {
  const label = normalizeActionLabel(candidate.label);
  if (!label || isLowValueJourneyLabel(label)) return false;
  if (usedLabels.has(label) && !/\b(next|continue|practice|start|try)\b/.test(label)) return false;

  if (candidate.href) {
    try {
      const href = normalizeUrl(new URL(candidate.href, currentUrl).toString());
      if (href === normalizeUrl(currentUrl) && !/\b(next|continue|start|try|practice)\b/.test(label)) return false;
      if (visitedUrls.has(href)) return false;
    } catch {
      return false;
    }
  }

  return journeyCandidateScore(candidate) < 80;
}

function uniqueLabels(candidates: InteractionCandidate[]): string[] {
  return Array.from(new Set(candidates.map((candidate) => normalizeActionLabel(candidate.label)).filter(Boolean)));
}

function inferJourneyGoal(label: string): string {
  const normalized = normalizeActionLabel(label);
  if (/\b(pricing|plans|upgrade)\b/.test(normalized)) return "compare pricing";
  if (/\b(sign up|signup|register|join|create account)\b/.test(normalized)) return "create account";
  if (/\b(learn|lesson|course)\b/.test(normalized)) return "start learning";
  if (/\b(practice|exercise|drill)\b/.test(normalized)) return "practice";
  if (/\b(demo|try|start|get started|begin)\b/.test(normalized)) return "try the product";
  return normalized || "continue";
}

function isLowValueJourneyLabel(label: string): boolean {
  const lowValue = [
    "privacy",
    "terms",
    "cookie",
    "cookies",
    "learn more",
    "language",
    "english",
    "nederlands",
    "greek",
    "theme",
    "dark theme",
    "light theme",
    "swap",
    "copy",
    "save",
    "save favorite",
    "new verse",
    "read aloud",
    "menu",
    "navigation",
    "logo",
    "home",
    "github",
    "docs",
    "documentation",
    "contact",
    "about"
  ];
  return lowValue.some((term) => label.includes(term));
}

function isBlockedJourneyState(url: string, text: string): boolean {
  const lowerUrl = url.toLowerCase();
  const lowerText = text.toLowerCase();
  return /\/(login|log-in|signin|sign-in|signup|sign-up|register)(\/|$)/.test(lowerUrl) ||
    /\b(sign in required|log in required|create an account|account required|please sign in|please log in)\b/.test(lowerText);
}

function isProgressState(url: string, text: string, step: CustomerJourneyStep): boolean {
  const lowerUrl = url.toLowerCase();
  const lowerText = text.toLowerCase();
  if (step.stepNumber < 2 && step.continuationActions.length > 0) return false;
  return /\b(success|complete|welcome|dashboard|lesson|exercise|practice session|started)\b/.test(lowerText) ||
    /\/(dashboard|lesson|lessons|practice|course|courses|app)(\/|$)/.test(lowerUrl);
}

function isMeaningfulDestinationState(url: string, text: string, step: CustomerJourneyStep): boolean {
  const lowerUrl = url.toLowerCase();
  const lowerText = text.toLowerCase();

  if (/\/(404|not-found)(\/|$)/.test(lowerUrl)) return false;
  if (/\b(page not found|not found|something went wrong|error loading|try again later)\b/.test(lowerText)) return false;

  return step.h1.length > 0 || text.trim().length >= 400;
}

async function exploreHoverStability(
  context: BrowserContext,
  target: WebTargetConfig,
  checks: ChecksConfig
): Promise<HoverStabilityIssue[]> {
  const probe = await context.newPage();

  try {
    await probe.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await probe.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    await waitForMeaningfulBodyText(probe, 4_000);
    const candidates = await collectHoverMenuCandidates(probe);
    const issues: HoverStabilityIssue[] = [];

    for (const candidate of candidates.slice(0, checks.maxHoverCandidates)) {
      const issue = await inspectHoverCandidate(context, target, candidate);
      if (issue) issues.push(issue);
      if (issues.length >= checks.maxHoverCandidates) break;
    }

    return issues;
  } finally {
    await probe.close().catch(() => undefined);
  }
}

async function collectHoverMenuCandidates(page: Page): Promise<InteractionCandidate[]> {
  return page.evaluate<InteractionCandidate[]>(`
    (() => {
      const languageTerms = [
        "language", "english", "nederlands", "dutch", "greek", "deutsch", "francais", "français",
        "espanol", "español", "italiano", "portugues", "português", "japanese", "hebrew",
        "russian", "chinese", "korean"
      ];
      const selector = "button, [role='button'], [aria-haspopup], [aria-expanded], [role='combobox']";
      const controls = Array.from(document.querySelectorAll(selector));
      const textOf = (element) => [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent
      ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const isVisible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom >= 0 &&
          rect.top <= window.innerHeight &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number.parseFloat(style.opacity || "1") > 0.05;
      };
      const flagCount = (value) => (value.match(/[\\u{1F1E6}-\\u{1F1FF}]{2}/gu) || []).length;

      return controls.map((element, index) => {
        const rect = element.getBoundingClientRect();
        const label = textOf(element) || element.tagName.toLowerCase();
        const lowerLabel = label.toLowerCase();
        const inNavigation = Boolean(element.closest("header, nav, [role='navigation']"));
        const localeLike = languageTerms.some((term) => lowerLabel.includes(term)) || flagCount(label) > 0;
        const menuLike = Boolean(
          element.getAttribute("aria-haspopup") ||
          element.getAttribute("aria-expanded") ||
          ["combobox", "button"].includes(element.getAttribute("role") || "")
        );
        const topChrome = rect.top < 180;
        const priority =
          (localeLike ? 0 : 20) +
          (menuLike ? 0 : 10) +
          (inNavigation ? 0 : 5) +
          (topChrome ? 0 : 3) +
          Math.round(rect.top / 100);

        return {
          index,
          label: label.slice(0, 120),
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") || undefined,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          visible: isVisible(element),
          include: isVisible(element) && label.trim().length > 0 && (localeLike || menuLike || inNavigation || topChrome),
          priority
        };
      }).filter((candidate) => candidate.include)
        .sort((left, right) => left.priority - right.priority || right.x - left.x || left.y - right.y)
        .slice(0, 10)
        .map(({ visible, include, priority, ...candidate }) => candidate);
    })()
  `);
}

async function inspectHoverCandidate(
  context: BrowserContext,
  target: WebTargetConfig,
  candidate: InteractionCandidate
): Promise<HoverStabilityIssue | undefined> {
  const probe = await context.newPage();

  try {
    await probe.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await probe.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    await waitForMeaningfulBodyText(probe, 4_000);

    const locator = probe.locator("button, [role='button'], [aria-haspopup], [aria-expanded], [role='combobox']").nth(candidate.index);
    await locator.click({ timeout: 4_000 }).catch(async () => {
      await locator.hover({ timeout: 4_000 });
    });
    await probe.waitForTimeout(250);

    const options = await collectVisibleMenuOptions(probe, candidate);
    if (options.length < 2) return undefined;

    const exclusionRect = unionRects(options.map((option) => option.rect));
    const baseline = await collectComparableLayoutBoxes(probe, exclusionRect);
    let worst: HoverStabilityIssue | undefined;

    for (const option of options.slice(0, 6)) {
      await probe.mouse.move(option.rect.x + option.rect.width / 2, option.rect.y + option.rect.height / 2);
      await probe.waitForTimeout(180);

      const after = await collectComparableLayoutBoxes(probe, exclusionRect);
      const comparison = compareLayoutBoxes(baseline, after);
      if (comparison.movedElements === 0) continue;
      if (
        comparison.movedElements < 3 &&
        comparison.maxDeltaY < 6 &&
        comparison.maxDeltaX < 6 &&
        comparison.maxSizeDelta < 6
      ) {
        continue;
      }

      const issue: HoverStabilityIssue = {
        triggerLabel: candidate.label,
        triggerTag: candidate.tag,
        optionLabel: option.label,
        movedElements: comparison.movedElements,
        maxDeltaX: comparison.maxDeltaX,
        maxDeltaY: comparison.maxDeltaY,
        maxSizeDelta: comparison.maxSizeDelta,
        evidence: comparison.evidence
      };

      if (!worst || issue.maxDeltaY + issue.maxSizeDelta > worst.maxDeltaY + worst.maxSizeDelta) {
        worst = issue;
      }
    }

    return worst;
  } catch {
    return undefined;
  } finally {
    await probe.close().catch(() => undefined);
  }
}

interface VisibleMenuOption {
  label: string;
  rect: { x: number; y: number; width: number; height: number };
}

async function collectVisibleMenuOptions(page: Page, trigger: InteractionCandidate): Promise<VisibleMenuOption[]> {
  return page.evaluate((candidate: InteractionCandidate): VisibleMenuOption[] => {
    const selector = [
      "[role='menuitem']",
      "[role='menuitemradio']",
      "[role='menuitemcheckbox']",
      "[role='option']",
      "button",
      "[role='button']",
      "a[href]"
    ].join(",");
    const textOf = (element: Element) => [
      element.getAttribute("aria-label"),
      element.getAttribute("title"),
      element.textContent
    ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    const isVisible = (element: Element, rect: DOMRect) => {
      const style = window.getComputedStyle(element);
      return rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom >= 0 &&
        rect.top <= window.innerHeight &&
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number.parseFloat(style.opacity || "1") > 0.05;
    };
    const triggerCenterX = candidate.x + candidate.width / 2;
    const triggerCenterY = candidate.y + candidate.height / 2;

    return Array.from(document.querySelectorAll(selector)).map((element) => {
      const rect = element.getBoundingClientRect();
      const label = textOf(element);
      const centerX = rect.x + rect.width / 2;
      const centerY = rect.y + rect.height / 2;
      const distance = Math.hypot(centerX - triggerCenterX, centerY - triggerCenterY);
      const likelyPopupOption =
        distance < 420 &&
        rect.y >= candidate.y - 24 &&
        Math.abs(centerX - triggerCenterX) < Math.max(260, candidate.width * 4) &&
        !(Math.abs(rect.x - candidate.x) < 2 && Math.abs(rect.y - candidate.y) < 2);

      return {
        label: label.slice(0, 120),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        },
        visible: isVisible(element, rect),
        include: label.length > 0 && likelyPopupOption && isVisible(element, rect),
        distance
      };
    }).filter((option) => option.include)
      .sort((left, right) => left.distance - right.distance || left.rect.y - right.rect.y)
      .slice(0, 12)
      .map(({ visible, include, distance, ...option }) => option);
  }, trigger);
}

interface ComparableLayoutBox {
  key: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

async function collectComparableLayoutBoxes(
  page: Page,
  exclusionRect?: VisibleMenuOption["rect"]
): Promise<ComparableLayoutBox[]> {
  return page.evaluate((excluded: VisibleMenuOption["rect"] | undefined): ComparableLayoutBox[] => {
    const selector = "header, nav, main, section, article, h1, h2, h3, p, a[href], button, [role='button']";
    const counts = new Map<string, number>();
    const textOf = (element: Element) => [
      element.getAttribute("aria-label"),
      element.getAttribute("title"),
      element.textContent,
      element.tagName.toLowerCase()
    ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    const intersects = (rect: DOMRect, other?: { x: number; y: number; width: number; height: number }) => {
      if (!other) return false;
      return rect.left < other.x + other.width &&
        rect.right > other.x &&
        rect.top < other.y + other.height &&
        rect.bottom > other.y;
    };

    return Array.from(document.querySelectorAll(selector)).flatMap((element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      if (rect.width < 8 || rect.height < 8) return [];
      if (rect.bottom < 0 || rect.top > window.innerHeight) return [];
      if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity || "1") <= 0.05) return [];
      if (intersects(rect, excluded)) return [];

      const base = `${element.tagName.toLowerCase()}:${textOf(element).slice(0, 90)}`;
      const count = counts.get(base) || 0;
      counts.set(base, count + 1);

      return [{
        key: `${base}:${count}`,
        label: textOf(element).slice(0, 90),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }];
    }).slice(0, 260);
  }, exclusionRect);
}

function compareLayoutBoxes(
  before: ComparableLayoutBox[],
  after: ComparableLayoutBox[]
): { movedElements: number; maxDeltaX: number; maxDeltaY: number; maxSizeDelta: number; evidence: string[] } {
  const afterByKey = new Map(after.map((box) => [box.key, box]));
  const moved: string[] = [];
  let maxDeltaX = 0;
  let maxDeltaY = 0;
  let maxSizeDelta = 0;

  for (const box of before) {
    const next = afterByKey.get(box.key);
    if (!next) continue;

    const deltaX = Math.abs(next.x - box.x);
    const deltaY = Math.abs(next.y - box.y);
    const sizeDelta = Math.max(Math.abs(next.width - box.width), Math.abs(next.height - box.height));
    if (deltaX < 3 && deltaY < 3 && sizeDelta < 3) continue;

    maxDeltaX = Math.max(maxDeltaX, deltaX);
    maxDeltaY = Math.max(maxDeltaY, deltaY);
    maxSizeDelta = Math.max(maxSizeDelta, sizeDelta);
    moved.push(`"${box.label}" moved ${deltaX}px x, ${deltaY}px y, size delta ${sizeDelta}px`);
  }

  return {
    movedElements: moved.length,
    maxDeltaX,
    maxDeltaY,
    maxSizeDelta,
    evidence: moved.slice(0, 6)
  };
}

function unionRects(rects: VisibleMenuOption["rect"][]): VisibleMenuOption["rect"] | undefined {
  if (rects.length === 0) return undefined;

  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  const margin = 8;

  return {
    x: Math.max(0, left - margin),
    y: Math.max(0, top - margin),
    width: right - left + margin * 2,
    height: bottom - top + margin * 2
  };
}

async function clickWithTransitionMetrics(
  context: BrowserContext,
  page: Page,
  locator: Locator,
  candidate?: InteractionCandidate
): Promise<InteractionPerformanceMetrics> {
  const cpuThrottleRate = 4;
  const monitorDurationMs = 1_200;
  const cdp = await context.newCDPSession(page).catch(() => undefined);
  const measuredThrottleRate = cdp ? cpuThrottleRate : 1;

  await cdp?.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottleRate }).catch(() => undefined);

  try {
    await startTransitionFrameMonitor(page, monitorDurationMs);
    await clickLocatorWithAnimationFallback(page, locator, clickTimeoutForCandidate(candidate), candidate);
    await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
    await waitForTransitionFrameMonitor(page, monitorDurationMs + 400);

    return await readTransitionFrameMetrics(page, measuredThrottleRate);
  } finally {
    await cdp?.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => undefined);
  }
}

async function startTransitionFrameMonitor(page: Page, durationMs: number): Promise<void> {
  await page.evaluate(`
    (() => {
      const duration = ${JSON.stringify(durationMs)};
      const frameState = {
        startedAt: performance.now(),
        ended: false,
        frameIntervals: [],
        previousTimestamp: performance.now()
      };
      window.__qaunxiTransitionFrames = frameState;

      const step = (timestamp) => {
        frameState.frameIntervals.push(timestamp - frameState.previousTimestamp);
        frameState.previousTimestamp = timestamp;

        if (timestamp - frameState.startedAt < duration) {
          window.requestAnimationFrame(step);
          return;
        }

        frameState.ended = true;
      };

      window.requestAnimationFrame(step);
    })()
  `);
}

async function waitForTransitionFrameMonitor(page: Page, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const ended = await page.evaluate<boolean>(`
      (() => {
        const state = window.__qaunxiTransitionFrames;
        return !state || state.ended === true;
      })()
    `).catch(() => true);
    if (ended) return;
    await page.waitForTimeout(50);
  }
}

async function readTransitionFrameMetrics(
  page: Page,
  cpuThrottleRate: number
): Promise<InteractionPerformanceMetrics> {
  const frameIntervals = await page.evaluate<number[] | null>(`
    (() => {
      const state = window.__qaunxiTransitionFrames;
      return state && Array.isArray(state.frameIntervals) ? state.frameIntervals : null;
    })()
  `).catch(() => null);

  if (!frameIntervals || frameIntervals.length === 0) {
    return {
      tested: false,
      unavailableReason: "frame monitor unavailable after click, usually because the page performed a full document navigation",
      cpuThrottleRate,
      durationMs: 0,
      frameCount: 0,
      averageFps: 0,
      worstFrameMs: 0,
      longFramesOver50Ms: 0
    };
  }

  const validFrames = frameIntervals.filter((value) => Number.isFinite(value) && value >= 0);
  const durationMs = validFrames.reduce((sum, value) => sum + value, 0);
  const worstFrameMs = validFrames.length > 0 ? Math.max(...validFrames) : 0;

  return {
    tested: true,
    cpuThrottleRate,
    durationMs: Math.round(durationMs),
    frameCount: validFrames.length,
    averageFps: durationMs > 0 ? Math.round((validFrames.length / durationMs) * 100_000) / 100 : 0,
    worstFrameMs: Math.round(worstFrameMs),
    longFramesOver50Ms: validFrames.filter((value) => value > 50).length
  };
}

function isSafeInteractionCandidate(baseUrl: string, candidate: InteractionCandidate): boolean {
  const label = candidate.label.toLowerCase();
  const unsafe = [
    "delete",
    "remove",
    "logout",
    "log out",
    "sign out",
    "pay",
    "purchase",
    "checkout",
    "subscribe",
    "confirm",
    "submit"
  ];
  if (unsafe.some((word) => label.includes(word))) return false;

  if (candidate.href) {
    try {
      const base = new URL(baseUrl);
      const href = new URL(candidate.href, baseUrl);
      if (href.protocol !== "http:" && href.protocol !== "https:") return false;
      if (href.origin !== base.origin) return false;
      if (normalizeUrl(href.href) === normalizeUrl(base.href)) return false;
    } catch {
      return false;
    }
  }

  return candidate.label.trim().length > 0;
}

async function visibleTextSample(page: Page): Promise<string> {
  return page.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 3_000));
}

async function collectVisualDomSnapshot(page: Page): Promise<DomSnapshot> {
  const script = `
    (() => {
      const text = (document.body && document.body.innerText ? document.body.innerText : "").replace(/\\s+/g, " ").trim();
      const textOf = (element) => [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent
      ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const hasInputLabel = (element) => {
        const id = element.getAttribute("id");
        const aria = element.getAttribute("aria-label") || element.getAttribute("aria-labelledby");
        const wrapped = element.closest("label");
        const external = id ? document.querySelector("label[for=\\"" + CSS.escape(id) + "\\"]") : null;
        return Boolean(aria || wrapped || external);
      };
      const images = Array.from(document.images);
      const buttons = Array.from(document.querySelectorAll("button, [role='button']"));
      const inputs = Array.from(document.querySelectorAll("input, textarea, select"));

      return {
        title: document.title,
        finalUrl: window.location.href,
        h1: Array.from(document.querySelectorAll("h1")).map((node) => (node.textContent || "").trim()).filter(Boolean),
        textLength: text.length,
        visibleTextSample: text.slice(0, 20000),
        imageCount: images.length,
        imagesMissingAlt: images.filter((image) => !image.hasAttribute("alt")).length,
        buttonCount: buttons.length,
        unnamedButtons: buttons.filter((button) => textOf(button).length === 0).length,
        inputCount: inputs.length,
        unlabeledInputs: inputs.filter((input) => !hasInputLabel(input)).length,
        tinyTapTargets: 0,
        tinyTapTargetDetails: [],
        textOverlaps: [],
        mutedImages: [],
        duplicateVisuals: [],
        heavyEffects: [],
        layoutImbalances: [],
        navigationClutter: [],
        navigationItems: [],
        menuToggleCandidates: [],
        confusingCopy: [],
        copySurfaces: [],
        interactionCandidates: [],
        hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth
      };
    })()
  `;

  return page.evaluate(script);
}

async function inspectMenuToggleDisclosures(
  context: BrowserContext,
  target: WebTargetConfig,
  toggles: DomSnapshot["menuToggleCandidates"],
  checks: ChecksConfig
): Promise<DomSnapshot["menuToggleCandidates"]> {
  if (toggles.length === 0) return toggles;

  const inspected: DomSnapshot["menuToggleCandidates"] = [];

  for (const toggle of toggles.slice(0, checks.maxMenuToggles)) {
    const probe = await context.newPage();

    try {
      await probe.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await probe.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      await waitForMeaningfulBodyText(probe, 4_000);
      const before = await collectVisibleActionLabels(probe);
      await clickMenuToggle(probe, toggle);
      await probe.waitForTimeout(350);
      const after = await collectVisibleActionLabels(probe);
      const beforeSet = new Set(before);
      const revealedLabels = after.filter((label) => !beforeSet.has(label));

      inspected.push({
        ...toggle,
        revealedLabels
      });
    } catch (error) {
      inspected.push({
        ...toggle,
        revealedLabels: [],
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      await probe.close().catch(() => undefined);
    }
  }

  return inspected;
}

async function clickMenuToggle(page: Page, toggle: DomSnapshot["menuToggleCandidates"][number]): Promise<void> {
  if (toggle.label.trim()) {
    const byRole = page.getByRole("button", { name: exactAccessibleName(toggle.label) }).first();
    if (await byRole.count().catch(() => 0) > 0) {
      await clickLocatorWithAnimationFallback(page, byRole, 4_000);
      return;
    }
  }

  await page.mouse.click(toggle.x + toggle.width / 2, toggle.y + toggle.height / 2);
}

async function collectVisibleActionLabels(page: Page): Promise<string[]> {
  return page.evaluate<string[]>(`
    (() => {
      const normalize = (label) => label
        .replace(/[\\u{1F1E6}-\\u{1F1FF}]/gu, "")
        .replace(/[^A-Za-zÀ-ž0-9 ]+/g, "")
        .replace(/\\s+/g, " ")
        .trim()
        .toLowerCase();
      const textOf = (element) => [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent,
        element.getAttribute("href")
      ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom >= 0 &&
          rect.top <= window.innerHeight &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number.parseFloat(style.opacity || "1") > 0.05;
      };
      const selector = [
        "a[href]",
        "button",
        "[role='button']",
        "[role='menuitem']",
        "[role='option']",
        "[role='link']"
      ].join(",");

      return Array.from(document.querySelectorAll(selector))
        .filter(visible)
        .map((element) => normalize(textOf(element)))
        .filter((label) => label.length > 0)
        .filter((label, index, labels) => labels.indexOf(label) === index)
        .slice(0, 80);
    })()
  `);
}

function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function normalizeActionLabel(label: string): string {
  return label
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "")
    .replace(/[^A-Za-zÀ-ž0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function runInteractions(page: Page, interactions: InteractionStep[]): Promise<string[]> {
  const errors: string[] = [];

  for (const step of interactions) {
    try {
      switch (step.kind) {
        case "click":
          await page.locator(step.selector).click({ timeout: step.timeoutMs ?? 10_000 });
          break;
        case "fill":
          await page.locator(step.selector).fill(step.value, { timeout: step.timeoutMs ?? 10_000 });
          break;
        case "press":
          await page.locator(step.selector).press(step.key, { timeout: step.timeoutMs ?? 10_000 });
          break;
        case "wait":
          await page.waitForTimeout(step.ms);
          break;
        case "waitForUrl":
          await page.waitForURL(step.url, { timeout: step.timeoutMs ?? 10_000 });
          break;
      }
    } catch (error) {
      errors.push(`Interaction ${describeStep(step)} failed: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
  }

  return errors;
}

async function collectDomSnapshot(page: Page, minTapTargetSize: number): Promise<DomSnapshot> {
  const script = `
    (() => {
      const tapTargetSize = ${JSON.stringify(minTapTargetSize)};
      const text = document.body && document.body.innerText ? document.body.innerText : "";
      const images = Array.from(document.images);
      const buttons = Array.from(document.querySelectorAll("button, [role='button']"));
      const inputs = Array.from(document.querySelectorAll("input, textarea, select"));
      const interactive = Array.from(
        document.querySelectorAll("button, [role='button'], a[href], input, textarea, select")
      );

      const textOf = (element) => [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent
      ].filter(Boolean).join(" ").trim();

      const hasInputLabel = (element) => {
        const id = element.getAttribute("id");
        const aria = element.getAttribute("aria-label") || element.getAttribute("aria-labelledby");
        const wrapped = element.closest("label");
        const external = id ? document.querySelector("label[for=\\"" + CSS.escape(id) + "\\"]") : null;
        return Boolean(aria || wrapped || external);
      };

      const tinyTapTargetElements = interactive.filter((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        return rect.width < tapTargetSize || rect.height < tapTargetSize;
      });

      const describeElement = (element) => {
        const rect = element.getBoundingClientRect();
        const label = textOf(element) || element.getAttribute("href") || element.tagName.toLowerCase();
        return {
          label: label.slice(0, 80),
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") || undefined,
          href: element.getAttribute("href") || undefined,
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
      };

      const roundRect = (rect) => ({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      });

      const isVisibleElement = (element) => {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        const style = window.getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden") return false;
        if (Number.parseFloat(style.opacity || "1") <= 0.05) return false;
        return true;
      };
      const isFixedConsentNotice = (element) => {
        let candidate = element.closest("[role='dialog'], [role='alertdialog'], [aria-live], [data-cookie], [data-consent], [data-privacy], .cookie, .cookies, .consent, .privacy") || element;

        for (let depth = 0; candidate && depth < 6; depth += 1) {
          const rect = candidate.getBoundingClientRect();
          const style = window.getComputedStyle(candidate);
          const edgePinned = rect.top <= 4 || rect.bottom >= window.innerHeight - 4;

          if (style.position === "fixed" && edgePinned) {
            const className = typeof candidate.className === "string" ? candidate.className : "";
            const label = [
              candidate.getAttribute("aria-label"),
              candidate.getAttribute("id"),
              className,
              candidate.textContent
            ].filter(Boolean).join(" ").toLowerCase();
            return /cookie|cookies|consent|privacy|gdpr|tracking|accept|decline/.test(label);
          }

          candidate = candidate.parentElement;
        }

        return false;
      };

      const textBoxesAtScrollPositions = () => {
        const originalY = window.scrollY;
        const maxScroll = Math.max(0, document.documentElement.scrollHeight - document.documentElement.clientHeight);
        const positions = Array.from(new Set([
          0,
          Math.round(maxScroll * 0.25),
          Math.round(maxScroll * 0.5),
          Math.round(maxScroll * 0.75),
          maxScroll
        ])).filter((position) => Number.isFinite(position));
        const overlaps = [];

        for (const scrollY of positions) {
          window.scrollTo(0, scrollY);
          const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
          const boxes = [];
          let node;

          while ((node = walker.nextNode()) && boxes.length < 220) {
            const text = (node.textContent || "").replace(/\\s+/g, " ").trim();
            if (text.length < 2) continue;
            const parent = node.parentElement;
            if (!parent || !isVisibleElement(parent)) continue;
            if (isFixedConsentNotice(parent)) continue;

            const range = document.createRange();
            range.selectNodeContents(node);
            const rects = Array.from(range.getClientRects());
            range.detach();

            for (const rect of rects) {
              if (rect.width < 8 || rect.height < 8) continue;
              if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
              boxes.push({
                text: text.slice(0, 80),
                element: parent,
                rect
              });
            }
          }

          for (let left = 0; left < boxes.length; left += 1) {
            for (let right = left + 1; right < boxes.length; right += 1) {
              const first = boxes[left];
              const second = boxes[right];
              if (first.element === second.element) continue;
              if (first.element.contains(second.element) || second.element.contains(first.element)) continue;
              const overlapLeft = Math.max(first.rect.left, second.rect.left);
              const overlapRight = Math.min(first.rect.right, second.rect.right);
              const overlapTop = Math.max(first.rect.top, second.rect.top);
              const overlapBottom = Math.min(first.rect.bottom, second.rect.bottom);
              const overlapWidth = overlapRight - overlapLeft;
              const overlapHeight = overlapBottom - overlapTop;

              if (overlapWidth >= 6 && overlapHeight >= 6) {
                overlaps.push({
                  scrollY,
                  firstText: first.text,
                  secondText: second.text,
                  firstRect: roundRect(first.rect),
                  secondRect: roundRect(second.rect),
                  overlapWidth: Math.round(overlapWidth),
                  overlapHeight: Math.round(overlapHeight)
                });
              }

              if (overlaps.length >= 10) {
                window.scrollTo(0, originalY);
                return overlaps;
              }
            }
          }
        }

        window.scrollTo(0, originalY);
        return overlaps;
      };

      const effectiveOpacity = (element) => {
        let opacity = 1;
        let current = element;
        while (current && current.nodeType === Node.ELEMENT_NODE) {
          const style = window.getComputedStyle(current);
          opacity *= Number.parseFloat(style.opacity || "1");
          current = current.parentElement;
        }
        return Math.round(opacity * 100) / 100;
      };

      const mutedImages = images.map((image) => {
        const rect = image.getBoundingClientRect();
        const style = window.getComputedStyle(image);
        return {
          src: image.currentSrc || image.src,
          alt: image.getAttribute("alt") || undefined,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          opacity: effectiveOpacity(image),
          filter: style.filter || "none",
          mixBlendMode: style.mixBlendMode || "normal"
        };
      }).filter((image) => {
        const area = image.width * image.height;
        const hasFilter = image.filter !== "none" && image.filter !== "" && !image.filter.startsWith("drop-shadow(");
        const hasBlend = image.mixBlendMode !== "normal";
        return area >= 2400 && (image.opacity < 0.85 || hasFilter || hasBlend);
      }).slice(0, 10);

      const normalizeMediaUrl = (src) => {
        try {
          const url = new URL(src, window.location.href);
          return (url.pathname.split("/").pop() || url.pathname || url.href).toLowerCase();
        } catch {
          return String(src).split("?")[0].split("#")[0].split("/").pop().toLowerCase();
        }
      };

      const extractBackgroundUrls = (value) => {
        const urls = [];
        const pattern = /url\\((?:"([^"]+)"|'([^']+)'|([^)]*?))\\)/g;
        let match = pattern.exec(value);
        while (match) {
          const raw = (match[1] || match[2] || match[3] || "").trim();
          if (raw && raw !== "none") {
            urls.push(raw);
          }
          match = pattern.exec(value);
        }
        return urls;
      };

      const sectionContainers = Array.from(document.querySelectorAll("section, header, footer, main, article"));
      const nearestSection = (element) => {
        let current = element;
        while (current && current.nodeType === Node.ELEMENT_NODE) {
          const tag = current.tagName.toLowerCase();
          if (["section", "header", "footer", "main", "article"].includes(tag)) return current;
          current = current.parentElement;
        }
        return document.body;
      };
      const mediaSection = (element) => {
        const section = nearestSection(element);
        const index = sectionContainers.indexOf(section);
        const tag = section.tagName ? section.tagName.toLowerCase() : "body";
        return {
          key: tag + ":" + (index >= 0 ? index : "body"),
          label: (textOf(section) || tag).replace(/\\s+/g, " ").trim().slice(0, 120)
        };
      };
      const toMediaItem = (element, src, sourceType) => {
        const rect = element.getBoundingClientRect();
        const section = mediaSection(element);
        const label = textOf(element) || element.getAttribute("alt") || element.getAttribute("aria-label") || element.tagName.toLowerCase();
        return {
          key: normalizeMediaUrl(src),
          src: (() => {
            try {
              return new URL(src, window.location.href).href;
            } catch {
              return String(src);
            }
          })(),
          sectionKey: section.key,
          sectionLabel: section.label,
          sourceType,
          label: label.replace(/\\s+/g, " ").trim().slice(0, 80),
          tag: element.tagName.toLowerCase(),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
      };
      const imageMediaItems = images
        .filter((image) => isVisibleElement(image))
        .map((image) => toMediaItem(image, image.currentSrc || image.src, "img"));
      const backgroundMediaItems = Array.from(document.querySelectorAll("*")).flatMap((element) => {
        if (!isVisibleElement(element)) return [];
        const rect = element.getBoundingClientRect();
        if (rect.width < 64 || rect.height < 64) return [];
        const style = window.getComputedStyle(element);
        if (!style.backgroundImage || style.backgroundImage === "none") return [];
        return extractBackgroundUrls(style.backgroundImage).map((src) => toMediaItem(element, src, "background"));
      });
      const mediaItems = [...imageMediaItems, ...backgroundMediaItems].filter((item) => {
        const area = item.width * item.height;
        return item.key && item.width >= 64 && item.height >= 64 && area >= 12000;
      });
      const visualGroups = mediaItems.reduce((groups, item) => {
        const groupKey = item.sectionKey + ":" + item.key;
        const group = groups.get(groupKey) || [];
        group.push(item);
        groups.set(groupKey, group);
        return groups;
      }, new Map());
      const duplicateVisuals = Array.from(visualGroups.values())
        .filter((group) => group.length > 1)
        .map((group) => ({
          src: group[0].src,
          occurrenceCount: group.length,
          sectionLabel: group[0].sectionLabel,
          items: group.map(({ sourceType, label, tag, x, y, width, height }) => ({
            sourceType,
            label,
            tag,
            x,
            y,
            width,
            height
          })).slice(0, 6)
        }))
        .slice(0, 8);

      const heavyEffects = Array.from(document.querySelectorAll("*")).map((element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        const areaRatio = (rect.width * rect.height) / Math.max(1, window.innerWidth * window.innerHeight);
        const backdropFilter = style.backdropFilter || "none";
        const filter = style.filter || "none";
        const hasBackdrop = backdropFilter !== "none" && backdropFilter !== "";
        const hasFilter = filter !== "none" && filter !== "" && !filter.startsWith("drop-shadow(");
        const hasOngoingAnimation = style.animationName !== "none" && style.animationIterationCount === "infinite";
        const hasLongTransition = style.transitionDuration.split(",").some((duration) => Number.parseFloat(duration) > 0.2);
        const fixedOrSticky = style.position === "fixed" || style.position === "sticky";

        return {
          label: textOf(element).slice(0, 80) || element.getAttribute("aria-label") || element.tagName.toLowerCase(),
          tag: element.tagName.toLowerCase(),
          position: style.position,
          areaRatio: Math.round(areaRatio * 100) / 100,
          filter,
          backdropFilter,
          animationName: style.animationName,
          transitionDuration: style.transitionDuration,
          include:
            rect.width >= 20 &&
            rect.height >= 20 &&
            areaRatio >= 0.05 &&
            ((fixedOrSticky && (hasBackdrop || hasLongTransition)) || hasFilter || (areaRatio >= 0.25 && hasOngoingAnimation))
        };
      }).filter((effect) => effect.include).slice(0, 10).map(({ include, ...effect }) => effect);

      const layoutImbalances = images.map((image) => {
        const imageRect = image.getBoundingClientRect();
        if (imageRect.width < 80 || imageRect.height < 80) return undefined;

        const isFramedImageContainer = (element) => {
          const style = window.getComputedStyle(element);
          const borderWidth =
            Number.parseFloat(style.borderTopWidth || "0") +
            Number.parseFloat(style.borderRightWidth || "0") +
            Number.parseFloat(style.borderBottomWidth || "0") +
            Number.parseFloat(style.borderLeftWidth || "0");
          const borderRadius = Number.parseFloat(style.borderTopLeftRadius || "0");
          const hasBackground = style.backgroundColor &&
            style.backgroundColor !== "transparent" &&
            style.backgroundColor !== "rgba(0, 0, 0, 0)";
          return borderWidth > 0 || borderRadius > 0 || hasBackground || style.overflow === "hidden";
        };

        const immediateContainer = image.parentElement;
        let bestContainer = immediateContainer;
        if (immediateContainer && !isFramedImageContainer(immediateContainer)) {
          let container = immediateContainer;
          for (let depth = 0; container && depth < 6; depth += 1) {
            const tag = container.tagName.toLowerCase();
            if (["section", "main", "body"].includes(tag)) break;
            const rect = container.getBoundingClientRect();
            if (rect.width * rect.height >= imageRect.width * imageRect.height * 3) {
              bestContainer = container;
            }
            container = container.parentElement;
          }
        }

        if (!bestContainer) return undefined;
        const containerRect = bestContainer.getBoundingClientRect();
        const containerArea = containerRect.width * containerRect.height;
        const imageArea = imageRect.width * imageRect.height;
        const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
        const imageAreaRatio = imageArea / Math.max(1, containerArea);
        const emptyAreaRatio = Math.max(0, 1 - imageAreaRatio);

        if (containerArea < viewportArea * 0.25 || imageAreaRatio > 0.16 || emptyAreaRatio < 0.72) {
          return undefined;
        }

        return {
          imageAlt: image.getAttribute("alt") || undefined,
          imageSrc: image.currentSrc || image.src,
          imageRect: roundRect(imageRect),
          containerRect: roundRect(containerRect),
          imageAreaRatio: Math.round(imageAreaRatio * 100) / 100,
          emptyAreaRatio: Math.round(emptyAreaRatio * 100) / 100
        };
      }).filter(Boolean).slice(0, 10);

      const languageTerms = [
        "language", "english", "nederlands", "dutch", "greek", "deutsch", "francais", "français",
        "espanol", "español", "italiano", "portugues", "português", "japanese", "hebrew",
        "russian", "chinese", "korean"
      ];
      const normalizeControlLabel = (label) => label
        .replace(/[\\u{1F1E6}-\\u{1F1FF}]/gu, "")
        .replace(/[^A-Za-zÀ-ž0-9 ]+/g, "")
        .replace(/\\s+/g, " ")
        .trim()
        .toLowerCase();
      const localeMatchTerms = (normalizedLabel) => languageTerms
        .filter((term) => term !== "language" && normalizedLabel.includes(term));
      const isLocaleLabel = (label, normalizedLabel) => {
        const flagCount = (label.match(/[\\u{1F1E6}-\\u{1F1FF}]{2}/gu) || []).length;
        return localeMatchTerms(normalizedLabel).length > 0 || normalizedLabel.includes("language") || flagCount > 0;
      };
      const isMenuToggleLabel = (element, label, normalizedLabel) => {
        const ariaControls = element.getAttribute("aria-controls") || "";
        const ariaHasPopup = element.getAttribute("aria-haspopup") || "";
        const glyphMenu = /☰|≡|menu/i.test(label);
        return glyphMenu ||
          /\\b(menu|navigation|nav|open menu|open navigation)\\b/i.test(label) ||
          /menu|nav/i.test(ariaControls) ||
          /menu|dialog|true/i.test(ariaHasPopup);
      };
      const isBrandLikeLabel = (label, normalizedLabel) => {
        const titleParts = (document.title || "")
          .split(/[-|–—:]/)
          .map((part) => normalizeControlLabel(part))
          .filter(Boolean);
        const h1 = Array.from(document.querySelectorAll("h1"))
          .map((node) => normalizeControlLabel(node.textContent || ""))
          .filter(Boolean);
        return normalizedLabel.length > 0 &&
          (titleParts.some((part) => part === normalizedLabel) || h1.some((heading) => heading === normalizedLabel));
      };
      const menuCandidateControls = Array.from(document.querySelectorAll("button, [role='button'], [aria-haspopup], [aria-expanded]"))
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          if (rect.top > Math.min(160, window.innerHeight * 0.35)) return false;
          const label = textOf(element).replace(/\\s+/g, " ").trim();
          return isMenuToggleLabel(element, label, normalizeControlLabel(label));
        });
      const navigationControls = Array.from(new Set([
        ...Array.from(document.querySelectorAll("header, nav, [role='navigation']"))
          .flatMap((container) => Array.from(container.querySelectorAll("a[href], button, [role='button'], [aria-haspopup], [aria-expanded], [role='combobox'], select"))),
        ...menuCandidateControls
      ]));
      const navigationItems = navigationControls.map((element) => {
        const rect = element.getBoundingClientRect();
        const label = textOf(element).replace(/\\s+/g, " ").trim();
        const normalizedLabel = normalizeControlLabel(label);
        const style = window.getComputedStyle(element);
        const visible = rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom >= 0 &&
          rect.top <= window.innerHeight &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number.parseFloat(style.opacity || "1") > 0.05;

        return {
          label: label.slice(0, 120),
          normalizedLabel,
          tag: element.tagName.toLowerCase(),
          href: element.getAttribute("href") || undefined,
          role: element.getAttribute("role") || undefined,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          isLocaleControl: isLocaleLabel(label, normalizedLabel),
          isMenuToggle: isMenuToggleLabel(element, label, normalizedLabel),
          isBrandLike: isBrandLikeLabel(label, normalizedLabel),
          visible,
          include: visible && (label.length > 0 || element.tagName.toLowerCase() === "button")
        };
      }).filter((item) => item.include)
        .slice(0, 80)
        .map(({ visible, include, ...item }) => item);
      const menuToggleCandidates = navigationItems
        .filter((item) => item.isMenuToggle)
        .map((item) => ({
          label: item.label,
          tag: item.tag,
          role: item.role,
          x: item.x,
          y: item.y,
          width: item.width,
          height: item.height
        }))
        .slice(0, 8);
      const navigationClutter = Array.from(document.querySelectorAll("header, nav, [role='navigation']")).map((container) => {
        const containerRect = container.getBoundingClientRect();
        if (containerRect.width < 80 || containerRect.height < 24) return undefined;

        const controls = Array.from(container.querySelectorAll("a[href], button, [role='button'], select"))
          .map((element) => {
            const rect = element.getBoundingClientRect();
            const label = textOf(element).replace(/\\s+/g, " ").trim();
            const style = window.getComputedStyle(element);
            const visible = rect.width > 0 &&
              rect.height > 0 &&
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              Number.parseFloat(style.opacity || "1") > 0.05;
            const normalizedLabel = label
              ? normalizeControlLabel(label)
              : "";
            const matchedLocaleTerms = localeMatchTerms(normalizedLabel);
            const localeLike = isLocaleLabel(label, normalizedLabel);
            return {
              label,
              tag: element.tagName.toLowerCase(),
              normalizedLabel,
              width: rect.width,
              visible,
              localeLike,
              matchedLocaleTerms
            };
          })
          .filter((control) => control.visible && control.label.length > 0);

        const localeControls = controls.filter((control) => control.localeLike);
        const labelCounts = localeControls.reduce((counts, control) => {
          if (!control.normalizedLabel) return counts;
          counts.set(control.normalizedLabel, (counts.get(control.normalizedLabel) || 0) + 1);
          return counts;
        }, new Map());
        const duplicatedControlLabels = Array.from(labelCounts.entries())
          .filter(([, count]) => count > 1)
          .map(([label]) => label);
        const localeTermCounts = localeControls.flatMap((control) => control.matchedLocaleTerms)
          .reduce((counts, term) => {
            counts.set(term, (counts.get(term) || 0) + 1);
            return counts;
          }, new Map());
        const duplicatedLocaleTerms = Array.from(localeTermCounts.entries())
          .filter(([, count]) => count > 1)
          .map(([term]) => term);
        const duplicateLabels = Array.from(new Set([...duplicatedControlLabels, ...duplicatedLocaleTerms]));
        const localeControlWidth = localeControls.reduce((sum, control) => sum + control.width, 0);
        const localeControlWidthRatio = localeControlWidth / Math.max(1, window.innerWidth);

        if (duplicateLabels.length === 0 && localeControls.length <= 2 && localeControlWidthRatio <= 0.16) {
          return undefined;
        }

        return {
          containerTag: container.tagName.toLowerCase(),
          containerLabel: textOf(container).slice(0, 120) || container.tagName.toLowerCase(),
          duplicateLabels,
          localeControlCount: localeControls.length,
          localeControlLabels: localeControls.map((control) => control.label.slice(0, 80)).slice(0, 8),
          nativeSelectorLabels: localeControls
            .filter((control) => control.tag === "select")
            .map((control) => control.label.slice(0, 80))
            .slice(0, 8),
          localeControlWidthRatio: Math.round(localeControlWidthRatio * 100) / 100,
          containerWidth: Math.round(containerRect.width),
          viewportWidth: window.innerWidth
        };
      }).filter(Boolean).slice(0, 8);

      const copyTerms = [
        { phrase: "local guest progress", category: "technical" },
        { phrase: "local-first", category: "technical" },
        { phrase: "server writes", category: "technical" },
        { phrase: "server storage", category: "technical" },
        { phrase: "account-based", category: "technical" },
        { phrase: "client-side", category: "technical" },
        { phrase: "backend", category: "technical" },
        { phrase: "api", category: "technical" },
        { phrase: "conversion path", category: "business" },
        { phrase: "funnel", category: "business" },
        { phrase: "monetization", category: "business" },
        { phrase: "learn first", category: "business" },
        { phrase: "sign up later", category: "business" },
        { phrase: "free content builds trust", category: "business" },
        { phrase: "built to sell", category: "business" },
        { phrase: "sell the coach", category: "business" },
        { phrase: "pays the bills", category: "business" },
        { phrase: "retention strategy", category: "business" },
        { phrase: "kpi", category: "business" }
      ];
      const normalizedText = text.replace(/\\s+/g, " ").trim();
      const lowerText = normalizedText.toLowerCase();
      const termCopy = copyTerms.flatMap((term) => {
        const index = lowerText.indexOf(term.phrase);
        if (index < 0) return [];
        const start = Math.max(0, index - 80);
        const end = Math.min(normalizedText.length, index + term.phrase.length + 120);
        return [{
          phrase: term.phrase,
          category: term.category,
          snippet: normalizedText.slice(start, end)
        }];
      });
      const metaPositioningText = [
        document.title,
        ...Array.from(document.querySelectorAll('meta[name="description"], meta[property="og:description"]'))
          .map((node) => node.getAttribute("content") || ""),
        ...Array.from(document.querySelectorAll("h1")).map((node) => node.textContent || "")
      ].join(" ").replace(/\\s+/g, " ").trim();
      const lowerPositioningText = metaPositioningText.toLowerCase();
      const suggestsMultiLanguageRoadmap =
        /\\b(next languages|more courses|course roadmap|growing course roadmap|multi-language|languages next)\\b/.test(lowerText);
      const narrowsToSingleDemoLanguage =
        /\\b(learn greek|greek lessons|greek faster|english-greek app|english-greek course only)\\b/.test(lowerPositioningText);
      const roadmapPositioningCopy = suggestsMultiLanguageRoadmap && narrowsToSingleDemoLanguage
        ? [{
          phrase: "single-language positioning",
          category: "business",
          snippet: metaPositioningText.slice(0, 240) || normalizedText.slice(0, 240)
        }]
        : [];
      const footerAccountCopy = Array.from(document.querySelectorAll("footer")).flatMap((footer) => {
        const footerText = textOf(footer).replace(/\\s+/g, " ").trim();
        if (!/\\b(export your data|delete your account|permanently delete|account deletion)\\b/i.test(footerText)) return [];
        return [{
          phrase: "account-management footer copy",
          category: "business",
          snippet: footerText.slice(0, 240)
        }];
      });
      const confusingCopy = [...termCopy, ...roadmapPositioningCopy, ...footerAccountCopy].slice(0, 12);

      const surfaceRole = (element) => {
        const tag = element.tagName.toLowerCase();
        const role = (element.getAttribute("role") || "").toLowerCase();
        if (tag === "dialog" || role === "dialog" || role === "alertdialog") return "dialog";
        if (tag === "header" || role === "banner") return "header";
        if (tag === "nav" || role === "navigation") return "nav";
        if (tag === "main" || role === "main") return "main";
        if (tag === "footer" || role === "contentinfo") return "footer";
        if (tag === "article") return "article";
        if (tag === "aside" || role === "complementary") return "aside";
        if (tag === "form") return "form";
        if (tag === "section" && element.querySelector("h1") && element.getBoundingClientRect().top < window.innerHeight * 0.9) {
          return "hero";
        }
        if (tag === "body") return "body";
        return "section";
      };
      const surfaceLabel = (element, surfaceText) => {
        const heading = element.querySelector("h1, h2, h3, legend");
        const explicit = element.getAttribute("aria-label") || element.getAttribute("data-testid") || element.getAttribute("id");
        return (textOf(heading || element) || explicit || surfaceText || element.tagName.toLowerCase())
          .replace(/\\s+/g, " ")
          .trim()
          .slice(0, 140);
      };
      const surfaceActionLabel = (element) => {
        const label = textOf(element) || element.getAttribute("value") || element.getAttribute("href") || element.tagName.toLowerCase();
        return label.replace(/\\s+/g, " ").trim().slice(0, 120);
      };
      const surfaceElements = Array.from(document.querySelectorAll(
        "header, nav, main, section, article, aside, footer, form, dialog, [role='dialog'], [role='alertdialog'], [role='banner'], [role='navigation'], [role='main'], [role='contentinfo'], [role='region']"
      ));
      const sourceSurfaces = surfaceElements.length > 0 ? surfaceElements : [document.body].filter(Boolean);
      const seenSurfaces = new Set();
      const copySurfaces = sourceSurfaces.flatMap((element) => {
        if (!isVisibleElement(element)) return [];
        const rect = element.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 16) return [];
        const surfaceText = ((element.innerText || textOf(element)) || "").replace(/\\s+/g, " ").trim();
        const actions = Array.from(element.querySelectorAll("button, [role='button'], input[type='submit'], input[type='button'], a[href]"))
          .filter((control) => {
            const controlRect = control.getBoundingClientRect();
            return controlRect.width > 0 && controlRect.height > 0 && isVisibleElement(control);
          })
          .map(surfaceActionLabel)
          .filter(Boolean)
          .slice(0, 10);
        if (surfaceText.length < 12 && actions.length === 0) return [];

        const links = Array.from(element.querySelectorAll("a[href]"))
          .filter((link) => {
            const linkRect = link.getBoundingClientRect();
            return linkRect.width > 0 && linkRect.height > 0 && isVisibleElement(link);
          })
          .map((link) => {
            const label = surfaceActionLabel(link);
            const href = link.getAttribute("href") || "";
            return label && href ? label + " -> " + href.slice(0, 120) : label || href.slice(0, 120);
          })
          .filter(Boolean)
          .slice(0, 10);
        const role = surfaceRole(element);
        const key = role + ":" + Math.round(rect.top) + ":" + surfaceText.slice(0, 180);
        if (seenSurfaces.has(key)) return [];
        seenSurfaces.add(key);

        return [{
          role,
          label: surfaceLabel(element, surfaceText),
          text: surfaceText.slice(0, 1600),
          actions: Array.from(new Set(actions)),
          links: Array.from(new Set(links)),
          rect: roundRect(rect),
          areaRatio: Math.round(((rect.width * rect.height) / Math.max(1, window.innerWidth * window.innerHeight)) * 100) / 100,
          aboveFold: rect.top < window.innerHeight && rect.bottom > 0
        }];
      }).sort((left, right) => left.rect.y - right.rect.y || left.rect.x - right.rect.x).slice(0, 18);

      const clickables = Array.from(document.querySelectorAll("a[href], button, [role='button']"));
      const interactionCandidates = clickables.map((element, index) => {
        const rect = element.getBoundingClientRect();
        const label = textOf(element) || element.getAttribute("href") || element.tagName.toLowerCase();
        const lowerLabel = label.toLowerCase();
        const ctaPriority =
          /start|try|open|learn|practice|create|sign|plan|pricing|account|demo/.test(lowerLabel) ? 0 : 1;
        return {
          index,
          label: label.slice(0, 120),
          tag: element.tagName.toLowerCase(),
          href: element.getAttribute("href") || undefined,
          role: element.getAttribute("role") || undefined,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          visible: rect.width > 0 && rect.height > 0 && isVisibleElement(element),
          ctaPriority
        };
      }).filter((candidate) => candidate.visible)
        .sort((left, right) => left.ctaPriority - right.ctaPriority || left.y - right.y || left.x - right.x)
        .slice(0, 16)
        .map(({ visible, ctaPriority, ...candidate }) => candidate);

      return {
        title: document.title,
        finalUrl: window.location.href,
        h1: Array.from(document.querySelectorAll("h1")).map((node) => (node.textContent || "").trim()).filter(Boolean),
        textLength: text.trim().length,
        visibleTextSample: text.trim().slice(0, 20000),
        imageCount: images.length,
        imagesMissingAlt: images.filter((img) => !img.hasAttribute("alt")).length,
        buttonCount: buttons.length,
        unnamedButtons: buttons.filter((button) => textOf(button).length === 0).length,
        inputCount: inputs.length,
        unlabeledInputs: inputs.filter((input) => !hasInputLabel(input)).length,
        tinyTapTargets: tinyTapTargetElements.length,
        tinyTapTargetDetails: tinyTapTargetElements.slice(0, 10).map(describeElement),
        textOverlaps: textBoxesAtScrollPositions(),
        mutedImages,
        duplicateVisuals,
        heavyEffects,
        layoutImbalances,
        navigationClutter,
        navigationItems,
        menuToggleCandidates,
        confusingCopy,
        copySurfaces,
        interactionCandidates,
        hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth
      };
    })()
  `;

  return page.evaluate(script);
}

function formatConsoleLocation(location: { url: string; lineNumber: number; columnNumber: number }): string | undefined {
  if (!location.url) return undefined;
  return `${location.url}:${location.lineNumber}:${location.columnNumber}`;
}

function describeStep(step: InteractionStep): string {
  switch (step.kind) {
    case "click":
    case "fill":
    case "press":
      return `${step.kind}(${step.selector})`;
    case "wait":
      return `wait(${step.ms}ms)`;
    case "waitForUrl":
      return `waitForUrl(${step.url})`;
  }
}
