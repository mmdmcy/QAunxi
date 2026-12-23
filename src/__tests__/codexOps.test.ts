import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { DatabaseSync } from "node:sqlite";
import { normalizeAccountRateLimits } from "../codex/accountRateLimits.ts";
import { restoreCodexHistoryFromSqlite, verifyCodexHistorySqlite } from "../codex/historyArchive.ts";
import { analyzeCodexHistory } from "../codex/historyAnalysis.ts";
import { fetchResetCredits } from "../codex/resetCredits.ts";
import { getSocialPost, listSocialPosts, updateSocialPostStatus } from "../codex/socialManager.ts";

describe("Codex reset-credit snapshots", () => {
  it("normalizes the authenticated app-server snapshot without retaining account identity or opaque IDs", () => {
    const snapshot = normalizeAccountRateLimits({
      account: { email: "private@example.com", planType: "prolite" },
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1784488742 }
      },
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [{
          id: "RateLimitResetCredit_secret",
          status: "available",
          resetType: "codexRateLimits",
          grantedAt: 1783964008,
          expiresAt: 1786556008,
          title: "Full reset"
        }]
      }
    }, new Date("2026-07-14T00:00:00.000Z"));

    expect(snapshot.availableCount).toBe(1);
    expect(snapshot.credits[0]?.grantedAt).toBe("2026-07-13T17:33:28.000Z");
    expect(snapshot.rateLimits.codex?.primary?.usedPercent).toBe(10);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
    expect(JSON.stringify(snapshot)).not.toContain("RateLimitResetCredit_secret");
  });

  it("fetches, normalizes, and saves reset-credit expiry data without saving the token", async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-resets-"));
    const result = await fetchResetCredits({
      token: "chatgpt-token",
      outDir,
      now: new Date("2026-07-05T00:00:00.000Z"),
      fetchFn: async (_url, init) => {
        expect(init.headers.Authorization).toBe("Bearer chatgpt-token");
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            available_count: 1,
            credits: [
              {
                status: "available",
                reset_type: "codex_rate_limits",
                granted_at: "2026-06-12T01:19:28.454668Z",
                expires_at: "2026-07-12T01:19:28.454668Z",
                redeemed_at: null
              }
            ]
          })
        };
      }
    });

    expect(result.snapshot.availableCount).toBe(1);
    expect(result.snapshot.credits[0]?.expiresInDays).toBeGreaterThan(6);
    expect(result.savedPath).toBeDefined();
    const saved = await fs.readFile(result.savedPath!, "utf8");
    expect(saved).toContain("codex_rate_limits");
    expect(saved).not.toContain("chatgpt-token");
    await expectPrivateMode(outDir, 0o700);
    await expectPrivateMode(result.savedPath!, 0o600);
    await expectPrivateMode(result.latestPath!, 0o600);
  });

  it("does not expose an authenticated response body in request errors", async () => {
    const request = fetchResetCredits({
      token: "chatgpt-token",
      save: false,
      fetchFn: async () => ({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        json: async () => ({}),
        text: async () => "private-account-id=do-not-print"
      })
    });

    await expect(request).rejects.toThrow("HTTP 403 Forbidden");
    await expect(request).rejects.not.toThrow("private-account-id");
  });
});

