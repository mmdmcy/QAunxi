import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { each, expect } from "./expect.ts";

const cliPath = fileURLToPath(new URL("../cli.ts", import.meta.url));

describe("document CLI option validation", () => {
  each(["review", "run"], "rejects --documents with --config in the %s command", (command) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-cli-options-"));
    try {
      const result = invokeCli(workspace, [
        command,
        "--documents",
        "./deliverable",
        "--config",
        "./qaunxi.config.json"
      ]);

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Choose either --documents");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("rejects the document profile in non-review commands", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qaunxi-cli-profile-"));
    try {
      const result = invokeCli(workspace, ["codex", "watch", "--once", "--profile", "document"]);

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Invalid review profile: document");
      expect(result.stderr).toContain("Expected quick, auto, deep, release, or web");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

function invokeCli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" }
  });
}
