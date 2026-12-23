import { it } from "node:test";
import { expect } from "./expect.ts";
import { evaluateCodexSessionEvidence } from "../checks/codexSessionChecks.ts";

function flags(text: string, command?: string): boolean {
  return evaluateCodexSessionEvidence({
    targetId: "session", codexHome: "/tmp/codex", cwd: "/tmp/repo", sourceFound: true,
    userPrompts: [{ timestamp: "2026-06-07T20:47:00.000Z", text: "Keep this configuration private and local." }],
    assistantMessages: [{ timestamp: "2026-06-07T20:58:00.000Z", text }],
    plans: [], commands: command ? [{ command, timestamp: "2026-06-07T20:55:00.000Z" }] : [], toolCalls: [], fileChanges: [], hookPrompts: [], activeStandards: [], truncated: false, durationMs: 1
  }, undefined).some((item) => item.id.endsWith("local-context-public-surface"));
}

it("does not treat a review finding as a public edit", () => {
  expect(flags("The independent review found a gap in the README. I updated a local test.")).toBe(false);
});

it("flags a claimed public edit", () => {
  expect(flags("I documented the local settings in README.md.")).toBe(true);
  expect(flags("I added local configuration to README.md.")).toBe(true);
});

it("checks actual write targets independently of read-only prose and examples", () => {
  const review = "I inspected the README without modifying it.";
  expect(flags(review)).toBe(false);
  expect(flags(review, "printf note >> ~/.config/sample/docs/log.md")).toBe(false);
  expect(flags(review, "cat README.md && git add src/check.ts")).toBe(false);
  expect(flags(review, "python3 - <<'PY'\nprint('README.md')\nPY\ngit add src/check.ts")).toBe(false);
  expect(flags(review, "cat src/check.ts && git add README.md")).toBe(true);
  expect(flags(review, "cat > README.md <<'END'\nexample\nEND")).toBe(true);
});

it("keeps local privacy checks without attaching an earlier task to another checkout", () => {
  const at = (second: number) => new Date(second * 1000).toISOString();
  function flagged(command: string, followup = true) {
    return evaluateCodexSessionEvidence({
      targetId: "s", cwd: "/repo", codexHome: ".", sourceFound: true,
      userPrompts: [{ timestamp: at(1), text: "Keep this configuration private and local." },
        ...(followup ? [{ timestamp: at(3), text: "Update the parser in the other repository." }] : [])],
      assistantMessages: [{ timestamp: at(2), text: "The settings are stored locally." }],
      commands: [{ timestamp: at(4), command, exitCode: 0 }],
      toolCalls: [], hookPrompts: [], plans: [], activeStandards: [], fileChanges: [], truncated: false, durationMs: 1
    }, undefined).some(f => f.id.endsWith("local-context-public-surface"));
  }
  expect(flagged("cd ../parser && git add README.md")).toBe(false);
  expect(flagged("cd ../parser && git add README.md", false)).toBe(true);
  expect(flagged("cd ../parser && git add docs/private.md")).toBe(true);
  expect(flagged("git add README.md")).toBe(true);
});
