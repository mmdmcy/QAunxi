import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureCodexSessionTarget } from "../evidence/codexSession.ts";

it("never substitutes a same-folder session for a missing or partial id", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "explicit-session-"));
  try {
    await fs.mkdir(path.join(cwd, "sessions"));
    await fs.mkdir(path.join(cwd, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-")), { recursive: true });
    await fs.writeFile(path.join(cwd, "sessions", "rollout-sample-long.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "sample-long", cwd } }));
    await fs.writeFile(path.join(cwd, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "other.jsonl"),
      JSON.stringify({ type: "user", sessionId: "other", cwd, message: { role: "user", content: "Check." } }));
    for (const agent of ["codex", "claude", "auto"] as const) {
      const capture = (sessionId?: string) => captureCodexSessionTarget({
        target: { id: "s", kind: "codex-session", cwd, agent, sessionId, codexHome: cwd, claudeHome: cwd },
        learning: { enabled: false, autoPromoteExplicit: false }
      });
      assert.equal((await capture("sample")).sourceFound, false);
      assert.equal((await capture("missing")).sourceFound, false);
      assert.equal((await capture(agent === "claude" ? "other" : "sample-long")).sourceFound, true);
      assert.equal((await capture()).sourceFound, true);
    }
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
});
