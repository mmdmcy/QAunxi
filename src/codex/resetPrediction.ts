import { DEFAULT_OPENAI_STATUS_URL, DEFAULT_OPENAI_STATUS_HISTORY_URL } from "./defaults.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AccountRateLimitsSnapshot } from "./accountRateLimits.ts";
import { qaunxiStateRootPath } from "../paths.ts";
import { launchChromium } from "../utils/chromium.ts";
import { writePrivateJson } from "../utils/files.ts";

export const DEFAULT_RESET_PREDICTION_DIR = "reset-prediction";
export const DEFAULT_RESET_OBSERVATIONS_FILE = "observations.json";
export { DEFAULT_OPENAI_STATUS_URL, DEFAULT_OPENAI_STATUS_HISTORY_URL } from "./defaults.ts";

export type ResetObservationSource =
  | "user-report"
  | "account-check"
  | "support-confirmation"
  | "public-x"
  | "openai-status";

export type ResetObservation = ManualResetObservation | BankedCreditObservation | XPostObservation | StatusIncidentObservation;

export interface ManualResetObservation {
  id: string;
  kind: "reset";
  observedAt: string;
  source: "user-report" | "account-check" | "support-confirmation";
  resetMode: "manual-reported" | "manual-confirmed" | "unknown";
  note?: string;
  tags: ["reset"];
}

export interface BankedCreditObservation {
  id: string;
  kind: "banked-credit";
  observedAt: string;
  source: "account-check";
  availableCount: number | null;
  credits: Array<{
    status: "available" | "redeeming" | "redeemed" | "unknown";
    resetType?: string;
    grantedAt?: string;
    expiresAt?: string;
    title?: string;
  }>;
  tags: ["banked-reset"];
}

export interface XPostObservation {
  id: string;
  kind: "x-post";
  observedAt: string;
  source: "public-x";
  profileUrl: string;
  account: string;
  postUrl?: string;
  postedOn?: string;
  text: string;
  tags: string[];
}

export interface StatusIncidentObservation {
  id: string;
  kind: "status-incident";
  observedAt: string;
  source: "openai-status";
  pageUrl: string;
  incidentUrl: string;
  listedOn?: string;
  timeLabel?: string;
  title: string;
  summary: string;
  status: "active" | "resolved" | "unknown";
  tags: string[];
}

export interface ResetObservationFile {
  version: 1;
  updatedAt: string;
  observations: ResetObservation[];
}

export interface AppendResetObservationsOptions {
  observationsPath?: string;
  observations: ResetObservation[];
  now?: Date;
}

export interface AppendResetObservationsResult {
  observationsPath: string;
  added: number;
  updated: number;
  total: number;
  observations: ResetObservation[];
}

export interface PublicSignalCollectionOptions {
  xUrl?: string;
  xMirrorUrl?: string;
  statusUrl?: string;
  statusHistoryUrl?: string;
  maxXPosts?: number;
  maxStatusIncidents?: number;
  timezone?: string;
  now?: Date;
  observationsPath?: string;
}

export interface PublicSignalCollectionResult {
  fetchedAt: string;
  observationsPath: string;
  observations: ResetObservation[];
  added: number;
  updated: number;
  errors: string[];
  xPostsCaptured: number;
  xMirrorPostsCaptured: number;
  xRelevantSignals: number;
  statusIncidentsCaptured: number;
  statusRelevantSignals: number;
}

export interface ResetPrediction {
  generatedAt: string;
  observationsPath: string;
  resetObservations: number;
  lastResetAt?: string;
  intervalDays: number[];
  medianIntervalDays?: number;
  expectedWindow?: {
    from: string;
    to: string;
  };
  signalScore: number;
  recentSignalCount: number;
  imminentReset?: {
    phase: "announced" | "propagating" | "overdue-unverified" | "landed-confirmed";
    resetMode: "immediate" | "banked";
    scope: "full" | "weekly" | "five-hour" | "unknown";
    announcedAt: string;
    landedAt?: string;
    expectedWindow: { from: string; to: string };
    mostLikelyAt?: string;
    propagationSamples: number;
    timingBasis: "observed-arrival-lag" | "announcement-language";
    announcedResetCount?: number;
    account: string;
    sourceUrl?: string;
    sourcePageUrl: string;
    evidence: string;
    confidence: "medium" | "high";
  };
  milestoneForecast?: {
    observedMilestones: Array<{
      activeUsersMillions: number;
      observedAt: string;
      resetMode: "immediate" | "banked" | "unknown";
      sourceUrl?: string;
    }>;
    intervalHours: number[];
    medianIntervalHours: number;
    nextActiveUsersMillions: number;
    expectedWindow: { from: string; to: string };
    mostLikelyAt: string;
    resetActionRate: number;
    nextResetModeHint: "immediate" | "banked" | "unknown";
    modeConfidence: "insufficient" | "low";
    confidence: "low" | "medium";
  };
  bankedCredits?: {
    availableCount: number;
    checkedAt: string;
    latestGrantAt?: string;
    nextExpiryAt?: string;
    grantIntervalsDays: number[];
    medianGrantIntervalDays?: number;
    expectedNextGrantWindow?: { from: string; to: string };
  };
  probabilityNext7Days?: number;
  probabilityNext30Days?: number;
  confidence: "insufficient-data" | "low" | "medium" | "high";
  status: "insufficient-data" | "baseline" | "signals-present" | "reset-announced" | "reset-confirmed";
  reasons: string[];
  caveats: string[];
}

interface RawXPost {
  text: string;
  href?: string;
  timeLabel?: string;
  postedOn?: string;
}

interface RawStatusIncident {
  incidentUrl: string;
  title: string;
  summary: string;
  timeLabel?: string;
  listedMonth?: string;
  listedDay?: string;
  listedOn?: string;
}

export function defaultResetPredictionDir(): string {
  return path.join(qaunxiStateRootPath(), "codex", DEFAULT_RESET_PREDICTION_DIR);
}

export function defaultResetObservationsPath(): string {
  return path.join(defaultResetPredictionDir(), DEFAULT_RESET_OBSERVATIONS_FILE);
}