describe("Codex history analysis", () => {
  it("groups sessions by day and time, flags frustration, and writes a social catalogue", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-history-"));
    const codexHome = path.join(workspace, "codex-home");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "04");
    const appDir = path.join(workspace, "demo-app");
    const outputDir = path.join(workspace, "out");
    const screenshotPath = path.join(workspace, ".qaunxi", "run", "evidence", "desktop.png");
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.mkdir(appDir, { recursive: true });
    await fs.mkdir(path.dirname(screenshotPath), { recursive: true });
    await fs.writeFile(screenshotPath, "fake image bytes", "utf8");
    await fs.writeFile(
      path.join(workspace, ".qaunxi", "run", "report.json"),
      JSON.stringify(
        {
          startedAt: "2026-07-04T20:45:00.000Z",
          projectName: "Demo App",
          targets: [
            {
              target: { id: "web" },
              browserEvidence: [{ screenshotPath, viewport: { name: "desktop" } }]
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await fs.writeFile(path.join(codexHome, "history.jsonl"), "{\"text\":\"history\"}\n", "utf8");
    const sessionPath = path.join(sessionDir, "rollout-2026-07-04T20-00-00-session-1.jsonl");
    await fs.writeFile(
      sessionPath,
      [
        {
          timestamp: "2026-07-04T20:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "session-1",
            timestamp: "2026-07-04T20:00:00.000Z",
            cwd: appDir,
            cli_version: "0.1.0"
          }
        },
        {
          timestamp: "2026-07-04T20:01:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ text: "this is terrible, codex made a dumb mistake in the web UI again" }]
          }
        },
        {
          timestamp: "2026-07-04T20:01:00.001Z",
          type: "event_msg",
          payload: {
            type: "user_message",
            message: "this is terrible, codex made a dumb mistake in the web UI again"
          }
        },
        {
          timestamp: "2026-07-04T20:01:00.002Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ text: "<skills_instructions>do not learn this injected skill</skills_instructions>" }]
          }
        },
        {
          timestamp: "2026-07-04T20:01:10.000Z",
          type: "event_msg",
          payload: {
            type: "task_started",
            turn_id: "turn-1",
            started_at: 1783195270
          }
        },
        {
          timestamp: "2026-07-04T20:01:10.001Z",
          type: "turn_context",
          payload: {
            turn_id: "turn-1",
            model: "example-model",
            effort: "medium"
          }
        },
        {
          timestamp: "2026-07-04T20:01:11.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 50,
                output_tokens: 20,
                reasoning_output_tokens: 10,
                total_tokens: 120
              }
            },
            rate_limits: {
              primary: { used_percent: 4, window_minutes: 300, resets_at: 1783200000 },
              secondary: { used_percent: 1, window_minutes: 10080, resets_at: 1783800000 }
            }
          }
        },
        {
          timestamp: "2026-07-04T20:02:00.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "edit-1",
            name: "apply_patch",
            arguments: "*** Begin Patch"
          }
        },
        {
          timestamp: "2026-07-04T20:03:00.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "cmd-1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "npm test", workdir: appDir })
          }
        },
        {
          timestamp: "2026-07-04T20:04:00.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "cmd-1",
            output: "Process exited with code 1\n"
          }
        },
        {
          timestamp: "2026-07-04T20:04:01.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 250,
                output_tokens: 80,
                reasoning_output_tokens: 40,
                total_tokens: 580
              }
            },
            rate_limits: {
              primary: { used_percent: 5, window_minutes: 300, resets_at: 1783200000 },
              secondary: { used_percent: 1, window_minutes: 10080, resets_at: 1783800000 }
            }
          }
        },
        {
          timestamp: "2026-07-04T20:04:02.000Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "turn-1",
            duration_ms: 172000,
            time_to_first_token_ms: 1200,
            completed_at: 1783195442
          }
        }
      ].map((item) => JSON.stringify(item)).join("\n") + "\n",
      "utf8"
    );

    const result = await analyzeCodexHistory({
      codexHome,
      qaunxiRoot: workspace,
      outDir: outputDir,
      timezone: "UTC",
      archiveRaw: true,
      generateMissingVisuals: false,
      generateRepoShowcases: false,
      now: new Date("2026-07-05T00:00:00.000Z")
    });

    expect(result.totals.sessions).toBe(1);
    expect(result.totals.userPrompts).toBe(1);
    expect(result.totals.turns).toBe(1);
    expect(result.totals.modelTaggedTurns).toBe(1);
    expect(result.files.rawArchiveDir).toBeDefined();
    expect(await exists(path.join(result.files.rawArchiveDir!, "sessions", "2026", "07", "04", path.basename(sessionPath)))).toBe(true);
    const day = result.days[0]!;
    expect(day.date).toBe("2026-07-04");
    expect(day.frustrated).toBe(true);
    expect(day.unresolvedFailedVerificationCount).toBe(1);
    expect(day.timeBuckets.find((bucket) => bucket.name === "evening")?.sessionCount).toBe(1);
    expect(day.socialPosts.length).toBe(3);
    expect(day.socialPosts[0]?.id).toBe("2026-07-04-builder-log");
    expect(day.socialPosts[0]?.characterCounts.x).toBeLessThanOrEqual(280);
    expect(day.visualAssets[0]?.cataloguePath).toBeDefined();
    expect(await exists(result.files.dailyAnalysisMarkdown)).toBe(true);
    expect(await exists(result.files.findingsMarkdown!)).toBe(true);
    expect(await exists(result.files.sqliteDatabase!)).toBe(true);
    expect(await exists(result.files.socialCatalogueJson!)).toBe(true);
    expect(await exists(result.files.socialDashboard!)).toBe(true);
    await expectPrivateMode(outputDir, 0o700);
    await expectPrivateMode(result.files.manifest, 0o600);
    await expectPrivateMode(result.files.dailyAnalysisJson, 0o600);
    await expectPrivateMode(result.files.findingsMarkdown!, 0o600);
    await expectPrivateMode(result.files.sqliteDatabase!, 0o600);
    const dashboard = await fs.readFile(result.files.socialDashboard!, "utf8");
    expect(dashboard).toContain("QAunxi Social Drafts");
    expect(dashboard).toContain("2026-07-04-builder-log");
    expect(dashboard).toContain("qaunxi-social-dashboard-status-v2");
    expect(dashboard).toContain("Mark ${escapeHtml(platformLabels[platform])} posted");
    expect(dashboard).toContain("Export status");
    expect(await fs.readFile(result.files.socialCatalogue!, "utf8")).toContain("Honest Debug Log");

    const posts = await listSocialPosts({ cataloguePath: result.files.socialCatalogueJson, platform: "x" });
    expect(posts.map((post) => post.id)).toContain("2026-07-04-builder-log");
    const shown = await getSocialPost("2026-07-04-builder-log", {
      cataloguePath: result.files.socialCatalogueJson,
      platform: "x"
    });
    expect(shown.platforms.x.length).toBeLessThanOrEqual(280);

    const statusPath = path.join(outputDir, "social-status.json");
    const updated = await updateSocialPostStatus("2026-07-04-builder-log", {
      cataloguePath: result.files.socialCatalogueJson,
      statusPath,
      platform: "x",
      status: "planned",
      note: "queue this",
      now: new Date("2026-07-05T00:10:00.000Z")
    });
    expect(updated.post.status).toBe("planned");
    expect(updated.post.platformStatus?.note).toBe("queue this");

    const database = new DatabaseSync(result.files.sqliteDatabase!, { readOnly: true });
    try {
      expect(database.prepare("SELECT COUNT(*) AS count FROM sessions").get()).toMatchObject({ count: 1 });
      expect(database.prepare("SELECT COUNT(*) AS count FROM messages WHERE role = 'user'").get()).toMatchObject({ count: 1 });
      expect(database.prepare("SELECT model, reasoning_effort, total_tokens FROM turns").get()).toMatchObject({
        model: "example-model",
        reasoning_effort: "medium",
        total_tokens: 580
      });
      expect(database.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
    } finally {
      database.close();
    }

    const restoreDir = path.join(workspace, "restored");
    const restored = await restoreCodexHistoryFromSqlite({
      databasePath: result.files.sqliteDatabase!,
      outDir: restoreDir
    });
    expect(restored.restoredFiles).toBe(2);
    expect(await fs.readFile(path.join(restoreDir, "history.jsonl"), "utf8")).toBe("{\"text\":\"history\"}\n");
    expect(await fs.readFile(path.join(restoreDir, path.relative(codexHome, sessionPath)), "utf8"))
      .toBe(await fs.readFile(sessionPath, "utf8"));
    await expectPrivateMode(restoreDir, 0o700);
    await expectPrivateMode(path.join(restoreDir, "history.jsonl"), 0o600);
    await expectPrivateMode(path.join(restoreDir, path.relative(codexHome, sessionPath)), 0o600);
    const verified = await verifyCodexHistorySqlite(result.files.sqliteDatabase!);
    expect(verified).toMatchObject({ valid: true, integrityCheck: "ok", checkedFiles: 2 });

    if (process.platform !== "win32") {
      const unsafeRestore = path.join(workspace, "unsafe-restore");
      const escaped = path.join(workspace, "escaped");
      await fs.mkdir(unsafeRestore, { recursive: true });
      await fs.mkdir(escaped, { recursive: true });
      await fs.symlink(escaped, path.join(unsafeRestore, "sessions"));
      await expect(restoreCodexHistoryFromSqlite({
        databasePath: result.files.sqliteDatabase!,
        outDir: unsafeRestore
      })).rejects.toThrow("symlink");
      expect(await fs.readdir(escaped)).toHaveLength(0);
    }

    const noSocialDir = path.join(workspace, "no-social");
    const noSocial = await analyzeCodexHistory({
      codexHome,
      qaunxiRoot: workspace,
      outDir: noSocialDir,
      timezone: "UTC",
      sqlite: false,
      findings: false,
      social: false,
      now: new Date("2026-07-05T00:00:00.000Z")
    });
    expect(noSocial.days.every((item) => item.socialPosts.length === 0 && item.visualAssets.length === 0)).toBe(true);
    expect(noSocial.files.socialAssetsDir).toBeUndefined();
    expect(noSocial.files.socialCatalogue).toBeUndefined();
    expect(noSocial.files.socialCatalogueJson).toBeUndefined();
    expect(noSocial.files.socialDashboard).toBeUndefined();
    expect(noSocial.files.socialGeneratedVisualsDir).toBeUndefined();
    expect(await exists(path.join(noSocialDir, "social-assets"))).toBe(false);
    expect(await exists(path.join(noSocialDir, "social-dashboard"))).toBe(false);

    const filteredSocialDir = path.join(workspace, "filtered-social");
    const filteredSocial = await analyzeCodexHistory({
      codexHome,
      qaunxiRoot: workspace,
      outDir: filteredSocialDir,
      timezone: "UTC",
      sqlite: false,
      findings: false,
      privateTerms: ["demo-app"],
      generateMissingVisuals: false,
      generateRepoShowcases: false,
      now: new Date("2026-07-05T00:00:00.000Z")
    });
    expect(filteredSocial.days[0]?.socialPosts).toEqual([]);
    expect(filteredSocial.days[0]?.visualAssets[0]?.cataloguePath).toBeUndefined();
    expect(await fs.readdir(filteredSocial.files.socialAssetsDir!)).toEqual([]);
    expect(await fs.readFile(filteredSocial.files.socialCatalogueJson!, "utf8")).not.toContain("demo-app");
  });
});

async function expectPrivateMode(filePath: string, expected: number): Promise<void> {
  if (process.platform === "win32") return;
  expect((await fs.stat(filePath)).mode & 0o777).toBe(expected);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
