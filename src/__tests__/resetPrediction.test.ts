import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import {
  appendResetObservations,
  classifyResetSignalTags,
  createBankedCreditObservation,
  createManualResetObservation,
  normalizeStatusIncident,
  normalizeXPost,
  predictReset
} from "../codex/resetPrediction.ts";
import { normalizeAccountRateLimits } from "../codex/accountRateLimits.ts";

describe("Codex reset prediction", () => {
  it("tracks banked credits separately from consumed reset events", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const snapshot = normalizeAccountRateLimits({
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          { status: "available", grantedAt: 1782935935, expiresAt: 1785527935 },
          { status: "available", grantedAt: 1783890509, expiresAt: 1786482509 }
        ]
      }
    }, new Date("2026-07-14T00:00:00.000Z"));
    await appendResetObservations({
      observationsPath,
      observations: [createBankedCreditObservation(snapshot)]
    });

    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-14T00:00:00.000Z") });
    expect(prediction.resetObservations).toBe(0);
    expect(prediction.bankedCredits?.availableCount).toBe(2);
    expect(prediction.bankedCredits?.grantIntervalsDays).toEqual([11.05]);
    expect(prediction.confidence).toBe("insufficient-data");
    if (process.platform !== "win32") {
      expect((await fs.stat(workspace)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(observationsPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("keeps manual attribution separate and refuses to invent an interval from one event", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const reset = createManualResetObservation({
      observedAt: "2026-07-12T21:07:00+02:00",
      note: "User reported a reset just now."
    });
    const saved = await appendResetObservations({ observationsPath, observations: [reset] });
    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-12T21:30:00+02:00") });

    expect(saved.added).toBe(1);
    expect(reset.resetMode).toBe("manual-reported");
    expect(prediction.confidence).toBe("insufficient-data");
    expect(prediction.medianIntervalDays).toBeUndefined();
    expect(prediction.reasons[0]).toContain("at least 2");
  });

  it("combines an observed interval with tagged public signals", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const first = createManualResetObservation({ observedAt: "2026-06-01T12:00:00Z" });
    const second = createManualResetObservation({ observedAt: "2026-06-11T12:00:00Z" });
    const xPost = normalizeXPost({
      text: "Example Maintainer @example Jul 10, 2026 We have reset everyone's limits to make up for the slowdown.",
      href: "/example/status/123"
    }, {
      profileUrl: "https://x.com/example",
      observedAt: "2026-07-12T12:00:00Z"
    });
    expect(xPost?.tags).toEqual(expect.arrayContaining(["manual-reset", "compensation-context"]));
    expect(xPost?.postedOn).toBe("2026-07-10");
    await appendResetObservations({
      observationsPath,
      observations: [first, second, xPost!]
    });

    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-12T12:00:00Z") });
    expect(prediction.resetObservations).toBe(2);
    expect(prediction.medianIntervalDays).toBe(10);
    expect(prediction.expectedWindow).toBeDefined();
    expect(prediction.probabilityNext7Days).toBeGreaterThan(0);
    expect(prediction.recentSignalCount).toBe(1);
    expect(prediction.status).toBe("signals-present");
  });

  it("classifies status incidents without treating resolved history as active", () => {
    expect(classifyResetSignalTags("Codex Usage Limits Depleting Faster Than Expected"))
      .toEqual(expect.arrayContaining(["codex", "limit"]));
    const incident = normalizeStatusIncident({
      incidentUrl: "https://status.openai.com/incidents/example",
      title: "Codex Usage Limits Depleting Faster Than Expected",
      summary: "All impacted services have now fully recovered.",
      listedOn: "2026-06-29",
      timeLabel: "7:06 PM"
    }, {
      pageUrl: "https://status.openai.com/history",
      observedAt: "2026-07-12T12:00:00Z",
      history: true
    });
    expect(incident.status).toBe("resolved");
    expect(incident.tags).toContain("status-signal");
  });

  it("recognizes a currently propagating reset and decodes the canonical X timestamp", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const post = normalizeXPost({
      text: "Hello. We have reached 8M active users across Codex and ChatGPT Work. We are once again resetting the usage limits for all.",
      href: "/example/status/2077114657797046272",
      timeLabel: "45 minutes ago"
    }, {
      profileUrl: "https://social-mirror.example/example",
      observedAt: "2026-07-14T20:20:00.000Z"
    });

    expect(post?.postUrl).toBe("https://x.com/example/status/2077114657797046272");
    expect(post?.postedOn).toBe("2026-07-14T19:35:00.000Z");
    expect(post?.tags).toEqual(expect.arrayContaining(["reset-announced", "manual-reset", "full-reset", "milestone"]));
    await appendResetObservations({ observationsPath, observations: [post!] });

    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-14T20:20:00.000Z") });
    expect(prediction.status).toBe("reset-announced");
    expect(prediction.confidence).toBe("high");
    expect(prediction.signalScore).toBeGreaterThan(0.9);
    expect(prediction.imminentReset).toMatchObject({
      phase: "propagating",
      resetMode: "immediate",
      scope: "full",
      announcedAt: "2026-07-14T19:35:00.000Z",
      propagationSamples: 0,
      timingBasis: "announcement-language"
    });
    expect(prediction.imminentReset?.expectedWindow.to).toBe("2026-07-14T21:05:00.000Z");
  });

  it("learns the propagation lag from a prior announcement-to-reset pair", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const priorAnnouncement = normalizeXPost({
      text: "We hit 6M active users, and are landing a usage reset in the next hour.",
      href: "/example/status/2076365974533046272"
    }, {
      profileUrl: "https://social-mirror.example/alternate-source",
      observedAt: "2026-07-14T20:20:00.000Z"
    });
    const currentAnnouncement = normalizeXPost({
      text: "We reached 8M active users across Codex. We are once again resetting the usage limits for all.",
      href: "/example/status/2077114657797046272"
    }, {
      profileUrl: "https://social-mirror.example/example",
      observedAt: "2026-07-14T20:20:00.000Z"
    });
    const bankedMilestone = normalizeXPost({
      text: "Thank you to the 7M active users using Codex. We have added a banked reset to everyone's account to celebrate the milestone.",
      href: "/example/status/2076735912145846272"
    }, {
      profileUrl: "https://social-mirror.example/example",
      observedAt: "2026-07-14T20:20:00.000Z"
    });
    const observedReset = createManualResetObservation({ observedAt: "2026-07-12T19:07:00.000Z" });
    await appendResetObservations({
      observationsPath,
      observations: [priorAnnouncement!, bankedMilestone!, currentAnnouncement!, observedReset]
    });

    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-14T20:20:00.000Z") });
    expect(priorAnnouncement?.account).toBe("example");
    expect(prediction.imminentReset).toMatchObject({
      propagationSamples: 1,
      timingBasis: "observed-arrival-lag",
      mostLikelyAt: "2026-07-14T20:42:00.000Z"
    });
    expect(prediction.imminentReset?.expectedWindow.to).toBe("2026-07-14T21:12:00.000Z");
    expect(prediction.milestoneForecast).toMatchObject({
      nextActiveUsersMillions: 9,
      resetActionRate: 1,
      nextResetModeHint: "banked",
      modeConfidence: "low",
      confidence: "medium",
      medianIntervalHours: 24.79
    });
  });

  it("does not let old resolved generic Codex incidents inflate the live signal score", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const incidents = Array.from({ length: 5 }, (_, index) => normalizeStatusIncident({
      incidentUrl: `https://status.openai.com/incidents/generic-${index}`,
      title: "Elevated errors in Codex",
      summary: "All impacted services have now fully recovered.",
      listedOn: `2026-06-${String(10 + index).padStart(2, "0")}`
    }, {
      pageUrl: "https://status.openai.com/history",
      observedAt: "2026-07-14T20:20:00.000Z",
      history: true
    }));
    await appendResetObservations({ observationsPath, observations: incidents });

    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-14T20:20:00.000Z") });
    expect(prediction.signalScore).toBe(0);
    expect(prediction.recentSignalCount).toBe(0);
  });

  it("moves an announced reset to confirmed after an account-observed landing", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-reset-prediction-"));
    const observationsPath = path.join(workspace, "observations.json");
    const post = normalizeXPost({
      text: "We reached 8M active users. We are once again resetting the usage limits for all Codex users.",
      href: "/example/status/2077114657797046272"
    }, {
      profileUrl: "https://social-mirror.example/example",
      observedAt: "2026-07-14T20:40:00.000Z"
    });
    const landed = createManualResetObservation({
      observedAt: "2026-07-14T20:35:37.000Z",
      source: "account-check",
      resetMode: "manual-confirmed"
    });
    await appendResetObservations({ observationsPath, observations: [post!, landed] });

    const prediction = await predictReset({ observationsPath, now: new Date("2026-07-14T20:40:00.000Z") });
    expect(prediction.status).toBe("reset-confirmed");
    expect(prediction.imminentReset).toMatchObject({
      phase: "landed-confirmed",
      landedAt: "2026-07-14T20:35:37.000Z"
    });
  });
});