export function createManualResetObservation(options: {
  observedAt: string;
  source?: ManualResetObservation["source"];
  resetMode?: ManualResetObservation["resetMode"];
  note?: string;
}): ManualResetObservation {
  const observedAt = normalizeIsoDate(options.observedAt, "observedAt");
  return {
    id: observationId("reset", `${observedAt}\0${options.source ?? "user-report"}`),
    kind: "reset",
    observedAt,
    source: options.source ?? "user-report",
    resetMode: options.resetMode ?? "manual-reported",
    note: cleanText(options.note, 500),
    tags: ["reset"]
  };
}

export function createBankedCreditObservation(snapshot: AccountRateLimitsSnapshot): BankedCreditObservation {
  const credits = snapshot.credits.map((credit) => ({
    status: credit.status,
    resetType: credit.resetType,
    grantedAt: credit.grantedAt,
    expiresAt: credit.expiresAt,
    title: credit.title
  }));
  const fingerprint = JSON.stringify({ availableCount: snapshot.availableCount, credits });
  return {
    id: observationId("banked-credit", fingerprint),
    kind: "banked-credit",
    observedAt: normalizeIsoDate(snapshot.fetchedAt, "fetchedAt"),
    source: "account-check",
    availableCount: snapshot.availableCount,
    credits,
    tags: ["banked-reset"]
  };
}

