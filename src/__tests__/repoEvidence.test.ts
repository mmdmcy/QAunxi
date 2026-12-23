import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { captureRepoTarget } from "../evidence/repo.ts";

describe("captureRepoTarget", () => {
  it("collects bounded source excerpts and ignores generated directories", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-repo-"));

    try {
      await fs.mkdir(path.join(rootPath, "src"), { recursive: true });
      await fs.mkdir(path.join(rootPath, "node_modules", "pkg"), { recursive: true });
      await fs.mkdir(path.join(rootPath, "dist"), { recursive: true });
      await fs.writeFile(path.join(rootPath, "package.json"), JSON.stringify({ name: "sample" }), "utf8");
      await fs.writeFile(path.join(rootPath, "src", "app.ts"), "export const value = 1;\n", "utf8");
      await fs.writeFile(path.join(rootPath, "src", "big.ts"), "x".repeat(10_000), "utf8");
      await fs.writeFile(path.join(rootPath, "node_modules", "pkg", "index.js"), "ignored", "utf8");
      await fs.writeFile(path.join(rootPath, "dist", "index.js"), "ignored", "utf8");

      const evidence = await captureRepoTarget({ id: "repo", kind: "repo", path: rootPath });
      const excerptPaths = evidence.excerpts.map((excerpt) => excerpt.path);

      expect(evidence.gitAvailable).toBe(false);
      expect(excerptPaths).toContain("package.json");
      expect(excerptPaths).toContain("src/app.ts");
      expect(excerptPaths).toContain("src/big.ts");
      expect(excerptPaths).not.toContain("node_modules/pkg/index.js");
      expect(excerptPaths).not.toContain("dist/index.js");
      expect(evidence.excerpts.find((excerpt) => excerpt.path === "src/big.ts")?.truncated).toBe(true);
    } finally {
      await fs.rm(rootPath, { recursive: true, force: true });
    }
  });
});
