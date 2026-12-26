import { it } from "node:test";
import { expect } from "./expect.ts";
import { evaluateCodexSessionEvidence } from "../checks/codexSessionChecks.ts";
import type { CodexSessionEvidence } from "../core/types.ts";

function failureRemains(failed: string, passed: string): boolean {
  const session: CodexSessionEvidence = {
    targetId: "s", agent: "codex", codexHome: "/tmp/none", cwd: "/tmp/repo", sourceFound: true,
    userPrompts: [], assistantMessages: [], plans: [], toolCalls: [], fileChanges: [], hookPrompts: [],
    activeStandards: [], truncated: false, durationMs: 0,
    commands: [{ command: failed, exitCode: 1 }, { command: passed, exitCode: 0 }]
  };
  return evaluateCodexSessionEvidence(session, undefined).some((finding) => finding.id === "s:failed-verification");
}

it("retains failures when an unrelated suite passes", () => {
  expect(failureRemains("npm test -- alpha", "npm test -- beta")).toBe(true);
  expect(failureRemains("go test ./alpha", "go test ./beta")).toBe(true);
});

it("accepts a rerun or a broader suite", () => {
  expect(failureRemains("npm test -- alpha", "npm test -- alpha")).toBe(false);
  expect(failureRemains("npm test -- alpha", "npm test")).toBe(false);
  expect(failureRemains("go test ./alpha", "go test ./...")).toBe(false);
});

it("requires every claimed check before the claim, even with a separate caveat", () => {
  const at = (n: number) => new Date(1000 * n).toISOString();
  const missing = (text: string, command: string, time = 2) => evaluateCodexSessionEvidence({
    targetId: "s", codexHome: ".", cwd: ".", sourceFound: true, plans: [], toolCalls: [],
    userPrompts: [], hookPrompts: [], activeStandards: [], truncated: false, durationMs: 0,
    fileChanges: [{ path: "source.ts", timestamp: at(1) }],
    assistantMessages: [{ text, timestamp: at(3) }],
    commands: [{ command, timestamp: at(time), exitCode: 0 }]
  }, undefined).some((item) => item.id.endsWith("verification-claim-without-evidence"));
  expect(missing("Tests and build passed.", "npm test")).toBe(true);
  expect(missing("Tests and build passed.", "npm test && npm run build")).toBe(false);
  expect(missing("Tests passed. Deployment unverified.", "npm run lint")).toBe(true);
  expect(missing("I’ll test a successful command.", "npm run lint")).toBe(false);
  for (const masked of [
    "npm test |& tail", "true # npm test", "true ||\n npm test", "true || # skip\n npm test",
    "true || \\\n npm test", "npm test&wait", "echo 'npm test'", "printf 'npm test'"
  ]) expect(missing("Tests passed.", masked)).toBe(true);
  for (const run of [
    "npm test &&\n npm run build", "npm test && # continue\n npm run build",
    "npm test && \\\n npm run build", "npm test # passed\n# final comment",
    "npm test -- '#sample' && npm run build"
  ]) expect(missing("Tests passed.", run)).toBe(false);
  expect(missing("Tests passed.", "npm test; true")).toBe(true);
  expect(missing("Tests passed.", "npm test || true")).toBe(true);
  expect(missing("Tests passed.", "npm test | tail")).toBe(true);
  expect(missing("Tests and build passed.", "cd sample; npm test && npm run build")).toBe(false);
  expect(missing("Tests passed.", "npm test", 4)).toBe(true);
  expect(missing("Tests did not pass.", "npm run lint")).toBe(false);
  expect(missing("Tests passed.", "python3 -I -B test_sample.py")).toBe(false);
});

it("credits a quoted Go runner in a checked pipeline only", () => {
  const check = 'cd sample && "$(go env GOROOT)/bin/go" test ./app | tail';
  const missing = (command: string) => evaluateCodexSessionEvidence({
    targetId: "s", codexHome: ".", cwd: ".", sourceFound: true, plans: [], toolCalls: [],
    userPrompts: [], hookPrompts: [], activeStandards: [], truncated: false, durationMs: 0,
    fileChanges: [{ path: "source.go", timestamp: "2026-01-01T00:00:01Z" }],
    assistantMessages: [{ text: "Tests passed.", timestamp: "2026-01-01T00:00:03Z" }],
    commands: [{ command, timestamp: "2026-01-01T00:00:02Z", exitCode: 0 }]
  }, undefined).some((item) => item.id.endsWith("verification-claim-without-evidence"));
  expect(missing("set -o pipefail; " + check)).toBe(false);
  expect(missing(check)).toBe(true);
  expect(missing("set -o pipefail; set +o pipefail; " + check)).toBe(true);
  expect(missing("set -o pipefail; " + check + " || true")).toBe(true);
  expect(missing("set -o pipefail; echo go test | tail")).toBe(true);
});

it("counts python validation check scripts as generic verification after doc edits", () => {
  const at = (n: number) => new Date(1000 * n).toISOString();
  const hasFinding = (filePath: string, command: string | undefined, suffix: string, text = "Updated and checked.", exitCode = 0) =>
    evaluateCodexSessionEvidence({
      targetId: "s", codexHome: ".", cwd: "/repo", sourceFound: true, plans: [], toolCalls: [],
      userPrompts: [{ text: "Update docs and validate.", timestamp: at(0) }],
      hookPrompts: [], activeStandards: [], truncated: false, durationMs: 0,
      fileChanges: [{ path: filePath, timestamp: at(1) }],
      commands: command ? [{ command, timestamp: at(2), exitCode, cwd: "/repo" }] : [],
      assistantMessages: [{ text, timestamp: at(3) }]
    }, undefined).some((item) => item.id.endsWith(suffix));

  for (const cmd of [
    "python3 scripts/open-check.py docs/OPEN.md",
    "python3 tools/doc_check.py",
    "python3 check.py docs/OPEN.md"
  ]) {
    expect(hasFinding("docs/OPEN.md", cmd, ":missing-verification")).toBe(false);
    expect(hasFinding("docs/OPEN.md", cmd, ":verification-claim-without-evidence", "Checks passed.")).toBe(false);
  }
  expect(hasFinding("docs/OPEN.md", undefined, ":missing-verification")).toBe(true);
  expect(hasFinding("src/app.ts", undefined, ":missing-verification")).toBe(true);
  expect(hasFinding("docs/OPEN.md", "python3 scripts/open-check.py --help", ":missing-verification")).toBe(true);
  expect(hasFinding("docs/OPEN.md", "python3 scripts/open-check.py docs/OPEN.md", ":failed-verification", "Done.", 1)).toBe(true);
  expect(hasFinding("src/app.ts", "python3 scripts/open-check.py docs/OPEN.md", ":verification-claim-without-evidence", "All tests passed.")).toBe(true);
});