export async function readResetObservations(observationsPath = defaultResetObservationsPath()): Promise<ResetObservationFile> {
  const resolved = path.resolve(observationsPath);
  try {
    const parsed = JSON.parse(await fs.readFile(resolved, "utf8")) as unknown;
    return normalizeObservationFile(parsed);
  } catch (error) {
    if (isMissingFile(error)) {
      return { version: 1, updatedAt: new Date(0).toISOString(), observations: [] };
    }
    throw new Error(`Could not read reset observations at ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function appendResetObservations(options: AppendResetObservationsOptions): Promise<AppendResetObservationsResult> {
  const observationsPath = path.resolve(options.observationsPath ?? defaultResetObservationsPath());
  const existing = await readResetObservations(observationsPath);
  const byId = new Map(existing.observations.map((observation) => [observation.id, observation]));
  let added = 0;
  let updated = 0;

  for (const observation of options.observations) {
    const normalized = normalizeObservation(observation);
    if (!isUsefulObservation(normalized)) continue;
    const previous = byId.get(normalized.id);
    if (!previous) added += 1;
    else if (JSON.stringify(previous) !== JSON.stringify(normalized)) updated += 1;
    byId.set(normalized.id, normalized);
  }

  const observations = [...byId.values()].sort(compareObservations);
  await writePrivateJson(observationsPath, {
    version: 1,
    updatedAt: (options.now ?? new Date()).toISOString(),
    observations
  } satisfies ResetObservationFile);
  return { observationsPath, added, updated, total: observations.length, observations };
}

export async function collectPublicResetSignals(
  options: PublicSignalCollectionOptions = {}
): Promise<PublicSignalCollectionResult> {
  const now = options.now ?? new Date();
  const fetchedAt = now.toISOString();
  const timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const maxXPosts = options.maxXPosts ?? 30;
  const maxStatusIncidents = options.maxStatusIncidents ?? 80;
  const observations: ResetObservation[] = [];
  const errors: string[] = [];
  let xPostsCaptured = 0;
  let xMirrorPostsCaptured = 0;
  let xRelevantSignals = 0;
  let statusIncidentsCaptured = 0;
  let statusRelevantSignals = 0;

  const browser = await launchChromium();
  try {
    const context = await browser.newContext({ locale: "en-US", timezoneId: timezone });
    try {
      const xSources = [
        options.xUrl?.trim() ? { url: options.xUrl.trim(), mirror: false } : undefined,
        options.xMirrorUrl?.trim() ? { url: options.xMirrorUrl.trim(), mirror: true } : undefined
      ].filter(isPresent).filter((entry, index, entries) => entries.findIndex((candidate) => candidate.url === entry.url) === index);
      const collectedXPosts: XPostObservation[] = [];
      for (const source of xSources) {
        const page = await context.newPage();
        try {
          const rawPosts = source.mirror
            ? await scrapeXMirrorPosts(page, source.url, maxXPosts)
            : await scrapeXPosts(page, source.url, maxXPosts);
          const xObservations = rawPosts
            .map((post) => normalizeXPost(post, { profileUrl: source.url, observedAt: fetchedAt }))
            .filter(isPresent);
          collectedXPosts.push(...xObservations);
          if (source.mirror) xMirrorPostsCaptured += xObservations.length;
        } catch (error) {
          errors.push(`${source.mirror ? "X mirror" : "X"} scrape failed (${source.url}): ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          await page.close();
        }
      }
      const uniqueXPosts = [...new Map(collectedXPosts.map((post) => [post.id, post])).values()];
      observations.push(...uniqueXPosts);
      xPostsCaptured = uniqueXPosts.length;
      xRelevantSignals = uniqueXPosts.filter(isPredictiveXSignal).length;

      const statusUrls = [
        options.statusHistoryUrl === "" ? undefined : { url: options.statusHistoryUrl ?? DEFAULT_OPENAI_STATUS_HISTORY_URL, history: true },
        options.statusUrl === "" ? undefined : { url: options.statusUrl ?? DEFAULT_OPENAI_STATUS_URL, history: false }
      ].filter(isPresent).filter((entry, index, entries) => entries.findIndex((candidate) => candidate.url === entry.url) === index);
      for (const statusSource of statusUrls) {
        try {
          const page = await context.newPage();
          const rawIncidents = await scrapeStatusIncidents(page, statusSource.url, {
            now,
            timezone,
            history: statusSource.history,
            limit: maxStatusIncidents
          });
          const statusObservations = rawIncidents.map((incident) => normalizeStatusIncident(incident, {
            pageUrl: statusSource.url,
            observedAt: fetchedAt,
            history: statusSource.history
          }));
          observations.push(...statusObservations);
          statusIncidentsCaptured += statusObservations.length;
          statusRelevantSignals += statusObservations.filter((incident) => incident.tags.length > 0).length;
          await page.close();
        } catch (error) {
          errors.push(`OpenAI status scrape failed (${statusSource.url}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }

  const saved = await appendResetObservations({
    observationsPath: options.observationsPath,
    observations: observations,
    now
  });
  return {
    fetchedAt,
    observationsPath: saved.observationsPath,
    observations: saved.observations,
    added: saved.added,
    updated: saved.updated,
    errors,
    xPostsCaptured,
    xMirrorPostsCaptured,
    xRelevantSignals,
    statusIncidentsCaptured,
    statusRelevantSignals
  };
}

export async function predictReset(options: {
  observationsPath?: string;
  now?: Date;
  signalLookbackDays?: number;
} = {}): Promise<ResetPrediction> {
  const now = options.now ?? new Date();
  const observationsPath = path.resolve(options.observationsPath ?? defaultResetObservationsPath());
  const file = await readResetObservations(observationsPath);
  const resets = file.observations
    .filter((observation): observation is ManualResetObservation => observation.kind === "reset")
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt));
  const latestBankedObservation = file.observations
    .filter((observation): observation is BankedCreditObservation => observation.kind === "banked-credit")
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt))
    .at(-1);
  const bankedCredits = buildBankedCreditPrediction(latestBankedObservation, now);
  const intervals = resets.slice(1).map((reset, index) => daysBetween(resets[index].observedAt, reset.observedAt)).filter((days) => days > 0);
  const medianIntervalDays = median(intervals);
  const lookbackDays = options.signalLookbackDays ?? 30;
  const recentSignals = file.observations.filter((observation): observation is XPostObservation | StatusIncidentObservation => {
    if (observation.kind === "reset" || observation.kind === "banked-credit") return false;
    const signalDate = observation.kind === "x-post" ? observation.postedOn ?? observation.observedAt : observation.listedOn ?? observation.observedAt;
    const ageDays = daysBetween(signalDate, now.toISOString());
    return ageDays >= 0 && ageDays <= lookbackDays;
  });
  const scoredSignals = recentSignals
    .map((observation) => {
      const signalDate = observationDate(observation);
      const ageDays = Math.max(0, daysBetween(signalDate, now.toISOString()));
      return { observation, weight: signalWeight(observation, ageDays) };
    })
    .filter((signal) => signal.weight >= 0.01);
  const signalScore = round2(combineSignalWeights(scoredSignals.map((signal) => signal.weight)));
  const imminentReset = buildImminentReset(recentSignals, resets, now);
  const milestoneForecast = buildMilestoneForecast(
    file.observations.filter((observation): observation is XPostObservation => observation.kind === "x-post"),
    now
  );
  const lastResetAt = resets.at(-1)?.observedAt;
  const reasons: string[] = [];
  const caveats = [
    "A public post or status incident is a correlation signal, not proof that a reset was performed for this account.",
    "The model does not infer an employee's identity or responsibility from public posts.",
    "Public profile scraping uses only explicitly configured X or mirror URLs; any configured source may be delayed, incomplete, or unavailable.",
    "A banked reset credit is account-held availability, not proof that an immediate reset was consumed; its grant reason is not inferred."
  ];

  if (imminentReset) {
    reasons.push(imminentReset.phase === "landed-confirmed"
      ? `The explicit ${imminentReset.resetMode} reset announcement from @${imminentReset.account} landed on this account at ${imminentReset.landedAt}.`
      : `An explicit ${imminentReset.resetMode} reset announcement from @${imminentReset.account} is ${imminentReset.phase}; the modeled arrival window ends ${imminentReset.expectedWindow.to}.`);
  }
  if (milestoneForecast) {
    reasons.push(
      `Recent reset-related active-user milestones are ${milestoneForecast.medianIntervalHours} hours apart; if that launch-growth regime continues, ${milestoneForecast.nextActiveUsersMillions}M is centered on ${milestoneForecast.mostLikelyAt}.`
    );
    caveats.push("The milestone forecast is conditional on the current growth-and-celebration regime continuing; it is not a standing reset schedule.");
  }

  if (resets.length < 2) {
    reasons.push(`Only ${resets.length} reset observation${resets.length === 1 ? " exists" : "s exist"}; at least 2 are needed to estimate an interval.`);
  } else if (medianIntervalDays !== undefined && lastResetAt) {
    const spread = Math.max(1, medianAbsoluteDeviation(intervals));
    const lowerDays = Math.max(1, Math.round((medianIntervalDays - spread) * 10) / 10);
    const upperDays = Math.max(lowerDays, Math.round((medianIntervalDays + spread) * 10) / 10);
    const from = addDays(lastResetAt, lowerDays);
    const to = addDays(lastResetAt, upperDays);
    const base7 = probabilityFromMedianInterval(medianIntervalDays, 7);
    const base30 = probabilityFromMedianInterval(medianIntervalDays, 30);
    const probabilityNext7Days = round2(base7 + (1 - base7) * signalScore * 0.35);
    const probabilityNext30Days = round2(base30 + (1 - base30) * signalScore * 0.35);
    reasons.push(`Observed reset intervals have a median of ${formatDays(medianIntervalDays)}.`);
    reasons.push(`The next interval window is approximately ${from.slice(0, 10)} to ${to.slice(0, 10)}.`);
    if (scoredSignals.length > 0) reasons.push(`${scoredSignals.length} public signal${scoredSignals.length === 1 ? " is" : "s are"} inside the ${lookbackDays}-day lookback.`);
    return {
      generatedAt: now.toISOString(),
      observationsPath,
      resetObservations: resets.length,
      lastResetAt,
      intervalDays: intervals.map(round2),
      medianIntervalDays: round2(medianIntervalDays),
      expectedWindow: { from, to },
      signalScore,
      recentSignalCount: scoredSignals.length,
      imminentReset,
      milestoneForecast,
      bankedCredits,
      probabilityNext7Days,
      probabilityNext30Days,
      confidence: imminentReset ? "high" : resets.length >= 8 ? "high" : resets.length >= 4 ? "medium" : "low",
      status: imminentReset?.phase === "landed-confirmed" ? "reset-confirmed" : imminentReset ? "reset-announced" : scoredSignals.length > 0 ? "signals-present" : "baseline",
      reasons,
      caveats
    };
  }

  if (scoredSignals.length > 0) {
    reasons.push(`${scoredSignals.length} public signal${scoredSignals.length === 1 ? " is" : "s are"} present, with a combined signal score of ${signalScore}.`);
  } else {
    reasons.push("No recent public reset-related signal was captured.");
  }
  return {
    generatedAt: now.toISOString(),
    observationsPath,
    resetObservations: resets.length,
    lastResetAt,
    intervalDays: intervals.map(round2),
    medianIntervalDays: medianIntervalDays === undefined ? undefined : round2(medianIntervalDays),
    signalScore,
    recentSignalCount: scoredSignals.length,
    imminentReset,
    milestoneForecast,
    bankedCredits,
    confidence: imminentReset ? "high" : "insufficient-data",
    status: imminentReset?.phase === "landed-confirmed" ? "reset-confirmed" : imminentReset ? "reset-announced" : "insufficient-data",
    reasons,
    caveats
  };
}

export function classifyResetSignalTags(text: string): string[] {
  const normalized = text.toLowerCase();
  const tags = new Set<string>();
  const mentionsReset = /\breset(?:s|ting|ted)?\b/.test(normalized);
  if (/\bcodex\b/.test(normalized)) tags.add("codex");
  if (/\b(?:rate|usage|daily|weekly|5h|5-hour|five-hour)\s+limits?\b|\blimits?\b/.test(normalized)) tags.add("limit");
  if (mentionsReset && /\b(?:everyone|everybody|all users?|limits?|usage|rate|allowance|credits?|account)\b/.test(normalized)) {
    tags.add("manual-reset");
  }
  const bankedReset = /\bbanked\s+reset\b/.test(normalized);
  if (bankedReset) tags.add("banked-reset");
  if (!bankedReset && /\b(?:full\s+reset|fully\s+reset)|\breset(?:s|ting|ted)?\b[^.]{0,100}\b(?:everyone|everybody|all users?|usage limits? for all)\b/.test(normalized)) {
    tags.add("full-reset");
  }
  if (/\b(?:weekly|week)\b/.test(normalized) && mentionsReset) tags.add("weekly-reset");
  if (/\b(?:5h|5-hour|five-hour)\b/.test(normalized)) tags.add("five-hour-limit");

  const resetCompleted = /\b(?:have|has|had|we(?:'|’)ve)\s+(?:been\s+)?(?:fully\s+)?reset(?:ted)?\b|\b(?:added|granted|credited)\b[^.]{0,100}\b(?:banked\s+)?reset\b/.test(normalized);
  const resetAnnounced = /\bwill\s+(?:be\s+)?(?:fully\s+)?reset\b|\b(?:will|going to|about to)\s+reset\b|\breset\s+will\s+be\s+coming\b|\b(?:are|is|we(?:'|’)re)\s+(?:once again\s+)?resetting\b|\b(?:landing|applying|rolling out)\b[^.]{0,80}\b(?:usage\s+)?reset\b|\bwill\b[^.]{0,120}\b(?:grant|add|credit)\b[^.]{0,80}\b(?:banked\s+)?reset\b|\banother one will come\b|\bpropagat(?:e|ing)\b/.test(normalized);
  if (resetCompleted) tags.add("reset-completed");
  if (resetAnnounced) tags.add("reset-announced");

  const milestone = /\b\d+(?:\.\d+)?m\s+active users?\b|\bmilestone\b/.test(normalized);
  if (milestone) tags.add("milestone");
  if (milestone && !resetAnnounced && !resetCompleted && /\b(?:tomorrow|soon|celebration day|just saying)\b/.test(normalized)) {
    tags.add("milestone-teaser");
  }
  if (/\b(?:make up|compensat|slowdown|degrad|high demand|provision|gpu|capacity|outage)\b/.test(normalized)) {
    tags.add("compensation-context");
  }
  if (/\b(?:demand|gpu|capacity|slow|degrad|provision)\b/.test(normalized)) tags.add("capacity");
  return [...tags];
}

export function normalizeXPost(
  post: RawXPost,
  options: { profileUrl: string; observedAt: string; account?: string }
): XPostObservation | undefined {
  const text = cleanText(post.text, 2_000);
  if (!text) return undefined;
  const profileAccount = options.account ?? accountFromProfileUrl(options.profileUrl);
  const postUrl = canonicalXPostUrl(post.href, options.profileUrl, profileAccount);
  const account = accountFromXPostUrl(postUrl) ?? profileAccount;
  const postedOn = post.postedOn
    ?? parseXDate(text)
    ?? xStatusTimestamp(postUrl)
    ?? parseRelativeXTime(post.timeLabel, options.observedAt);
  return {
    id: observationId("x", postUrl ?? `${account}\0${postedOn ?? ""}\0${text}`),
    kind: "x-post",
    observedAt: normalizeIsoDate(options.observedAt, "observedAt"),
    source: "public-x",
    profileUrl: options.profileUrl,
    account,
    postUrl,
    postedOn,
    text,
    tags: classifyResetSignalTags(text)
  };
}

export function normalizeStatusIncident(
  incident: RawStatusIncident,
  options: { pageUrl: string; observedAt: string; history: boolean }
): StatusIncidentObservation {
  const title = cleanText(incident.title, 500) || "Untitled incident";
  const summary = cleanText(incident.summary, 1_000) ?? "";
  const tagText = `${title} ${summary}`;
  const tags = classifyResetSignalTags(tagText);
  if (/\b(?:codex|rate limit|usage limit)\b/i.test(tagText)) tags.push("status-signal");
  return {
    id: observationId("status", incident.incidentUrl),
    kind: "status-incident",
    observedAt: normalizeIsoDate(options.observedAt, "observedAt"),
    source: "openai-status",
    pageUrl: options.pageUrl,
    incidentUrl: incident.incidentUrl,
    listedOn: incident.listedOn,
    timeLabel: cleanText(incident.timeLabel, 80),
    title,
    summary,
    status: options.history ? "resolved" : statusFromSummary(summary),
    tags: [...new Set(tags)]
  };
}

async function scrapeXPosts(page: import("playwright").Page, profileUrl: string, limit: number): Promise<RawXPost[]> {
  const response = await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (response && !response.ok()) throw new Error(`HTTP ${response.status()} ${response.statusText()}`);
  await page.waitForTimeout(1_500);
  return page.locator("article").evaluateAll((elements, max) => elements.slice(0, max).map((element) => ({
    text: ((element as HTMLElement).innerText ?? element.textContent ?? "")
      .replace(/:where\(number-flow-react\)[\s\S]*$/i, "")
      .replace(/\s+/g, " ")
      .trim(),
    href: Array.from(element.querySelectorAll("a"))
      .map((anchor) => anchor.getAttribute("href") ?? undefined)
      .find((href) => Boolean(href && /\/status\/\d+/.test(href)))
  })), limit);
}

async function scrapeXMirrorPosts(page: import("playwright").Page, profileUrl: string, limit: number): Promise<RawXPost[]> {
  const response = await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (response && !response.ok()) throw new Error(`HTTP ${response.status()} ${response.statusText()}`);
  await page.waitForTimeout(1_000);
  return page.locator(".main-posts > .activity-posts").evaluateAll((elements, max) => elements.slice(0, max).map((element) => {
    const statusLink = element.querySelector(":scope > .activity-group1 a[href*='/status/']");
    const paragraph = element.querySelector(":scope > .activity-descp > p");
    return {
      text: (paragraph?.textContent ?? "").replace(/\s+/g, " ").trim(),
      href: statusLink?.getAttribute("href") ?? undefined,
      timeLabel: statusLink?.textContent?.replace(/\s+/g, " ").trim()
    };
  }), limit);
}

async function scrapeStatusIncidents(
  page: import("playwright").Page,
  url: string,
  options: { now: Date; timezone: string; history: boolean; limit: number }
): Promise<RawStatusIncident[]> {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (response && !response.ok()) throw new Error(`HTTP ${response.status()} ${response.statusText()}`);
  await page.waitForTimeout(1_000);
  const incidents = await page.locator("a").evaluateAll((elements, limit) => elements
    .filter((element) => element.getAttribute("href")?.includes("/incidents/"))
    .slice(0, limit)
    .map((element) => {
      const dateRow = element.parentElement?.parentElement;
      const dateColumn = dateRow?.firstElementChild;
      const day = dateColumn?.firstElementChild?.textContent?.trim();
      const group = dateRow?.parentElement?.parentElement;
      const month = group?.firstElementChild?.textContent?.trim();
      const title = element.querySelector('[class*="text-sm-med"]')?.textContent?.trim() ?? "";
      const timeLabel = element.querySelector('[class*="text-xs-med"]')?.textContent?.trim();
      const summary = element.querySelector("p")?.textContent?.trim() ?? "";
      return {
        incidentUrl: element.getAttribute("href") ?? "",
        title,
        summary,
        timeLabel,
        listedMonth: month,
        listedDay: day
      };
    }), options.limit);
  return incidents.map((incident) => ({
    ...incident,
    incidentUrl: new URL(incident.incidentUrl, url).toString(),
    listedOn: options.history ? toListedDate(incident.listedMonth, incident.listedDay, options.now.toISOString(), options.timezone) : undefined
  }));
}

function normalizeObservationFile(value: unknown): ResetObservationFile {
  if (!isRecord(value)) return { version: 1, updatedAt: new Date(0).toISOString(), observations: [] };
  const observations = Array.isArray(value.observations)
    ? value.observations.map(normalizeObservation).filter(isUsefulObservation).sort(compareObservations)
    : [];
  return {
    version: 1,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
    observations
  };
}

function normalizeObservation(value: ResetObservation): ResetObservation {
  if (value.kind === "reset") {
    return {
      ...value,
      id: value.id || observationId("reset", value.observedAt),
      observedAt: normalizeIsoDate(value.observedAt, "observedAt"),
      note: cleanText(value.note, 500),
      tags: ["reset"]
    };
  }
  if (value.kind === "banked-credit") {
    return {
      ...value,
      id: value.id || observationId("banked-credit", JSON.stringify(value.credits)),
      observedAt: normalizeIsoDate(value.observedAt, "observedAt"),
      availableCount: value.availableCount,
      credits: value.credits.map((credit) => ({
        status: credit.status,
        resetType: cleanText(credit.resetType, 120),
        grantedAt: credit.grantedAt,
        expiresAt: credit.expiresAt,
        title: cleanText(credit.title, 200)
      })),
      tags: ["banked-reset"]
    };
  }
  if (value.kind === "x-post") {
    return {
      ...value,
      id: value.id || observationId("x", value.postUrl ?? value.text),
      observedAt: normalizeIsoDate(value.observedAt, "observedAt"),
      profileUrl: value.profileUrl,
      account: value.account,
      postUrl: value.postUrl,
      postedOn: value.postedOn,
      text: cleanText(value.text, 2_000) ?? "",
      tags: [...new Set(value.tags.filter((tag) => typeof tag === "string"))]
    };
  }
  return {
    ...value,
    id: value.id || observationId("status", value.incidentUrl),
    observedAt: normalizeIsoDate(value.observedAt, "observedAt"),
    title: cleanText(value.title, 500) ?? "",
    summary: cleanText(value.summary, 1_000) ?? "",
    tags: [...new Set(value.tags.filter((tag) => typeof tag === "string"))]
  };
}

function compareObservations(left: ResetObservation, right: ResetObservation): number {
  const leftDate = observationDate(left);
  const rightDate = observationDate(right);
  return leftDate.localeCompare(rightDate) || left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id);
}

function isUsefulObservation(observation: ResetObservation): boolean {
  return observation.kind !== "status-incident" || observation.title !== "Untitled incident" || observation.summary.length > 0;
}

function observationDate(observation: ResetObservation): string {
  if (observation.kind === "reset") return observation.observedAt;
  if (observation.kind === "banked-credit") return observation.observedAt;
  if (observation.kind === "x-post") return observation.postedOn ?? observation.observedAt;
  return observation.listedOn ?? observation.observedAt;
}

function signalWeight(observation: XPostObservation | StatusIncidentObservation, ageDays: number): number {
  if (observation.kind === "x-post") {
    if (observation.tags.includes("reset-announced")) return decayedWeight(0.98, ageDays, 1);
    if (observation.tags.includes("reset-completed")) return decayedWeight(0.5, ageDays, 2);
    if (observation.tags.includes("milestone-teaser")) return decayedWeight(0.25, ageDays, 1);
    if (observation.tags.includes("manual-reset")) return decayedWeight(0.3, ageDays, 3);
    if (observation.tags.includes("compensation-context")) return decayedWeight(0.15, ageDays, 2);
    if (observation.tags.includes("limit")) return decayedWeight(0.05, ageDays, 3);
    return 0;
  }
  const limitOrCapacity = observation.tags.includes("limit") || observation.tags.includes("capacity");
  if (observation.status === "active" && observation.tags.includes("status-signal")) {
    return decayedWeight(limitOrCapacity ? 0.35 : 0.08, ageDays, 1);
  }
  if (observation.status === "resolved" && limitOrCapacity) return decayedWeight(0.08, ageDays, 2);
  return 0;
}

function isPredictiveXSignal(observation: XPostObservation): boolean {
  return observation.tags.some((tag) => [
    "reset-announced",
    "reset-completed",
    "manual-reset",
    "banked-reset",
    "milestone-teaser",
    "compensation-context"
  ].includes(tag));
}

function decayedWeight(base: number, ageDays: number, halfLifeDays: number): number {
  return base * Math.pow(0.5, ageDays / halfLifeDays);
}

function combineSignalWeights(weights: number[]): number {
  return 1 - weights.reduce((remaining, weight) => remaining * (1 - Math.min(0.999, Math.max(0, weight))), 1);
}

function buildImminentReset(
  observations: Array<XPostObservation | StatusIncidentObservation>,
  resets: ManualResetObservation[],
  now: Date
): ResetPrediction["imminentReset"] {
  const candidates = observations
    .filter((observation): observation is XPostObservation => observation.kind === "x-post" && observation.tags.includes("reset-announced"))
    .map((observation) => ({ observation, announcedAt: observation.postedOn ?? observation.observedAt }))
    .filter(({ announcedAt }) => {
      const ageDays = daysBetween(announcedAt, now.toISOString());
      return ageDays >= 0 && ageDays <= 2;
    })
    .sort((left, right) => left.announcedAt.localeCompare(right.announcedAt));
  const candidate = candidates.at(-1);
  if (!candidate) return undefined;

  const { observation, announcedAt } = candidate;
  const propagationLags = observedAnnouncementLags(observations, resets);
  const timing = expectedResetTiming(observation.text, announcedAt, propagationLags);
  const nowMs = now.getTime();
  const deadlineMs = new Date(timing.expectedWindow.to).getTime();
  const propagating = /\b(?:resetting|propagating)\b/i.test(observation.text);
  const landedReset = resets
    .filter((reset) => reset.observedAt >= announcedAt && daysBetween(announcedAt, reset.observedAt) <= 1)
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt))
    .at(0);
  const phase = landedReset ? "landed-confirmed" : nowMs > deadlineMs ? "overdue-unverified" : propagating ? "propagating" : "announced";
  const resetMode = observation.tags.includes("banked-reset") ? "banked" : "immediate";
  const scope = observation.tags.includes("banked-reset")
    ? "weekly"
    : observation.tags.includes("full-reset")
      ? "full"
      : observation.tags.includes("weekly-reset")
        ? "weekly"
        : observation.tags.includes("five-hour-limit")
          ? "five-hour"
          : "unknown";
  return {
    phase,
    resetMode,
    scope,
    announcedAt,
    landedAt: landedReset?.observedAt,
    expectedWindow: timing.expectedWindow,
    mostLikelyAt: timing.mostLikelyAt,
    propagationSamples: propagationLags.length,
    timingBasis: timing.basis,
    announcedResetCount: announcedResetCount(observation.text),
    account: observation.account,
    sourceUrl: observation.postUrl,
    sourcePageUrl: observation.profileUrl,
    evidence: observation.text.slice(0, 500),
    confidence: observation.postUrl && /\/status\/\d+/.test(observation.postUrl) ? "high" : "medium"
  };
}

function expectedResetTiming(
  text: string,
  announcedAt: string,
  propagationLagsMinutes: number[]
): {
  expectedWindow: { from: string; to: string };
  mostLikelyAt?: string;
  basis: "observed-arrival-lag" | "announcement-language";
} {
  const normalized = text.toLowerCase();
  const numericHours = normalized.match(/\b(?:over\s+)?(?:the\s+)?next\s+(\d{1,3})\s+hours?\b/);
  if (numericHours) {
    const hours = Number(numericHours[1]);
    return {
      expectedWindow: { from: announcedAt, to: addHours(announcedAt, hours) },
      mostLikelyAt: addHours(announcedAt, hours / 2),
      basis: "announcement-language"
    };
  }
  if (/\bnext\s+(?:an?\s+)?hour\b/.test(normalized)) {
    return {
      expectedWindow: { from: announcedAt, to: addHours(announcedAt, 1.25) },
      mostLikelyAt: addHours(announcedAt, 0.75),
      basis: "announcement-language"
    };
  }
  if (/\b(?:tomorrow[^.]{0,160}(?:reset|grant)|(?:reset|grant)[^.]{0,80}tomorrow)\b/.test(normalized)) {
    return {
      expectedWindow: { from: addHours(announcedAt, 12), to: addHours(announcedAt, 36) },
      mostLikelyAt: addHours(announcedAt, 24),
      basis: "announcement-language"
    };
  }
  if (/\b(?:later (?:in|during) the day|this afternoon)\b/.test(normalized)) {
    return {
      expectedWindow: { from: announcedAt, to: addHours(announcedAt, 12) },
      mostLikelyAt: addHours(announcedAt, 6),
      basis: "announcement-language"
    };
  }
  const medianLagMinutes = median(propagationLagsMinutes);
  if (medianLagMinutes !== undefined) {
    const spreadMinutes = propagationLagsMinutes.length >= 2
      ? Math.max(15, medianAbsoluteDeviation(propagationLagsMinutes) * 2)
      : 30;
    return {
      expectedWindow: {
        from: addMinutes(announcedAt, Math.max(0, medianLagMinutes - spreadMinutes)),
        to: addMinutes(announcedAt, medianLagMinutes + spreadMinutes)
      },
      mostLikelyAt: addMinutes(announcedAt, medianLagMinutes),
      basis: "observed-arrival-lag"
    };
  }
  if (/\b(?:resetting|propagating)\b/.test(normalized)) {
    return {
      expectedWindow: { from: addHours(announcedAt, 0.5), to: addHours(announcedAt, 1.5) },
      mostLikelyAt: addHours(announcedAt, 1),
      basis: "announcement-language"
    };
  }
  return {
    expectedWindow: { from: announcedAt, to: addHours(announcedAt, 12) },
    mostLikelyAt: addHours(announcedAt, 6),
    basis: "announcement-language"
  };
}

function observedAnnouncementLags(
  observations: Array<XPostObservation | StatusIncidentObservation>,
  resets: ManualResetObservation[]
): number[] {
  const announcements = observations
    .filter((observation): observation is XPostObservation => observation.kind === "x-post"
      && observation.tags.includes("reset-announced")
      && !observation.tags.includes("banked-reset"))
    .map((observation) => observation.postedOn ?? observation.observedAt)
    .sort();
  return resets.map((reset) => {
    const announcement = announcements
      .filter((announcedAt) => announcedAt <= reset.observedAt)
      .filter((announcedAt) => daysBetween(announcedAt, reset.observedAt) <= 1)
      .at(-1);
    return announcement ? daysBetween(announcement, reset.observedAt) * 1_440 : undefined;
  }).filter(isPresent);
}

function announcedResetCount(text: string): number | undefined {
  if (/\btwice\b/i.test(text)) return 2;
  const match = text.match(/\b(\d{1,2})\s+(?:resets?|times?)\b/i);
  return match ? Number(match[1]) : undefined;
}

function buildMilestoneForecast(
  observations: XPostObservation[],
  now: Date
): ResetPrediction["milestoneForecast"] {
  type MilestoneEvent = {
    activeUsersMillions: number;
    observedAt: string;
    resetMode: "immediate" | "banked" | "unknown";
    sourceUrl?: string;
    priority: number;
    hasResetAction: boolean;
  };
  const byMilestone = new Map<number, MilestoneEvent>();
  for (const observation of observations) {
    const match = observation.text.match(/\b(\d+(?:\.\d+)?)m\s+active users?\b/i);
    if (!match) continue;
    const activeUsersMillions = Number(match[1]);
    if (!Number.isFinite(activeUsersMillions)) continue;
    const observedAt = observation.postedOn ?? observation.observedAt;
    const ageDays = daysBetween(observedAt, now.toISOString());
    if (ageDays < 0 || ageDays > 14) continue;
    const hasResetAction = observation.tags.some((tag) => ["reset-announced", "reset-completed", "manual-reset", "banked-reset"].includes(tag));
    const priority = observation.tags.includes("reset-completed")
      ? 3
      : observation.tags.includes("reset-announced")
        ? 2
        : observation.tags.includes("milestone-teaser")
          ? 1
          : 0;
    const candidate: MilestoneEvent = {
      activeUsersMillions,
      observedAt,
      resetMode: observation.tags.includes("banked-reset") ? "banked" : hasResetAction ? "immediate" : "unknown",
      sourceUrl: observation.postUrl,
      priority,
      hasResetAction
    };
    const previous = byMilestone.get(activeUsersMillions);
    if (!previous || candidate.priority > previous.priority || (candidate.priority === previous.priority && candidate.observedAt > previous.observedAt)) {
      byMilestone.set(activeUsersMillions, candidate);
    }
  }

  const allEvents = [...byMilestone.values()].sort((left, right) => left.activeUsersMillions - right.activeUsersMillions);
  if (allEvents.length < 2) return undefined;
  const contiguous: MilestoneEvent[] = [allEvents.at(-1)!];
  for (let index = allEvents.length - 2; index >= 0; index -= 1) {
    if (contiguous[0].activeUsersMillions - allEvents[index].activeUsersMillions !== 1) break;
    contiguous.unshift(allEvents[index]);
  }
  if (contiguous.length < 2 || contiguous.some((event) => !Number.isInteger(event.activeUsersMillions))) return undefined;

  const intervals = contiguous.slice(1).map((event, index) => daysBetween(contiguous[index].observedAt, event.observedAt) * 24);
  const medianIntervalHours = median(intervals);
  if (medianIntervalHours === undefined || medianIntervalHours <= 0 || medianIntervalHours > 168) return undefined;
  const last = contiguous.at(-1)!;
  const spreadHours = Math.max(3, medianAbsoluteDeviation(intervals) * 2);
  const mostLikelyAt = addHours(last.observedAt, medianIntervalHours);
  const knownModes = contiguous.map((event) => event.resetMode);
  const alternatingModes = knownModes.length >= 3
    && knownModes.every((mode) => mode !== "unknown")
    && knownModes.slice(1).every((mode, index) => mode !== knownModes[index]);
  const nextResetModeHint = alternatingModes
    ? last.resetMode === "immediate" ? "banked" : "immediate"
    : "unknown";
  return {
    observedMilestones: contiguous.map(({ activeUsersMillions, observedAt, resetMode, sourceUrl }) => ({
      activeUsersMillions,
      observedAt,
      resetMode,
      sourceUrl
    })),
    intervalHours: intervals.map(round2),
    medianIntervalHours: round2(medianIntervalHours),
    nextActiveUsersMillions: last.activeUsersMillions + 1,
    expectedWindow: {
      from: addHours(mostLikelyAt, -spreadHours),
      to: addHours(mostLikelyAt, spreadHours)
    },
    mostLikelyAt,
    resetActionRate: round2(contiguous.filter((event) => event.hasResetAction).length / contiguous.length),
    nextResetModeHint,
    modeConfidence: alternatingModes ? "low" : "insufficient",
    confidence: contiguous.length >= 3 ? "medium" : "low"
  };
}

function buildBankedCreditPrediction(
  observation: BankedCreditObservation | undefined,
  now: Date
): ResetPrediction["bankedCredits"] {
  if (!observation || observation.availableCount === null) return undefined;
  const grants = [...new Set(observation.credits.map((credit) => credit.grantedAt).filter(isPresent))].sort();
  const intervals = grants.slice(1).map((grant, index) => daysBetween(grants[index], grant)).filter((days) => days > 0);
  const medianGrantIntervalDays = median(intervals);
  const latestGrantAt = grants.at(-1);
  const expiries = observation.credits
    .map((credit) => credit.expiresAt)
    .filter(isPresent)
    .filter((date) => new Date(date).getTime() >= now.getTime())
    .sort();
  let expectedNextGrantWindow: { from: string; to: string } | undefined;
  if (latestGrantAt && medianGrantIntervalDays !== undefined) {
    const spread = Math.max(1, medianAbsoluteDeviation(intervals));
    expectedNextGrantWindow = {
      from: addDays(latestGrantAt, Math.max(1, Math.round((medianGrantIntervalDays - spread) * 10) / 10)),
      to: addDays(latestGrantAt, Math.max(1, Math.round((medianGrantIntervalDays + spread) * 10) / 10))
    };
  }
  return {
    availableCount: observation.availableCount,
    checkedAt: observation.observedAt,
    latestGrantAt,
    nextExpiryAt: expiries[0],
    grantIntervalsDays: intervals.map(round2),
    medianGrantIntervalDays: medianGrantIntervalDays === undefined ? undefined : round2(medianGrantIntervalDays),
    expectedNextGrantWindow
  };
}

function statusFromSummary(summary: string): StatusIncidentObservation["status"] {
  if (/\b(?:fully recovered|resolved|restored|returned to normal)\b/i.test(summary)) return "resolved";
  return summary ? "active" : "unknown";
}

function xStatusTimestamp(postUrl: string | undefined): string | undefined {
  const statusId = postUrl?.match(/\/status\/(\d+)/)?.[1];
  if (!statusId) return undefined;
  try {
    const timestampMs = Number((BigInt(statusId) >> 22n) + 1_288_834_974_657n);
    const date = new Date(timestampMs);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  } catch {
    return undefined;
  }
}

function parseRelativeXTime(value: string | undefined, observedAt: string): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "just now") return normalizeIsoDate(observedAt, "observedAt");
  const match = normalized.match(/^(?:(\d+)|an?|one)\s+(seconds?|minutes?|hours?|days?)\s+ago$/);
  if (!match) return undefined;
  const amount = match[1] ? Number(match[1]) : 1;
  const unitMs = match[2].startsWith("second")
    ? 1_000
    : match[2].startsWith("minute")
      ? 60_000
      : match[2].startsWith("hour")
        ? 3_600_000
        : 86_400_000;
  return new Date(new Date(observedAt).getTime() - amount * unitMs).toISOString();
}

function parseXDate(text: string): string | undefined {
  const match = text.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2}),\s+(\d{4})\b/i);
  if (!match) return undefined;
  const month = monthNumber(match[1]);
  const day = Number(match[2]);
  const year = Number(match[3]);
  if (month === undefined || !Number.isInteger(day) || !Number.isInteger(year)) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function toListedDate(month: string | undefined, day: string | undefined, nowIso: string, timezone: string): string | undefined {
  if (!month || !day) return undefined;
  const monthIndex = monthNumber(month);
  const numericDay = Number(day);
  if (monthIndex === undefined || !Number.isInteger(numericDay) || numericDay < 1 || numericDay > 31) return undefined;
  const current = datePartsInTimezone(new Date(nowIso), timezone);
  if (!current) return undefined;
  const year = monthIndex > current.month ? current.year - 1 : current.year;
  return `${year}-${String(monthIndex).padStart(2, "0")}-${String(numericDay).padStart(2, "0")}`;
}

function datePartsInTimezone(date: Date, timezone: string): { year: number; month: number; day: number } | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(date);
    const year = Number(parts.find((part) => part.type === "year")?.value);
    const month = Number(parts.find((part) => part.type === "month")?.value);
    const day = Number(parts.find((part) => part.type === "day")?.value);
    return [year, month, day].every(Number.isFinite) ? { year, month, day } : undefined;
  } catch {
    return undefined;
  }
}

function monthNumber(value: string): number | undefined {
  const names = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const normalized = value.toLowerCase();
  const index = names.findIndex((name) => name === normalized || name.slice(0, 3) === normalized);
  return index >= 0 ? index + 1 : undefined;
}

function observationId(prefix: string, value: string): string {
  return `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 20)}`;
}

function canonicalXPostUrl(value: string | undefined, baseUrl: string, fallbackAccount: string): string | undefined {
  const normalized = normalizeUrl(value, baseUrl);
  const match = normalized?.match(/\/(?:i\/web\/status|([^/]+)\/status)\/(\d+)/);
  if (!match) return normalized;
  const account = match[1] ?? fallbackAccount;
  return `https://x.com/${account}/status/${match[2]}`;
}

function normalizeUrl(value: string | undefined, baseUrl: string): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return undefined;
  }
}

