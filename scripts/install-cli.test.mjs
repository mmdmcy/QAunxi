import { describe, it } from "node:test";
import { expect } from "../src/__tests__/expect.ts";
import { binDir, launcher } from "./install-cli.mjs";

describe("install:cli", () => {
  it("writes a launcher that quotes both paths", () => {
    expect(launcher("/opt/node 22/bin/node", "/home/u/it's/src/cli.ts")).toBe(
      "#!/bin/sh\nexec '/opt/node 22/bin/node' '/home/u/it'\\''s/src/cli.ts' \"$@\"\n"
    );
  });

  it("puts it in ~/.local/bin unless told otherwise", () => {
    expect(binDir([], {}, "/home/u")).toBe("/home/u/.local/bin");
    expect(binDir([], { QAUNXI_BIN_DIR: "/opt/bin" }, "/home/u")).toBe("/opt/bin");
    expect(binDir(["--bin", "/tmp/b"], { QAUNXI_BIN_DIR: "/opt/bin" }, "/home/u")).toBe("/tmp/b");
    expect(() => binDir(["--bin"], {}, "/home/u")).toThrow();
  });
});
