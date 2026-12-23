import path from "node:path";
import { ensurePrivateDir, writePrivateFile } from "../utils/files.ts";
import type { CodexHistoryResult, DailyCodexSummary, SocialPlatform, SocialPostDraft, VisualAsset } from "./historyAnalysis.ts";
import { hasPrivateSocialText } from "./socialPrivacy.ts";

export interface SocialDashboardOptions {
  dashboardDir?: string;
  recentDays?: number;
  privateTerms?: string[];
}

interface DashboardPost {
  id: string;
  date: string;
  title: string;
  topics: string[];
  repositories: string[];
  platforms: Record<SocialPlatform, string>;
  characterCounts: Record<SocialPlatform, number>;
  qualityLabel: string;
  qualityScore: number;
  needsVisual: boolean;
  visualCandidates: DashboardVisual[];
}

interface DashboardVisual {
  date?: string;
  src: string;
  sourcePath: string;
  projectName?: string;
  viewport?: string;
  title: string;
}

export async function writeSocialDashboard(
  result: CodexHistoryResult,
  options: SocialDashboardOptions = {}
): Promise<string> {
  const dashboardDir = path.resolve(options.dashboardDir ?? path.join(result.outputDir, "social-dashboard"));
  await ensurePrivateDir(dashboardDir);
  const dashboardPath = path.join(dashboardDir, "index.html");
  const data = buildDashboardData(result, dashboardDir, options.recentDays ?? 14, options.privateTerms ?? []);
  await writePrivateFile(dashboardPath, renderDashboardHtml(data));
  return dashboardPath;
}

function buildDashboardData(
  result: CodexHistoryResult,
  dashboardDir: string,
  recentDays: number,
  privateTerms: string[]
): unknown {
  const safeDays = result.days.filter((day) => !hasPrivateSignals(day, privateTerms));
  const newestDate = safeDays.at(-1)?.date ?? result.days.at(-1)?.date;
  const cutoff = newestDate ? dateDaysBefore(newestDate, recentDays - 1) : undefined;
  const recentSafeDays = safeDays.filter((day) => !cutoff || day.date >= cutoff);
  const posts = recentSafeDays.flatMap((day) => day.socialPosts.map((post) => toDashboardPost(day, post, dashboardDir)));
  const generatedVisuals = posts
    .flatMap((post) => post.visualCandidates.map((asset) => ({ ...asset, date: post.date, title: `${post.date} - ${post.title}` })));
  const capturedVisuals = safeDays
    .flatMap((day) => day.visualAssets.map((asset) => toDashboardVisual(asset, dashboardDir, day.date)))
    .filter((asset) => !hasPrivateSocialText(`${asset.title} ${asset.sourcePath} ${asset.projectName ?? ""}`, privateTerms))
    .sort((left, right) => (right.date ?? "").localeCompare(left.date ?? ""))
    .slice(0, 12);
  const visuals = uniqueVisuals([...generatedVisuals, ...capturedVisuals]).slice(0, 24);

  return {
    generatedAt: result.generatedAt,
    timezone: result.timezone,
    newestDate,
    cutoff,
    posts,
    visuals,
    totals: {
      sessions: result.totals.sessions,
      recentPosts: posts.length,
      recentPostsNeedingVisual: posts.filter((post) => post.needsVisual).length,
      visualCandidates: visuals.length
    }
  };
}

function uniqueVisuals(visuals: DashboardVisual[]): DashboardVisual[] {
  const seen = new Set<string>();
  const unique: DashboardVisual[] = [];
  for (const visual of visuals) {
    if (seen.has(visual.sourcePath)) continue;
    seen.add(visual.sourcePath);
    unique.push(visual);
  }
  return unique;
}

function toDashboardPost(day: DailyCodexSummary, post: SocialPostDraft, dashboardDir: string): DashboardPost {
  return {
    id: post.id,
    date: day.date,
    title: post.title,
    topics: day.topTopics.map((item) => item.value),
    repositories: day.topRepositories.map((item) => item.value),
    platforms: post.platforms,
    characterCounts: post.characterCounts,
    qualityLabel: day.qualityLabel,
    qualityScore: day.averageQualityScore,
    needsVisual: post.visualCandidates.length === 0,
    visualCandidates: post.visualCandidates.map((candidate) => ({
      src: toBrowserPath(candidate, dashboardDir),
      sourcePath: toBrowserPath(candidate, dashboardDir),
      title: path.basename(candidate)
    }))
  };
}

