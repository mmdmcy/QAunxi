// Run only the synthetic fixtures. A test worker compares the two engines
// before its fixture directory is removed. No transcript is saved.
import { registerHooks } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { QAUNXI_PARITY_DIR: dir } = process.env;
if (!dir) {
  const temp = mkdtempSync(join(tmpdir(), "qaunxi-parity-"));
  try {
    const build = spawnSync("go", ["build", "-o", join(temp, "parity"), "./internal/parity"], { stdio: "inherit" });
    if (build.status !== 0) throw new Error("Cannot build Go comparison tool");
    const fixtures = ["acceptanceChecks", "codexSessionEvidence", "claudeSessionEvidence", "followThroughChecks",
      "publicSurfaceReview", "verificationCoverage", "verificationDecision", "verificationReplay", "repoChecks"];
    const result = spawnSync(process.execPath, ["--import", fileURLToPath(import.meta.url), "--test", "--test-concurrency=2",
      ...fixtures.map(name => "src/__tests__/" + name + ".test.ts")], {
      encoding: "utf8", env: { ...process.env, QAUNXI_PARITY_DIR: temp, QAUNXI_STATE_DIR: join(temp, "state"),
        HOME: temp, CODEX_HOME: join(temp, "codex"), CLAUDE_CONFIG_DIR: join(temp, "claude") }
    });
    if (result.status !== 0) throw new Error(result.stderr + result.stdout.slice(-3000));
    const checks = readFileSync(join(temp, "results"), "utf8").trim().split("\n");
    const gaps = checks.filter(c => !c.startsWith("ok "));
    for (const gap of gaps) console.log(gap);
    console.log("Compared", checks.length, "cases,", gaps.length, "differences");
    if (gaps.length || checks.length < 100) process.exitCode = 1;
  } finally { rmSync(temp, { recursive: true, force: true }); }
} else {
  globalThis.compareNative = (kind, session, repo, findings, decisions) => {
    const run = spawnSync(join(dir, "parity"), [], { input: JSON.stringify({kind, session, repo}), encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stderr);
    const actual = JSON.parse(run.stdout);
    const summary = (fs, ds) => JSON.stringify([
      (fs ?? []).map(f => f.id + "/" + f.severity).sort(),
      (ds ?? []).map(d => [d.kind, d.suite, d.status])
    ]);
    const want = summary(findings, decisions);
    const got = summary(actual.findings, actual.decisions);
    const location = new Error().stack.split("\n").filter(l => l.includes(".test.ts:")).slice(-1)[0]?.split("/").at(-1);
    const diff = kind + " " + location + " expected " + want + " got " + got;
    appendFileSync(join(dir, "results"), (want === got ? "ok " + kind : diff) + "\n");
  };
  registerHooks({load(url, context, next) {
    const result = next(url, context);
    if (!/\/(codexSessionChecks|followThroughChecks|repoChecks)\.ts$/.test(url)) return result;
    let code = result.source.toString();
    if (url.endsWith("/codexSessionChecks.ts")) {
      code = code.replace("return { findings, verification: review.decisions };",
        'globalThis.compareNative("session", evidence, repoEvidence, findings, review.decisions); return {findings, verification: review.decisions};');
    } else {
      const repo = url.endsWith("/repoChecks.ts");
      const fn = repo ? "evaluateRepoEvidence" : "evaluateFollowThroughEvidence";
      code = code.replace("export function " + fn + "(", "function reference(");
      code += "\nexport function " + fn + "(s,r){const fs=reference(s,r);globalThis.compareNative(" +
        (repo ? '"repo",undefined,s' : '"follow",s,r') + ",fs); return fs;}\n";
    }
    return { ...result, source: code };
  }});
}
