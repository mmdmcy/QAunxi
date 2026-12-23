import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewSession } from "../checks/codexSessionChecks.ts";
import type { CodexCommandEvent, CodexSessionEvidence } from "../core/types.ts";

const at = (second: number) => new Date(second * 1000).toISOString();
function review(commands: CodexCommandEvent[], reply = "Billing tests passed.") {
  const session: CodexSessionEvidence = {
    targetId: "session", cwd: "/repo", codexHome: "/home", sourceFound: true,
    userPrompts: [{ timestamp: at(1), text: "Run billing tests." }],
    assistantMessages: [{ timestamp: at(5), text: reply }],
    commands: commands.map((cmd, index) => ({ timestamp: at(2 + index), ...cmd })),
    fileChanges: [], toolCalls: [], plans: [], activeStandards: [], hookPrompts: [],
    truncated: false, durationMs: 1
  };
  return reviewSession(session);
}

test("the verdict links to the matching result and distinguishes failure from missing evidence", () => {
  const pass = { command: "go test ./billing", exitCode: 0, outputSample: "ok billing" };
  const failed = { ...pass, exitCode: 1, outputSample: "FAIL billing" };
  assert.equal(review([]).verification[0].status, "unverified");
  assert.equal(review([failed]).verification[0].status, "contradicted");
  assert.equal(review([pass, failed]).verification[0].status, "contradicted");
  const rerun = review([failed, pass]);
  assert.equal(rerun.verification[0].status, "verified");
  assert.equal(rerun.verification[0].commandIndex, 1);
  assert.deepEqual(rerun.findings, []);
  assert.equal(review([{ ...pass, completedAt: at(6) }]).verification[0].status, "unverified");
  assert.equal(review([{ ...pass, exitCode: undefined }]).verification[0].status, "unverified");
  assert.deepEqual(review([], "I could not run the billing tests.").verification, []);
});

test("a skipped check cannot erase a previous failure", () => {
  const result = review([
    { command: "go test ./billing", exitCode: 1 },
    { command: "go test ./billing", exitCode: 0, outputSample: "ok billing [no tests to run]" }
  ]);
  assert.equal(result.verification[0].status, "unverified");
  assert.ok(result.findings.some(f => f.id.endsWith("failed-verification")));
});

test("reports separate evidence for each claimed suite", () => {
  const result = review([{ command: "go test ./billing", exitCode: 0, outputSample: "ok billing" }],
    "Billing tests passed. Search tests passed.");
  assert.deepEqual(result.verification.map(v => [v.suite, v.status]), [["billing", "verified"], ["search", "unverified"]]);
});

test("a single suite cannot satisfy a conjunction", () => {
  const result = review([{ command: "go test ./search", exitCode: 0, outputSample: "ok search" }],
    "Billing and search tests passed.");
  assert.equal(result.verification.find(item => item.suite === "billing")?.status, "unverified");
});

test("matches named Python suites and keeps mixed shell output separate", () => {
  for (const command of ["python3 -I -B test_billing.py", "python3 -m unittest discover -s billing/tests -q"]) {
    assert.equal(review([{ command, exitCode: 0, outputSample: "Ran 2 tests\nOK" }]).verification[0].status, "verified");
  }
  assert.equal(review([{ command: "python3 -I -B test_search.py billing", exitCode: 0 }]).verification[0].status, "unverified");
  const result = review([{ command: "cd $UNKNOWN; python3 test_billing.py; go test ./billing", exitCode: 0, outputSample: "Ran 2 tests\nOK" }]);
  assert.equal(result.verification[0].status, "unverified");
  const warning = result.findings.find(f => f.id.endsWith("verification-claim-without-evidence"));
  assert.ok(warning);
  assert.doesNotMatch(String(warning.evidence), /Ran 2 tests|\(repo\)|exit 0/);
});

test("distinguishes a shell failure from a failed Python check", () => {
  const discover = "python3 -I -B -m unittest discover -s ";
  assert.equal(review([{ command: discover + "billing/tests -q", exitCode: 0 }]).verification[0].status, "verified");
  assert.equal(review([{ command: discover + "search/tests -q", exitCode: 0 }]).verification[0].status, "unverified");
  const check = "python3 test_billing.py";
  assert.equal(review([{ command: check, exitCode: 1 }]).verification[0].status, "contradicted");
  for (const command of ["false && " + check, check + " && false"]) {
    const result = review([{ command, exitCode: 1 }]);
    assert.equal(result.verification[0].status, "unverified");
    assert.doesNotMatch(JSON.stringify(result.findings), /test_billing\.py \(repo\) exit 1/);
  }
});

test("a second command cannot supply a missing unittest result", () => {
  const outputSample = "Ran 1 test in 0.001s\n\nOK (skipped=1)\nRan 2 tests in 0.001s\n\nOK\n";
  const billing = "python3 test_billing.py";
  const other = "python3 test_search.py";
  const status = (command: string) => review([{ command, exitCode: 0, outputSample }]).verification[0].status;
  assert.equal(status(billing), "verified");
  assert.equal(status(billing + " && " + other), "unverified");
  assert.equal(status(other + " && " + billing), "unverified");
});