function toDashboardVisual(asset: VisualAsset, dashboardDir: string, date?: string): DashboardVisual {
  const sourcePath = asset.cataloguePath ?? asset.sourcePath;
  return {
    date,
    src: toBrowserPath(sourcePath, dashboardDir),
    sourcePath: toBrowserPath(sourcePath, dashboardDir),
    projectName: asset.projectName,
    viewport: asset.viewport,
    title: [date, asset.projectName, asset.viewport].filter(Boolean).join(" - ") || path.basename(sourcePath)
  };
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

function toBrowserPath(filePath: string, dashboardDir: string): string {
  const relative = path.relative(dashboardDir, path.resolve(filePath));
  return relative.split(path.sep).join("/");
}

function dateDaysBefore(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() - days);
  return parsed.toISOString().slice(0, 10);
}

function renderDashboardHtml(data: unknown): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>QAunxi Social Drafts</title>
  <link rel="icon" href="data:,">
  <style>
    :root {
      color-scheme: light;
      --bg: #f7f4ee;
      --panel: #fffdf8;
      --ink: #1e2528;
      --muted: #687276;
      --line: #d9d3c8;
      --teal: #147c72;
      --teal-soft: #d9efec;
      --red: #b64835;
      --amber: #b9791e;
      --blue: #355f91;
      --shadow: 0 10px 30px rgba(24, 34, 36, 0.08);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.45;
    }

    button, select, textarea, input {
      font: inherit;
    }

    button {
      border: 1px solid var(--line);
      background: var(--panel);
      color: var(--ink);
      border-radius: 8px;
      min-height: 36px;
      padding: 7px 11px;
      cursor: pointer;
    }

    button.active {
      border-color: var(--teal);
      background: var(--teal-soft);
      color: #0d514c;
    }

    .shell {
      max-width: 1320px;
      margin: 0 auto;
      padding: 24px;
    }

    header {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 20px;
      align-items: end;
      padding: 16px 0 22px;
      border-bottom: 1px solid var(--line);
    }

    h1 {
      margin: 0;
      font-size: 30px;
      line-height: 1.1;
      letter-spacing: 0;
    }

    .subhead {
      margin: 8px 0 0;
      color: var(--muted);
      max-width: 760px;
    }

    .stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(100px, 1fr));
      gap: 8px;
    }

    .stat {
      border: 1px solid var(--line);
      background: var(--panel);
      border-radius: 8px;
      padding: 10px;
      min-width: 110px;
    }

    .stat b {
      display: block;
      font-size: 20px;
    }

    .stat span {
      color: var(--muted);
      font-size: 12px;
    }

    .toolbar {
      display: grid;
      grid-template-columns: minmax(220px, 1fr) auto auto auto auto;
      gap: 12px;
      align-items: center;
      margin: 18px 0;
    }

    .search {
      width: 100%;
      border: 1px solid var(--line);
      border-radius: 8px;
      min-height: 40px;
      padding: 8px 12px;
      background: var(--panel);
      color: var(--ink);
    }

    .segmented {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--muted);
      white-space: nowrap;
    }

    .status-tools {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      justify-content: flex-end;
    }

    .section-title {
      margin: 28px 0 12px;
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }

    .section-title h2 {
      margin: 0;
      font-size: 18px;
      letter-spacing: 0;
    }

    .note {
      color: var(--muted);
      font-size: 13px;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(330px, 1fr));
      gap: 14px;
    }

    .card {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }

    .card.is-posted {
      border-color: rgba(20, 124, 114, 0.5);
      box-shadow: 0 10px 30px rgba(20, 124, 114, 0.12);
    }

    .card-head {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 10px;
      align-items: start;
    }

    .card h3 {
      margin: 0;
      font-size: 16px;
      letter-spacing: 0;
    }

    .meta {
      color: var(--muted);
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .badge-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .badge {
      border-radius: 999px;
      border: 1px solid var(--line);
      padding: 3px 8px;
      font-size: 12px;
      color: var(--muted);
      background: #faf7f0;
    }

    .badge.warn {
      color: var(--amber);
      border-color: rgba(185, 121, 30, 0.35);
      background: #fff5df;
    }

    .badge.ready {
      color: var(--teal);
      border-color: rgba(20, 124, 114, 0.32);
      background: var(--teal-soft);
    }

    textarea {
      width: 100%;
      min-height: 150px;
      resize: vertical;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 10px;
      color: var(--ink);
      background: #fffefa;
    }

    .post-visual {
      display: block;
      width: 100%;
      aspect-ratio: 16 / 9;
      object-fit: cover;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #efe8db;
    }

    .actions {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      align-items: center;
      flex-wrap: wrap;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid var(--line);
      border-radius: 999px;
      min-height: 28px;
      padding: 3px 9px;
      color: var(--muted);
      background: #faf7f0;
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0;
    }

    .status-pill.planned {
      color: var(--blue);
      border-color: rgba(53, 95, 145, 0.35);
      background: #e9f1fb;
    }

    .status-pill.posted {
      color: var(--teal);
      border-color: rgba(20, 124, 114, 0.35);
      background: var(--teal-soft);
    }

    .status-pill.skipped {
      color: var(--red);
      border-color: rgba(182, 72, 53, 0.35);
      background: #fff0ed;
    }

    .platform-tracker {
      display: grid;
      gap: 7px;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 9px;
      background: #fbf8f1;
    }

    .platform-row {
      display: grid;
      grid-template-columns: 72px 76px 1fr;
      gap: 8px;
      align-items: center;
    }

    .platform-name {
      font-size: 13px;
      font-weight: 800;
    }

    .mini-actions {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
      justify-content: flex-end;
    }

    .mini-actions button {
      min-height: 28px;
      padding: 3px 8px;
      font-size: 12px;
    }

    .gallery {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 14px;
    }

    .visual-card {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      box-shadow: var(--shadow);
    }

    .visual-card img {
      display: block;
      width: 100%;
      aspect-ratio: 16 / 10;
      object-fit: cover;
      background: #efe8db;
      border-bottom: 1px solid var(--line);
    }

    .visual-card .caption {
      padding: 10px;
    }

    .empty {
      border: 1px dashed var(--line);
      background: rgba(255, 253, 248, 0.6);
      border-radius: 8px;
      padding: 20px;
      color: var(--muted);
    }

    @media (max-width: 760px) {
      .shell { padding: 16px; }
      header { grid-template-columns: 1fr; }
      .toolbar { grid-template-columns: 1fr; }
      .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .platform-row { grid-template-columns: 64px 72px 1fr; }
      .status-tools { justify-content: flex-start; }
      .toggle input { width: 22px; height: 22px; }
      .segmented button,
      .status-tools button,
      .actions button {
        min-height: 44px;
        min-width: 44px;
      }
      .mini-actions button {
        min-width: 68px;
        min-height: 44px;
        padding: 6px 10px;
        font-size: 13px;
      }
      h1 { font-size: 25px; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div>
        <h1>QAunxi Social Drafts</h1>
        <p class="subhead">Recent public-safe drafts from local Codex history. Sensitive work signals are excluded; drafts without visuals are marked so they do not get posted as visual showcases by accident.</p>
      </div>
      <div class="stats">
        <div class="stat"><b data-stat="recentPosts">0</b><span>drafts</span></div>
        <div class="stat"><b data-stat="visualCandidates">0</b><span>visuals</span></div>
        <div class="stat"><b data-stat="recentPostsNeedingVisual">0</b><span>need visual</span></div>
        <div class="stat"><b data-stat="postedMarks">0</b><span>posted marks</span></div>
      </div>
    </header>

    <div class="toolbar">
      <input class="search" id="search" type="search" placeholder="Search drafts, repos, topics">
      <div class="segmented" aria-label="Platform">
        <button class="active" data-platform="x">X</button>
        <button data-platform="linkedin">LinkedIn</button>
        <button data-platform="mastodon">Mastodon</button>
        <button data-platform="generic">Generic</button>
      </div>
      <label class="toggle"><input id="hideNeedsVisual" type="checkbox"> hide needs-visual</label>
      <label class="toggle"><input id="hidePosted" type="checkbox"> hide posted</label>
      <div class="status-tools">
        <button id="exportStatus" type="button">Export status</button>
        <button id="importStatus" type="button">Import status</button>
        <input id="importStatusFile" type="file" accept="application/json" hidden>
      </div>
    </div>

    <div class="section-title">
      <h2>Post Drafts</h2>
      <span class="note" id="rangeNote"></span>
    </div>
    <main class="grid" id="postGrid"></main>

    <div class="section-title">
      <h2>Latest Visual Evidence</h2>
      <span class="note">Use these when a recent draft needs a screenshot or when reposting older visual work.</span>
    </div>
    <section class="gallery" id="visualGallery"></section>
  </div>

  <script id="dashboard-data" type="application/json">${escapeScriptJson(JSON.stringify(data))}</script>
  <script>
    const data = JSON.parse(document.getElementById('dashboard-data').textContent);
    const stateKey = 'qaunxi-social-dashboard-status-v2';
    const legacyStateKey = 'qaunxi-social-dashboard-status';
    const platforms = ['x', 'linkedin', 'mastodon', 'generic'];
    const platformLabels = { x: 'X', linkedin: 'LinkedIn', mastodon: 'Mastodon', generic: 'Generic' };
    const workflowStatuses = ['draft', 'planned', 'posted', 'skipped'];
    let state = loadState();
    let platform = 'x';
    let query = '';
    let hideNeedsVisual = false;
    let hidePosted = false;

    const grid = document.getElementById('postGrid');
    const gallery = document.getElementById('visualGallery');
    const search = document.getElementById('search');
    const hideInput = document.getElementById('hideNeedsVisual');
    const hidePostedInput = document.getElementById('hidePosted');
    const exportButton = document.getElementById('exportStatus');
    const importButton = document.getElementById('importStatus');
    const importInput = document.getElementById('importStatusFile');

    updateStats();
    document.getElementById('rangeNote').textContent = data.cutoff && data.newestDate ? data.cutoff + ' to ' + data.newestDate : '';

    document.querySelectorAll('[data-platform]').forEach((button) => {
      button.addEventListener('click', () => {
        platform = button.dataset.platform;
        document.querySelectorAll('[data-platform]').forEach((item) => item.classList.toggle('active', item === button));
        renderPosts();
      });
    });

    search.addEventListener('input', () => {
      query = search.value.trim().toLowerCase();
      renderPosts();
    });

    hideInput.addEventListener('change', () => {
      hideNeedsVisual = hideInput.checked;
      renderPosts();
    });

    hidePostedInput.addEventListener('change', () => {
      hidePosted = hidePostedInput.checked;
      renderPosts();
    });

    exportButton.addEventListener('click', () => exportStatus(exportButton));
    importButton.addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      try {
        const imported = normalizeState(JSON.parse(await file.text()));
        if (!imported) throw new Error('Invalid status file');
        mergeState(imported);
        saveState();
        renderPosts();
        flashButton(importButton, 'Imported');
      } catch {
        flashButton(importButton, 'Invalid JSON');
      } finally {
        importInput.value = '';
      }
    });

    function statusFor(id, platformName) {
      return state.posts[id]?.platforms?.[platformName]?.status || 'draft';
    }

    function setPlatformStatus(id, platformName, status) {
      const now = new Date().toISOString();
      const postState = state.posts[id] || { platforms: {} };
      if (status === 'draft') {
        delete postState.platforms[platformName];
      } else {
        postState.platforms[platformName] = { status, updatedAt: now };
      }
      if (Object.keys(postState.platforms).length > 0) {
        state.posts[id] = postState;
      } else {
        delete state.posts[id];
      }
      saveState();
      renderPosts();
    }

    function renderPosts() {
      const posts = data.posts.filter((post) => {
        const currentStatus = statusFor(post.id, platform);
        const haystack = [post.id, post.date, post.title, ...post.topics, ...post.repositories, post.platforms[platform]].join(' ').toLowerCase();
        if (query && !haystack.includes(query)) return false;
        if (hideNeedsVisual && post.needsVisual) return false;
        if (hidePosted && currentStatus === 'posted') return false;
        return true;
      });

      grid.innerHTML = '';
      if (posts.length === 0) {
        grid.innerHTML = '<div class="empty">No drafts match the current filters.</div>';
        return;
      }

      for (const post of posts) {
        const card = document.createElement('article');
        const text = post.platforms[platform];
        const currentStatus = statusFor(post.id, platform);
        card.className = 'card' + (currentStatus === 'posted' ? ' is-posted' : '');
        card.innerHTML = \`
          <div class="card-head">
            <div>
              <h3>\${escapeHtml(post.title)}</h3>
              <div class="meta">\${escapeHtml(post.date)} · \${escapeHtml(post.id)} · \${post.characterCounts[platform]} chars</div>
            </div>
            <span class="status-pill \${escapeAttr(currentStatus)}">\${escapeHtml(platformLabels[platform] + ' ' + currentStatus)}</span>
          </div>
          <div class="badge-row">
            <span class="badge \${post.needsVisual ? 'warn' : 'ready'}">\${post.needsVisual ? 'needs visual' : 'visual ready'}</span>
            <span class="badge">\${escapeHtml(post.qualityScore + '/100 ' + post.qualityLabel)}</span>
            \${post.topics.slice(0, 4).map((topic) => '<span class="badge">' + escapeHtml(topic) + '</span>').join('')}
          </div>
          \${post.visualCandidates[0] ? '<img class="post-visual" src="' + escapeAttr(post.visualCandidates[0].src) + '" alt="' + escapeAttr(post.title + ' visual') + '">' : ''}
          <textarea readonly data-copy-text>\${escapeHtml(text)}</textarea>
          \${renderPlatformTracker(post)}
          <div class="actions">
            <button data-copy="\${escapeHtml(post.id)}">Copy \${escapeHtml(platform)}</button>
            <button data-mark-current="\${escapeHtml(post.id)}">Mark \${escapeHtml(platformLabels[platform])} posted</button>
            <span class="meta">\${post.visualCandidates.length} visual candidate\${post.visualCandidates.length === 1 ? '' : 's'}</span>
          </div>
        \`;
        card.querySelectorAll('[data-status-value]').forEach((button) => {
          button.addEventListener('click', () => {
            setPlatformStatus(button.dataset.statusId, button.dataset.statusPlatform, button.dataset.statusValue);
          });
        });
        card.querySelector('[data-copy]').addEventListener('click', async () => {
          await copyText(text, card.querySelector('[data-copy]'));
        });
        card.querySelector('[data-mark-current]').addEventListener('click', () => setPlatformStatus(post.id, platform, 'posted'));
        grid.appendChild(card);
      }
    }

    function renderPlatformTracker(post) {
      return '<div class="platform-tracker">' + platforms.map((platformName) => {
        const status = statusFor(post.id, platformName);
        return \`
          <div class="platform-row">
            <span class="platform-name">\${escapeHtml(platformLabels[platformName])}</span>
            <span class="status-pill \${escapeAttr(status)}">\${escapeHtml(status)}</span>
            <div class="mini-actions">
              \${['planned', 'posted', 'skipped', 'draft'].map((item) => {
                const label = item === 'draft' ? 'Reset' : item.charAt(0).toUpperCase() + item.slice(1);
                const active = item === status ? ' active' : '';
                return '<button class="' + active.trim() + '" data-status-id="' + escapeAttr(post.id) + '" data-status-platform="' + escapeAttr(platformName) + '" data-status-value="' + escapeAttr(item) + '">' + escapeHtml(label) + '</button>';
              }).join('')}
            </div>
          </div>
        \`;
      }).join('') + '</div>';
    }

    function renderGallery() {
      gallery.innerHTML = '';
      if (!data.visuals.length) {
        gallery.innerHTML = '<div class="empty">No safe visual evidence was found in the local QAunxi reports.</div>';
        return;
      }
      for (const visual of data.visuals) {
        const card = document.createElement('figure');
        card.className = 'visual-card';
        card.innerHTML = \`
          <img src="\${escapeAttr(visual.src)}" alt="\${escapeAttr(visual.title)}">
          <figcaption class="caption">
            <strong>\${escapeHtml(visual.title)}</strong>
            <div class="meta">\${escapeHtml(visual.sourcePath)}</div>
          </figcaption>
        \`;
        gallery.appendChild(card);
      }
    }

    async function copyText(text, button) {
      try {
        await navigator.clipboard.writeText(text);
        const old = button.textContent;
        button.textContent = 'Copied';
        setTimeout(() => { button.textContent = old; }, 1200);
      } catch {
        const textarea = button.closest('.card').querySelector('textarea');
        textarea.focus();
        textarea.select();
      }
    }

    function updateStats() {
      for (const [key, value] of Object.entries(data.totals)) {
        setStat(key, value);
      }
      setStat('postedMarks', postedMarkCount());
    }

    function setStat(key, value) {
      const node = document.querySelector('[data-stat="' + key + '"]');
      if (node) node.textContent = String(value);
    }

    function postedMarkCount() {
      return Object.values(state.posts).reduce((total, postState) => {
        return total + Object.values(postState.platforms || {}).filter((entry) => entry.status === 'posted').length;
      }, 0);
    }

    function saveState() {
      state.updatedAt = new Date().toISOString();
      localStorage.setItem(stateKey, JSON.stringify(state));
      updateStats();
    }

    function loadState() {
      const current = normalizeState(readStoredJson(stateKey));
      if (current) return current;
      const migrated = migrateLegacyState(readStoredJson(legacyStateKey));
      if (migrated) {
        localStorage.setItem(stateKey, JSON.stringify(migrated));
        return migrated;
      }
      return emptyState();
    }

    function emptyState() {
      return { updatedAt: new Date(0).toISOString(), posts: {} };
    }

    function readStoredJson(key) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : undefined;
      } catch {
        return undefined;
      }
    }

    function migrateLegacyState(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const migrated = emptyState();
      const now = new Date().toISOString();
      for (const [id, status] of Object.entries(value)) {
        if (!workflowStatuses.includes(status) || status === 'draft') continue;
        migrated.posts[id] = { platforms: { x: { status, updatedAt: now } } };
      }
      return Object.keys(migrated.posts).length ? migrated : undefined;
    }

    function normalizeState(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const normalized = {
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date(0).toISOString(),
        posts: {}
      };
      if (!value.posts || typeof value.posts !== 'object' || Array.isArray(value.posts)) return normalized;
      for (const [id, rawPost] of Object.entries(value.posts)) {
        if (!rawPost || typeof rawPost !== 'object' || !rawPost.platforms || typeof rawPost.platforms !== 'object') continue;
        const platformsRecord = {};
        for (const platformName of platforms) {
          const rawEntry = rawPost.platforms[platformName];
          if (!rawEntry || typeof rawEntry !== 'object' || !workflowStatuses.includes(rawEntry.status) || rawEntry.status === 'draft') continue;
          platformsRecord[platformName] = {
            status: rawEntry.status,
            updatedAt: typeof rawEntry.updatedAt === 'string' ? rawEntry.updatedAt : normalized.updatedAt
          };
          if (typeof rawEntry.url === 'string') platformsRecord[platformName].url = rawEntry.url;
          if (typeof rawEntry.note === 'string') platformsRecord[platformName].note = rawEntry.note;
        }
        if (Object.keys(platformsRecord).length > 0) {
          normalized.posts[id] = { platforms: platformsRecord };
        }
      }
      return normalized;
    }

    function mergeState(imported) {
      for (const [id, importedPost] of Object.entries(imported.posts)) {
        const existing = state.posts[id] || { platforms: {} };
        existing.platforms = { ...existing.platforms, ...importedPost.platforms };
        state.posts[id] = existing;
      }
    }

    function exportStatus(button) {
      const payload = { ...state, exportedAt: new Date().toISOString() };
      const blob = new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'qaunxi-social-post-status.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 500);
      flashButton(button, 'Exported');
    }

    function flashButton(button, text) {
      const old = button.textContent;
      button.textContent = text;
      setTimeout(() => { button.textContent = old; }, 1400);
    }

    function escapeHtml(value) {
      return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
    }

    function escapeAttr(value) {
      return escapeHtml(value).replaceAll(String.fromCharCode(96), '&#96;');
    }

    renderPosts();
    renderGallery();
  </script>
</body>
</html>
`;
}

function escapeScriptJson(value: string): string {
  return value.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}