function accountFromProfileUrl(profileUrl: string): string {
  try {
    return new URL(profileUrl).pathname.split("/").filter(Boolean)[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}

function accountFromXPostUrl(postUrl: string | undefined): string | undefined {
  return postUrl?.match(/^https:\/\/x\.com\/([^/]+)\/status\/\d+/i)?.[1];
}

function normalizeIsoDate(value: string, fieldName: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`Invalid ${fieldName}: ${value}`);
  return parsed.toISOString();
}

function cleanText(value: string | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, maxLength) : undefined;
}

function daysBetween(from: string, to: string): number {
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return Number.NaN;
  return (toMs - fromMs) / 86_400_000;
}

function addDays(isoDate: string, days: number): string {
  return new Date(new Date(isoDate).getTime() + days * 86_400_000).toISOString();
}

function addHours(isoDate: string, hours: number): string {
  return new Date(new Date(isoDate).getTime() + hours * 3_600_000).toISOString();
}

function addMinutes(isoDate: string, minutes: number): string {
  return new Date(new Date(isoDate).getTime() + minutes * 60_000).toISOString();
}

function probabilityFromMedianInterval(medianDays: number, horizonDays: number): number {
  if (medianDays <= 0) return 1;
  return 1 - Math.pow(0.5, horizonDays / medianDays);
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function medianAbsoluteDeviation(values: number[]): number {
  const center = median(values);
  if (center === undefined) return 1;
  return median(values.map((value) => Math.abs(value - center))) ?? 1;
}

function formatDays(days: number): string {
  return `${round2(days)} day${days === 1 ? "" : "s"}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresent<T>(value: T | undefined): value is T {
  return value !== undefined;
}
