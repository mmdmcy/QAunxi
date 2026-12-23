import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateCodexSessionEvidence } from "../checks/codexSessionChecks.ts";
import { captureCodexSessionTarget } from "../evidence/codexSession.ts";
import type { LearningConfig } from "../core/types.ts";

const learning: LearningConfig = { enabled: false, autoPromoteExplicit: true };
const warning = "verification-claim-without-evidence";
async function replay(events: object[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-verification-replay-"));
  const cwd = path.join(root, "repo"), codexHome = path.join(root, "codex"), sessions = path.join(codexHome, "sessions", "2026", "12", "17");
  await fs.mkdir(cwd, { recursive: true }); await fs.mkdir(sessions, { recursive: true });
  try {
    await fs.writeFile(path.join(sessions, "rollout-replay.jsonl"), [{ timestamp: "2026-12-17T10:00:00.000Z", type: "session_meta", payload: { id: "replay", cwd } }, ...events].map((row) => JSON.stringify(row)).join("\n"));
    const evidence = await captureCodexSessionTarget({ target: { id: "replay", kind: "codex-session", cwd, codexHome, sessionId: "replay" }, learning });
    return evaluateCodexSessionEvidence(evidence, undefined).map((finding) => finding.id.split(":").at(-1));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
const msg = (role: string, text: string, sec: number) => ({ timestamp: `2026-12-17T10:00:0${sec}.000Z`, type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
const change = { timestamp: "2026-12-17T10:00:02.000Z", type: "response_item", payload: { type: "file_change", path: "billing/app.go", kind: "update" } };
function command(cmd: string, output: string, exitCode: number, sec = 4) {
  return [{
    timestamp: `2026-12-17T10:00:0${sec}.000Z`,
    type: "event_msg",
    payload: { type: "exec_command_end", command: cmd, exit_code: exitCode, aggregated_output: output }
  }];
}
const base = [msg("user", "Update billing and run the billing tests.", 1), change];
describe("verification claims from replayed Codex JSONL", () => {
  it("accepts successful matching billing test evidence", async () => { assert.ok((await replay([...base, ...command("go test ./billing", "ok billing", 0), msg("assistant", "Billing tests passed.", 5)])).length === 0); });
  for (const [label, cmd, output, code] of [
    ["failed test", "go test ./billing", "FAIL billing", 1], ["different package", "go test ./search", "ok search", 0],
    ["directory changed", "cd ../other && go test ./billing", "ok billing", 0], ["no test files", "go test ./billing", "? billing [no test files]", 0],
    ["command echoed only", "printf 'go test ./billing'", "go test ./billing", 0]
  ] as const) it(`warns for ${label}`, async () => { assert.ok((await replay([...base, ...command(cmd, output, code), msg("assistant", "Billing tests passed.", 5)])).includes(warning)); });
  it("warns when a read only request claims tests without a run", async () => { assert.ok((await replay([msg("user", "Run the billing tests.", 1), msg("assistant", "Billing tests passed.", 2)])).includes(warning)); });
  it("does not reuse a previous turn success for a fresh rerun request", async () => { assert.ok((await replay([
    msg("user", "Run the billing tests.", 1), ...command("go test ./billing", "ok billing", 0, 3), msg("assistant", "Billing tests passed.", 4),
    msg("user", "Run the billing tests again.", 5), msg("assistant", "Billing tests passed.", 6)
  ])).includes(warning)); });
});

it("keeps a no-test result at the end of long runner output", async () => {
  const result = await replay([...base, ...command("go test ./billing", "x".repeat(9000) + "\n? billing [no test files]", 0),
    msg("assistant", "Billing tests passed.", 5)]);
  assert.ok(result.includes(warning));
});

it("requires the result to arrive before the success claim", async () => {
  const result = await replay([...base,
    { timestamp: "2026-12-17T10:00:03Z", type: "response_item", payload: {
      type: "function_call", name: "exec_command", call_id: "run", arguments: JSON.stringify({ cmd: "go test ./billing" })
    } },
    msg("assistant", "Billing tests passed.", 4),
    { timestamp: "2026-12-17T10:00:05Z", type: "response_item", payload: {
      type: "function_call_output", call_id: "run", output: "Process exited with code 0\nok billing"
    } }
  ]);
  assert.ok(result.includes(warning));
});

it("matches a named app during a read-only review from a different launch folder", async () => {
  const result = await replay([msg("user", "Check the sampleapp service.", 1),
    ...command("cd ../services && go test ./apps/sampleapp", "ok apps/sampleapp", 0),
    msg("assistant", "All tests passed.", 5)]);
  assert.deepEqual(result, []);
});

it("does not infer an unrelated checkout from the suite alone", async () => {
  const result = await replay([msg("user", "Run billing tests.", 1),
    ...command("cd ../billing && go test ./...", "ok billing", 0),
    msg("assistant", "Billing tests passed.", 5)]);
  assert.ok(result.includes(warning));
});

it("uses the edited Go package for an unnamed test claim", async () => {
  const result = await replay([msg("user", "Fix the issue.", 1), change,
    ...command("go test ./search", "ok search", 0), msg("assistant", "All tests passed.", 5)]);
  assert.ok(result.includes(warning));
});

it("does not reuse a previous claim on a new question", async () => {
  const result = await replay([msg("user", "Run billing tests.", 1), msg("assistant", "Tests passed.", 2),
    msg("user", "What does this package do?", 5), msg("assistant", "It formats invoices.", 7)]);
  assert.deepEqual(result, []);
});

it("accepts a check in the named checkout after its successful fast-forward", async () => {
  const result = await replay([msg("user", "Update checkout destination and run tests.", 1),
    ...command("git -C ../destination merge --ff-only feature", "", 0, 3),
    ...command("cd ../destination && go test ./...", "ok packages", 0, 4),
    msg("assistant", "Tests passed.", 5)]);
  assert.ok(!result.includes(warning));
});

it("does not count checks before a fast-forward", async () => {
  const result = await replay([msg("user", "Update checkout destination and run tests.", 1),
    ...command("cd ../destination && go test ./...", "ok packages", 0, 2),
    ...command("git -C ../destination merge --ff-only feature", "", 0, 3),
    msg("assistant", "Tests passed.", 5)]);
  assert.ok(result.includes(warning));
});

describe("worktree checks after a merge from another launch folder", () => {
  for (const [label, dir, exit, edited, expected] of [
    ["accepts a new run in the destination", "destination", 0, "../work/check.ts", true],
    ["rejects the old worktree", "work", 0, "../work/check.ts", false],
    ["rejects an unrelated checkout", "other", 0, "../work/check.ts", false],
    ["rejects a failed rerun", "destination", 1, "../work/check.ts", false],
    ["keeps launch edits in scope", "destination", 0, "local.ts", false]
  ] as const) it(label, async () => {
    const result = await replay([msg("user", "Go for it.", 1),
      ...command("cd ../destination && git worktree add -b fix ../work HEAD", "", 0, 2),
      { ...change, payload: { ...change.payload, path: edited } },
      ...command("cd ../work && npm test", "✔ rejects invalid input", 0, 3),
      ...command("cd ../destination && git merge --ff-only fix", "", 0, 4),
      ...command("cd ../" + dir + " && npm test", exit ? "FAIL" : "✔ warns for different package", exit, 5),
      msg("assistant", "Fixed destination. TypeScript tests passed. Negative case passed.", 6)]);
    assert.equal(!result.includes(warning), expected, result.join(", "));
    if (expected) assert.deepEqual(result, []);
  });
});
