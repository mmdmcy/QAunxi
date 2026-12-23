import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { browserAdvice } from "../utils/browserAdvice.ts";

describe("browserAdvice", () => {
  it("asks for the system libraries when a downloaded browser cannot start on Linux", () => {
    const message = "browserType.launch: Target page, context or browser has been closed\n  - [pid=3446] <process did exit: exitCode=127, signal=null>";
    expect(browserAdvice(message, "linux")).toContain("sudo npx playwright install-deps chromium");
    expect(browserAdvice("chrome: error while loading shared libraries: libnss3.so", "linux")).toContain("install-deps");
  });

  it("asks for the download when the browser is not there", () => {
    const message = "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1/chrome";
    expect(browserAdvice(message, "linux")).toContain("browsers:install");
    expect(browserAdvice("something else", "darwin")).toContain("browsers:install");
  });

  it("explains a sandbox that cannot start instead of asking for a download", () => {
    const message = "[FATAL:zygote_host_impl_linux.cc(132)] No usable sandbox! If you are running on Ubuntu 23.10+ ...";
    expect(browserAdvice(message, "linux")).toContain("normal user");
    expect(browserAdvice("Running as root without --no-sandbox is not supported.", "linux")).toContain("not root");
  });
});
