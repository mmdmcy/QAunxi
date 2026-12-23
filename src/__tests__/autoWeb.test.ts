import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { detectAutoWebTarget } from "../codex/autoWeb.ts";

describe("detectAutoWebTarget", () => {
  it("detects a running Vite dev server from package metadata", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-auto-web-"));

    try {
      await fs.writeFile(
        path.join(workspace, "package.json"),
        JSON.stringify({
          scripts: {
            dev: "vite --port 6123"
          },
          devDependencies: {
            vite: "^7.0.0"
          }
        }),
        "utf8"
      );

      const result = await detectAutoWebTarget({
        cwd: workspace,
        fetchImpl: async (url: string) => ({
          status: url === "http://localhost:6123" ? 200 : 404,
          headers: {
            get: (name: string) => name.toLowerCase() === "content-type" ? "text/html" : null
          },
          text: async () => "<!doctype html><div id=\"root\"></div>"
        })
      });

      expect(result.url).toBe("http://localhost:6123");
      expect(result.framework).toBe("Vite");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("does not probe arbitrary backend packages", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-auto-web-"));

    try {
      await fs.writeFile(
        path.join(workspace, "package.json"),
        JSON.stringify({
          scripts: {
            dev: "node server.js"
          },
          dependencies: {
            express: "^5.0.0"
          }
        }),
        "utf8"
      );

      const result = await detectAutoWebTarget({
        cwd: workspace,
        fetchImpl: async () => {
          throw new Error("should not probe without frontend signals");
        }
      });

      expect(result.url).toBeUndefined();
      expect(result.reason).toContain("no recognized frontend package");
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
