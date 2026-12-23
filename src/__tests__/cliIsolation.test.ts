import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("review startup does not load browser, account, history or social modules", () => {
  const result = spawnSync(process.execPath, ["src/cli.ts", "review", "--help"], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env: { ...process.env, NODE_DEBUG: "esm" }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /file:[^\n]*\/core\/runQa\.ts/);
  assert.doesNotMatch(result.stderr, /file:[^\n]*(?:browser|historyAnalysis|historyArchive|accountRateLimits|resetCredits|resetPrediction|socialManager)\.ts/);
});
