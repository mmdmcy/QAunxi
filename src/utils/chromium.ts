import { chromium, type Browser } from "playwright";

// Every Chromium QAunxi starts runs inside Chromium's own sandbox. QAunxi opens
// pages it does not control (sites under test, public profiles, status pages),
// and Playwright switches the sandbox off unless asked (chromiumSandbox
// defaults to false), so one renderer bug would run as this user, with this
// user's files and keys. Start every browser here, never with chromium.launch.
export function launchChromium(options: { headless?: boolean } = {}): Promise<Browser> {
  return chromium.launch({ headless: options.headless ?? true, chromiumSandbox: true });
}
