import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import {
  addMemoryEntry,
  cleanInjectedMemoryEntries,
  cleanMemoryEntries,
  distillUserStandards,
  extractUserStandard,
  formatMemoryForPrompt,
  learnFromCodexSession,
  loadMemoryContext,
  unusableMemoryEntries,
  type MemoryEntry
} from "../learning/memory.ts";
import { standardProblem } from "../learning/standards.ts";
import type { CodexSessionEvidence } from "../core/types.ts";
import { packageRootPath, defaultRepoMemoryPath } from "../paths.ts";

describe("QAunxi memory paths", () => {
  it("stores repo-scoped memory centrally instead of inside the reviewed repo", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-memory-"));
    // A state folder of its own, never the package's real one.
    const stateDir = path.join(workspace, "state");
    const previous = process.env.QAUNXI_STATE_DIR;
    process.env.QAUNXI_STATE_DIR = stateDir;

    try {
      const repoPath = path.join(workspace, "repo");
      await fs.mkdir(repoPath, { recursive: true });

      const result = await addMemoryEntry("Never write QAunxi state into target repositories.", {
        scope: "repo",
        cwd: repoPath
      });

      expect(result.path).toBe(defaultRepoMemoryPath(repoPath));
      expect(result.path.startsWith(`${stateDir}${path.sep}`)).toBe(true);
      await expect(fs.stat(path.join(repoPath, ".qaunxi"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.QAUNXI_STATE_DIR;
      else process.env.QAUNXI_STATE_DIR = previous;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("resolves configured relative repo memory paths under the QAunxi package root", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-memory-"));
    // Relative to the package root, yet in the test's own folder.
    const configuredPath = path.relative(packageRootPath(), path.join(workspace, "memory", "repo.json"));

    try {
      const repoPath = path.join(workspace, "repo");
      await fs.mkdir(repoPath, { recursive: true });

      const result = await addMemoryEntry("Keep configured relative memory paths package-local.", {
        scope: "repo",
        cwd: repoPath,
        config: {
          repoPath: configuredPath
        }
      });

      expect(result.path).toBe(path.join(packageRootPath(), configuredPath));
      expect(result.path).toBe(path.join(workspace, "memory", "repo.json"));
      await expect(fs.stat(path.join(repoPath, ".qaunxi"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("QAunxi memory extraction", () => {
  it("does not learn AGENTS or environment context as user standards", () => {
    const standard = extractUserStandard(`# AGENTS.md instructions for /workspace/app

<INSTRUCTIONS>
Private operational details live here.
</INSTRUCTIONS>
<environment_context>
  <cwd>/workspace/app</cwd>
</environment_context>`);

    expect(standard).toBeUndefined();
  });

  it("does not learn injected skill or Codex base instructions as user standards", () => {
    expect(extractUserStandard(`<skill>
<name>safe-yeet</name>
Never publish private data and always run tests.
</skill>`)).toBeUndefined();
    expect(extractUserStandard(
      "You are Codex, an agent based on GPT-5. Always run relevant verification and never expose private data."
    )).toBeUndefined();
  });

  it("learns the actual user request from wrapped runner prompts", () => {
    const standard = extractUserStandard(
      "You are running from a task runner slot. Current working folder: /tmp/repo " +
        "Keep the final reply concise and include what changed plus any verification run. " +
        "User request: make sure this stays private and do not commit raw transcript data."
    );

    expect(standard).toBe("Make sure this stays private and do not commit raw transcript data.");
  });

  it("learns standing verification rules but not requests for the task at hand", () => {
    expect(extractUserStandard("Please test it and make sure it works as it should.")).toBeUndefined();
    expect(extractUserStandard("ok and always run the tests after the last edit. it saves time")).toBe(
      "Always run the tests after the last edit."
    );
    expect(extractUserStandard("you should never push without a passing build")).toBe(
      "Never push without a passing build."
    );
    expect(extractUserStandard("no CI unless asked")).toBe("No CI unless asked.");
  });

  it("does not learn vague discussion just because it mentions private analysis", () => {
    expect(
      extractUserStandard(
        "hmm ok nice but is there any changes you think we should make based off of these results? private analysis is cool and all but kinda useless if it doesnt result in any changes."
      )
    ).toBeUndefined();
  });

  it("injects only prompt-relevant memory entries", () => {
    const context = formatMemoryForPrompt([
      memoryEntry("privacy", "Keep transcript data private and do not leak secrets.", ["privacy"], 4),
      memoryEntry("frontend", "Check mobile buttons, menus, and scroll behavior.", ["frontend", "mobile"], 10),
      memoryEntry("verify", "Run verification after edits.", ["verification"], 20)
    ], {
      prompt: "Please review the mobile menu and button layout.",
      maxEntries: 2
    });

    expect(context).toContain("Check mobile buttons");
    expect(context).not.toContain("transcript data private");
    expect(context).not.toContain("Run verification");
  });

  it("rejects previously learned injected context while preserving real standards", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-memory-clean-"));
    const globalPath = path.join(workspace, "global.json");
    const repoPath = path.join(workspace, "repo.json");
    const injected = memoryEntry("injected", "Always run tests.", ["verification"], 2);
    injected.evidence = ["<skill>Always run tests and never publish private data.</skill>"];
    const genuine = memoryEntry("genuine", "Do not add CI unless explicitly requested.", ["ci"], 2);
    await fs.writeFile(globalPath, JSON.stringify({ version: 1, entries: [injected, genuine] }), "utf8");
    await fs.writeFile(repoPath, JSON.stringify({ version: 1, entries: [] }), "utf8");

    const result = await cleanInjectedMemoryEntries({ globalPath, repoPath }, workspace);
    expect(result).toMatchObject({ checked: 2, rejected: 1 });
    const cleaned = JSON.parse(await fs.readFile(globalPath, "utf8")) as { entries: MemoryEntry[] };
    expect(cleaned.entries.find((entry) => entry.id === "injected")?.status).toBe("rejected");
    expect(cleaned.entries.find((entry) => entry.id === "genuine")?.status).toBe("active");
    await fs.rm(workspace, { recursive: true, force: true });
  });
});

describe("QAunxi memory hygiene", () => {
  // Synthetic messages in the shape of real chat: casual, mixed topics, private life next to work.
  const personalMessage =
    "my rent went up again and my brother keeps telling me to move out of the city, it is stressing me out. " +
    "maybe add a section for that";
  const healthMessage = "i want to log every workout and how many calories i eat so i can show my doctor next month";
  const mixedMessage =
    "alright looks good. never commit .env files and always run the tests after the last edit. also my sister is visiting this weekend lol";

  it("stores nothing from messages about private life", () => {
    expect(distillUserStandards(personalMessage)).toEqual([]);
    expect(distillUserStandards(healthMessage)).toEqual([]);
  });

  it("distils short imperative rules out of a mixed message and drops the rest", () => {
    expect(distillUserStandards(mixedMessage)).toEqual([
      "Never commit .env files and always run the tests after the last edit."
    ]);
  });

  it("does not learn one-off commands, questions, hedges or conversation", () => {
    for (const message of [
      "yeah you can commit it but dont push it yet",
      "go commit and push everything",
      "can you check the menu on mobile?",
      "maybe we should test the login flow or something",
      "wow that was a long fix, i'm surprised you did not catch it",
      "dont do anything yet just analyze",
      "push and commit everything",
      "make the sample-tool and demo-relay repositories open source",
      "it should just default to the rest in that folder",
      "do not make it such a long list you know",
      "make sure it still works for others",
      "no the other window",
      "no new key is needed",
      "do not change anything",
      "do not worry about the details just do what you gotta do"
    ]) {
      expect(distillUserStandards(message), message).toEqual([]);
    }
  });

  it("explains why a text is not a storable standard", () => {
    expect(standardProblem("...and then the build broke so i gave up")).toMatch(/fragment/);
    expect(standardProblem("Never commit, says the person who reads the bible every morning.")).toMatch(/private life/);
    expect(standardProblem("Keep backups in /home/someone/backups before deploys.")).toMatch(/home path/);
    expect(standardProblem("Always check my dashboard after deploys.")).toMatch(/first person/);
    expect(standardProblem("Does the build pass on mobile?")).toMatch(/question/);
    expect(standardProblem("The weather was nice when the release went out.")).toMatch(/not written as a rule/);
    expect(standardProblem(`Always ${"verify the build and ".repeat(20)}ship.`)).toMatch(/longer than/);
    expect(standardProblem("Always water the plants.")).toMatch(/not about QA/);
    expect(standardProblem("whoa dont commit that config, it should stay private")).toMatch(/chat/);
    expect(standardProblem("never ship without a smoke test")).toMatch(/capital letter/);
  });

  it("accepts short generic QA and engineering rules", () => {
    for (const rule of [
      "Run the tests after the last edit and report the result.",
      "AGENTS.md and private folders are never committed to a public repository.",
      "External PDFs: render every page and check whitespace before delivery.",
      "Do not rely on colour alone to tell UI states apart.",
      "Bind admin services to 127.0.0.1 unless a reviewed proxy is in front.",
      "Avoid god objects in new modules.",
      "Fix the whole class: every similar page and part of the request, then report.",
      "Distinguish measured facts from assumptions and label each."
    ]) {
      expect(standardProblem(rule), rule).toBeUndefined();
    }
  });

  it("learns from a session without storing any prompt text", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-memory-learn-"));
    try {
      const globalPath = path.join(workspace, "global.json");
      const repoPath = path.join(workspace, "repo.json");
      const prompts = [personalMessage, healthMessage, mixedMessage];
      const evidence = sessionEvidence(workspace, prompts);

      await learnFromCodexSession(evidence, [], { enabled: true, autoPromoteExplicit: true, globalPath, repoPath });

      const raw = await fs.readFile(globalPath, "utf8");
      const stored = JSON.parse(raw) as { entries: MemoryEntry[] };
      expect(stored.entries.map((entry) => entry.text)).toEqual([
        "Never commit .env files and always run the tests after the last edit."
      ]);
      expect(stored.entries[0]?.source).toBe("claude-user-prompt");
      expect(stored.entries[0]?.evidence).toEqual([
        "learned from a claude user prompt (session synthetic-session at 2026-01-01T00:00:02.000Z); prompt text not kept"
      ]);
      for (const prompt of prompts) expect(raw).not.toContain(prompt.slice(0, 40));
      expect(raw).not.toMatch(/partner|sister|sleep|train/);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("refuses to remember personal or verbatim text by hand", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-memory-add-"));
    try {
      const config = { globalPath: path.join(workspace, "global.json") };
      await expect(addMemoryEntry(healthMessage, { scope: "global", config })).rejects.toThrow(/Not remembered/);
      await expect(addMemoryEntry(`...${mixedMessage}`, { scope: "global", config })).rejects.toThrow(/Not remembered/);
      const added = await addMemoryEntry("Check every page of a PDF before calling it ready.", { scope: "global", config });
      expect(added.entry.evidence).toEqual(["added by hand"]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("does not use polluted entries, and clean --prune removes them after a backup", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-memory-prune-"));
    try {
      const globalPath = path.join(workspace, "global.json");
      const repoPath = path.join(workspace, "repo.json");
      const config = { enabled: true, autoPromoteExplicit: true, globalPath, repoPath };
      const fragment = memoryEntry("fragment", `...${personalMessage.slice(20, 200)}`, [], 3);
      fragment.source = "codex-user-prompt";
      fragment.evidence = [personalMessage];
      const legacyGood = memoryEntry("good", "Never commit .env files.", ["privacy"], 2);
      legacyGood.source = "codex-user-prompt";
      legacyGood.evidence = [mixedMessage];
      await fs.writeFile(globalPath, JSON.stringify({ version: 1, entries: [fragment, legacyGood] }), "utf8");

      expect((await loadMemoryContext(config, workspace)).entries.map((entry) => entry.id)).toEqual(["good"]);
      expect((await unusableMemoryEntries(config, workspace)).map((entry) => entry.id)).toEqual(["fragment"]);

      const now = new Date("2026-02-03T04:05:06Z");
      const result = await cleanMemoryEntries(config, workspace, { prune: true, now });
      expect(result).toMatchObject({ checked: 2, rejected: 1, scrubbed: 2, pruned: 1 });
      expect(result.backups).toEqual([`${globalPath}.bak-2026-02-03`]);

      const backup = await fs.readFile(`${globalPath}.bak-2026-02-03`, "utf8");
      expect(backup).toContain("fragment");
      const cleaned = JSON.parse(await fs.readFile(globalPath, "utf8")) as { entries: MemoryEntry[] };
      expect(cleaned.entries).toHaveLength(1);
      expect(cleaned.entries[0]).toMatchObject({ id: "good", status: "active" });
      expect(cleaned.entries[0]?.evidence).toEqual(["learned from a codex user prompt; prompt text not kept"]);

      const second = await cleanMemoryEntries(config, workspace, { prune: true, now });
      expect(second).toMatchObject({ rejected: 0, scrubbed: 0, pruned: 0, backups: [] });
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});

function sessionEvidence(cwd: string, prompts: string[]): CodexSessionEvidence {
  return {
    targetId: "session",
    agent: "claude",
    codexHome: cwd,
    cwd,
    sessionId: "synthetic-session",
    sourceFound: true,
    userPrompts: prompts.map((text, index) => ({ text, timestamp: `2026-01-01T00:00:0${index}.000Z` })),
    assistantMessages: [],
    plans: [],
    commands: [],
    toolCalls: [],
    fileChanges: [],
    hookPrompts: [],
    activeStandards: [],
    truncated: false,
    durationMs: 0
  };
}

function memoryEntry(id: string, text: string, tags: string[], hits: number): MemoryEntry {
  return {
    id,
    kind: "user-standard",
    scope: "global",
    status: "active",
    confidence: 1,
    text,
    tags,
    source: "test",
    evidence: [text],
    hits,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}
