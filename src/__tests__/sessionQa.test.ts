import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { runCodexSessionQa } from "../codex/sessionQa.ts";
import { defaultRunOutputDir } from "../paths.ts";

describe("runCodexSessionQa", () => {
  it("stores default hook reports under the QAunxi state directory", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-session-"));
    // A state folder of its own: the stop hook's real runs write into the
    // package's, and a test sharing it fails under load.
    const stateDir = path.join(workspace, "state");
    const previous = process.env.QAUNXI_STATE_DIR;
    process.env.QAUNXI_STATE_DIR = stateDir;

    try {
      const repoPath = path.join(workspace, "repo");
      await fs.mkdir(repoPath, { recursive: true });
      await fs.writeFile(path.join(repoPath, "package.json"), JSON.stringify({ name: "sample" }), "utf8");

      const report = await runCodexSessionQa({
        cwd: repoPath,
        codexHome: path.join(workspace, "codex-home"),
        learning: false,
        report: true
      });

      expect(defaultRunOutputDir()).toBe(path.join(stateDir, "runs"));
      expect(report.reportPath?.startsWith(`${defaultRunOutputDir()}${path.sep}`)).toBe(true);
      await expect(fs.stat(path.join(repoPath, ".qaunxi"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.QAUNXI_STATE_DIR;
      else process.env.QAUNXI_STATE_DIR = previous;
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
