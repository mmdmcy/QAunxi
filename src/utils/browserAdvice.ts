// What to run when the headless browser cannot start, from Playwright's error.
// Three causes need three different fixes: the sandbox cannot start, the
// browser was never downloaded, or (on a fresh Linux) it was downloaded but the
// system libraries it needs are missing, which downloading it again does not fix.
export function browserAdvice(message: string, platform: NodeJS.Platform = process.platform): string {
  const missingBrowser = /Executable doesn't exist|browserType\.launch: .*not found|please run.*playwright install/i.test(message);
  const missingLibraries =
    /error while loading shared libraries|missing dependencies|install-deps|exitCode=127/i.test(message);
  // QAunxi keeps Chromium's sandbox on (utils/chromium.ts); it cannot start
  // as root, or where AppArmor blocks user namespaces (Ubuntu 23.10 and later).
  if (/No usable sandbox|Running as root without --no-sandbox/i.test(message)) {
    return "Chromium's sandbox cannot start here. Run QAunxi as a normal user, not root; on Ubuntu 23.10 or later allow user namespaces for this browser: https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md";
  }
  if (missingLibraries && platform === "linux") {
    return "The browser is there but this system lacks the libraries it needs. Run once: sudo npx playwright install-deps chromium";
  }
  if (missingBrowser || !missingLibraries) {
    return "Run: npm run browsers:install (in the QAunxi checkout), or npx playwright install chromium";
  }
  return "Run: npx playwright install --with-deps chromium";
}
