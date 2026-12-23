import { it } from "node:test";
import assert from "node:assert/strict";
import { evaluateCodexSessionEvidence } from "../checks/codexSessionChecks.ts";
import type { CodexSessionEvidence } from "../core/types.ts";

const at = (second: number) => new Date(second * 1000).toISOString();
const base: CodexSessionEvidence = {
  targetId: "s", codexHome: ".", cwd: ".", sourceFound: true, plans: [], toolCalls: [],
  userPrompts: [{ timestamp: at(1), text: "1. Fix the handoff hook\n2. Check retries" }],
  assistantMessages: [{ timestamp: at(5), text: "Done. Tests passed." }],
  fileChanges: [{ timestamp: at(2), path: "hooks.ts" }],
  commands: [{ timestamp: at(3), command: "npm test", exitCode: 0 }],
  hookPrompts: [], activeStandards: [], truncated: false, durationMs: 0
};
function gaps(change: Partial<CodexSessionEvidence> = {}) {
  return evaluateCodexSessionEvidence({ ...base, ...change }, undefined)
    .find((f) => f.id.endsWith("acceptance-evidence-gap"))?.evidence ?? [];
}

it("does not mistake green unit tests and a launch for task coverage", () => {
  assert.equal(gaps({ toolCalls: [{ name: "spawn_agent", ok: true, timestamp: at(4) }] }).length, 4);
  for (const command of [
    { command: "python test_live_regression.py", exitCode: 1, timestamp: at(3) },
    { command: "python test_live_regression.py", exitCode: 0, timestamp: at(1) },
    { command: "npm test", exitCode: 0, timestamp: at(3), outputSample: "unit tests passed\nintegration and negative tests skipped" },
    { command: "python integration.py", exitCode: 0, timestamp: at(3), outputSample: "1 unit test passed" },
    { command: "true integration negative", exitCode: 0, timestamp: at(3), outputSample: "ok rejects invalid" },
    { command: "mock_integration_negative", exitCode: 0, timestamp: at(3), outputSample: "ok rejects invalid" },
    { command: "echo test_live_regression.py", exitCode: 0, timestamp: at(3) },
    { command: "python test_live_regression.py", exitCode: 0, timestamp: at(3), outputSample: "0 tests ran" }
  ]) assert.equal(gaps({ commands: [command] }).length, 4);
});

it("accepts checked outcomes and ignores routine answers, old work and explicit blockers", () => {
  assert.deepEqual(gaps({
    commands: [{ timestamp: at(3), command: "npm run integration", exitCode: 0, outputSample: "PASS integration CLI rejects invalid input" }],
    toolCalls: [{ name: "independent_review_returned", ok: true, reviewStartedAt: at(3), timestamp: at(4) }],
    assistantMessages: [{ timestamp: at(5), text: "1. Fixed the handoff\n2. Verified retries" }]
  }), []);
  assert.deepEqual(gaps({ fileChanges: [] }), []);
  assert.deepEqual(gaps({ userPrompts: [{ text: "Explain the result", timestamp: at(4) }] }), []);
  assert.deepEqual(gaps({ assistantMessages: [{ timestamp: at(5), text: "Blocked. Not verified." }] }), []);
  assert.deepEqual(gaps({ assistantMessages: [{ timestamp: at(5), text: "Done", phase: "commentary" }] }), []);
});

it("keeps a review started before the edit open and rejects a bare checklist", () => {
  const result = gaps({
    toolCalls: [{ name: "independent_review_returned", ok: true, reviewStartedAt: at(1), timestamp: at(4) }],
    assistantMessages: [{ text: "1. Done.\n2. Done.", timestamp: at(5) }]
  });
  assert.equal(result.length, 4);
});

it("correlates the review assignment with its own final receipt", async () => {
  const { captureCodexSessionTarget } = await import("../evidence/codexSession.ts");
  const fs = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const cwd = await fs.mkdtemp(join(tmpdir(), "review-receipt-"));
  try {
    await fs.mkdir(join(cwd, "sessions"));
    const receipt = (author: string, type: string, body: string) => ({
      type: "agent_message", author, recipient: "/root",
      content: [{ type: "input_text", text: "Message Type: " + type + "\nPayload:\n" + body }]
    });
    const records = [
      { type: "function_call", name: "spawn_agent", call_id: "a",
        arguments: JSON.stringify({ task_name: "check", message: "Review the export workflow" }) },
      { type: "function_call_output", call_id: "a", output: "agent started" },
      receipt("/root/other", "FINAL_ANSWER", "Reviewed the wrong task."),
      receipt("/root/check", "MESSAGE", "Work in progress."),
      receipt("/root/check", "FINAL_ANSWER", "Could not review the task."),
      receipt("/root/check", "FINAL_ANSWER", "Reviewed. The negative case catches the original bug.")
    ];
    await fs.writeFile(join(cwd, "sessions", "rollout-s.jsonl"), records.map((payload, i) =>
      JSON.stringify({ type: "response_item", timestamp: at(i + 1), payload })).join("\n"));
    const session = await captureCodexSessionTarget({
      target: { id: "s", kind: "codex-session", cwd, codexHome: cwd, agent: "codex", sessionId: "s" },
      learning: { enabled: false, autoPromoteExplicit: false }
    });
    const reviews = session.toolCalls.filter((call) => call.name === "independent_review_returned");
    assert.deepEqual(reviews, [{ name: "independent_review_returned", ok: true, reviewStartedAt: at(1), timestamp: at(6) }]);
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
});

it("checks each successful step without crediting a masked failure", () => {
  const assess = (command: string) => gaps({ commands: [{
    command, timestamp: at(3), exitCode: 0, outputSample: "PASS integration rejects invalid files"
  }] }).some((gap) => gap.includes("real entry point"));
  assert.equal(assess("cd sample; npm test && python3 test_integration.py"), false);
  assert.equal(assess("python3 test_integration.py || true"), true);
  assert.equal(assess("python3 test_integration.py; npm test"), true);
});

it("recognizes passing negative cases and rejects failures and unrelated tests", () => {
  for (const [command, outputSample, expected] of [
    ["env -u GOROOT go test ./...", "--- PASS: TestRejectsWrongCheckout", true],
    ["go test ./...", "--- PASS: TestLocalReview/failed", true],
    ["npm test", "✔ warns for different package", true],
    ["go test ./...", "--- FAIL: TestRejectsWrongCheckout", false],
    ["go test ./...", "--- SKIP: TestRejectsWrongCheckout", false],
    ["go test ./...", "10 passed, 0 failed", false],
    ["go test ./...", "--- PASS: TestValidCheckout", false]
  ] as const) {
    const result = gaps({commands: [{command, outputSample, timestamp: at(3), exitCode: 0}]});
    assert.equal(!result.some((gap) => gap.includes("negative or regression")), expected, outputSample);
  }
});

it("distinguishes end-to-end privacy terms from runtime claims", () => {
  const assess = (text: string) => gaps({ fileChanges: [], commands: [],
    userPrompts: [{ timestamp: at(1), text: "Compare privacy policies." }],
    assistantMessages: [{ timestamp: at(5), text }]
  }).some(gap => gap.includes("real entry point"));
  assert.equal(assess("Choose a provider with verified end-to-end zero retention."), false);
  assert.equal(assess("Verified end-to-end encryption terms. End-to-end tests passed."), true);
  assert.equal(assess("I verified the application end to end."), true);
});
