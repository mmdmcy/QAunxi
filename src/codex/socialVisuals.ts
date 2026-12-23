import path from "node:path";
import { readdir, unlink } from "node:fs/promises";
import { launchChromium } from "../utils/chromium.ts";
import { ensurePrivateDir, securePrivateTree } from "../utils/files.ts";
import type { DailyCodexSummary, SocialPostDraft } from "./historyAnalysis.ts";
import { hasPrivateSocialText } from "./socialPrivacy.ts";

export interface GenerateMissingSocialVisualsOptions {
  outputDir: string;
  recentDays?: number;
  privateTerms?: string[];
}

export interface GeneratedSocialVisualsResult {
  count: number;
  visualDir: string;
}

export async function generateMissingSocialVisuals(
  days: DailyCodexSummary[],
  options: GenerateMissingSocialVisualsOptions
): Promise<GeneratedSocialVisualsResult> {
  const visualDir = path.join(options.outputDir, "social-generated-visuals");
  await ensurePrivateDir(visualDir);
  const recentDays = options.recentDays ?? 14;
  const safeDays = days.filter((day) => !hasPrivateSignals(day, options.privateTerms ?? []));
  await removeStaleGeneratedVisuals(visualDir, safeDays);
  const newestDate = safeDays.at(-1)?.date;
  const cutoff = newestDate ? dateDaysBefore(newestDate, recentDays - 1) : undefined;
  const targets = safeDays
    .filter((day) => !cutoff || day.date >= cutoff)
    .flatMap((day) => day.socialPosts.map((post) => ({ day, post })))
    .filter(({ post }) => post.visualCandidates.length === 0);

  if (targets.length === 0) {
    return { count: 0, visualDir };
  }

  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    let count = 0;
    for (const target of targets) {
      const outputPath = path.join(visualDir, `${target.post.id}.png`);
      await page.setContent(renderShareCard(target.day, target.post), { waitUntil: "load" });
      await page.locator(".share-card").screenshot({ path: outputPath });
      target.post.visualCandidates.unshift(outputPath);
      count += 1;
    }
    await page.close();
    await securePrivateTree(visualDir);
    return { count, visualDir };
  } finally {
    await browser.close();
  }
}

async function removeStaleGeneratedVisuals(visualDir: string, safeDays: DailyCodexSummary[]): Promise<void> {
  const currentSafeIds = new Set(safeDays.flatMap((day) => day.socialPosts.map((post) => post.id)));
  const entries = await readdir(visualDir, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".png"))
      .filter((entry) => !currentSafeIds.has(entry.name.slice(0, -".png".length)))
      .map((entry) => unlink(path.join(visualDir, entry.name)))
  );
}

function renderShareCard(day: DailyCodexSummary, post: SocialPostDraft): string {
  const topics = day.topTopics.map((item) => item.value).slice(0, 4);
  const repos = day.topRepositories.map((item) => item.value).slice(0, 3);
  const body = post.platforms.x;
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      width: 1600px;
      height: 900px;
      background: #f4efe4;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #172326;
    }

    .share-card {
      width: 1600px;
      height: 900px;
      padding: 70px;
      display: grid;
      grid-template-rows: auto 1fr auto;
      gap: 44px;
      background:
        linear-gradient(90deg, rgba(20, 124, 114, 0.12), transparent 48%),
        #fffdf8;
      border: 24px solid #f4efe4;
    }

    .top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 48px;
      border-bottom: 2px solid #d8d0c2;
      padding-bottom: 30px;
    }

    .brand {
      font-size: 30px;
      font-weight: 800;
      color: #147c72;
      letter-spacing: 0;
    }

    .date {
      font-size: 28px;
      color: #687276;
      font-weight: 700;
    }

    h1 {
      margin: 0 0 28px;
      font-size: 74px;
      line-height: 1.02;
      max-width: 1180px;
      letter-spacing: 0;
    }

    .body {
      max-width: 1180px;
      font-size: 39px;
      line-height: 1.18;
      white-space: pre-wrap;
      color: #243236;
    }

    .bottom {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 36px;
      align-items: end;
      border-top: 2px solid #d8d0c2;
      padding-top: 30px;
    }

    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
    }

    .chip {
      border: 2px solid #d8d0c2;
      border-radius: 999px;
      padding: 9px 18px;
      font-size: 25px;
      color: #435055;
      background: #f8f4ec;
    }

    .score {
      min-width: 250px;
      text-align: right;
      font-size: 28px;
      color: #687276;
    }

    .score strong {
      display: block;
      font-size: 58px;
      color: #172326;
      line-height: 1;
    }
  </style>
</head>
<body>
  <section class="share-card">
    <div class="top">
      <div class="brand">QAunxi Social Draft</div>
      <div class="date">${escapeHtml(day.date)}</div>
    </div>
    <main>
      <h1>${escapeHtml(post.title)}</h1>
      <div class="body">${escapeHtml(body)}</div>
    </main>
    <div class="bottom">
      <div class="chips">
        ${topics.map((topic) => `<span class="chip">${escapeHtml(topic)}</span>`).join("")}
        ${repos.map((repo) => `<span class="chip">${escapeHtml(repo)}</span>`).join("")}
      </div>
      <div class="score"><strong>${escapeHtml(String(day.averageQualityScore))}</strong>${escapeHtml(day.qualityLabel)} quality</div>
    </div>
  </section>
</body>
</html>`;
}

function hasPrivateSignals(day: DailyCodexSummary, privateTerms: string[]): boolean {
  const text = [
    day.date,
    ...day.topTopics.map((item) => item.value),
    ...day.topRepositories.map((item) => item.value),
    ...day.visualAssets.flatMap((asset) => [asset.sourcePath, asset.projectName ?? "", asset.targetId ?? ""]),
    ...day.socialPosts.flatMap((post) => [post.id, post.title, post.text, post.platforms.x, post.platforms.linkedin])
  ].join(" ");
  return hasPrivateSocialText(text, privateTerms);
}

function dateDaysBefore(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() - days);
  return parsed.toISOString().slice(0, 10);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
