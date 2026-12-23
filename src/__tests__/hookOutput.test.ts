import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, mock } from "node:test";
import { expect } from "./expect.ts";
import { handleCodexHook } from "../codex/hooks.ts";

describe("handleCodexHook output protocol", () => {
  it("does not write stdout for Stop hooks", async () => {
    // An empty folder and Codex home: no frontend to find and no session to read,
    // so the hook runs its real path without touching this machine's state.
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-hook-output-"));
    const stdout = mock.method(console, "log", () => undefined);
    const stderr = mock.method(console, "error", () => undefined);

    try {
      await handleCodexHook({
        event: "Stop",
        cwd: workspace,
        codexHome: path.join(workspace, "codex-home"),
        autoWeb: true,
        autoWebAi: true,
        learning: false
      });

      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalled();
    } finally {
      stdout.mock.restore();
      stderr.mock.restore();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
