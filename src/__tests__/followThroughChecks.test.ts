import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { evaluateCodexSessionEvidence } from "../checks/codexSessionChecks.ts";
import { evaluateFollowThroughEvidence } from "../checks/followThroughChecks.ts";
import type { CodexSessionEvidence, RepoEvidence } from "../core/types.ts";

function at(second: number): string {
  return new Date(Date.UTC(2026, 0, 1, 12, 0, second)).toISOString();
}

function session(overrides: Partial<CodexSessionEvidence> = {}): CodexSessionEvidence {
  return {
    targetId: "s",
    agent: "claude",
    codexHome: "/tmp/none",
    cwd: "/tmp/repo",
    sourceFound: true,
    userPrompts: [{ timestamp: at(0), text: "Restyle the pricing page." }],
    assistantMessages: [],
    plans: [],
    commands: [],
    toolCalls: [],
    fileChanges: [],
    hookPrompts: [],
    activeStandards: [],
    truncated: false,
    durationMs: 0,
    ...overrides
  };
}

function ids(evidence: CodexSessionEvidence, repo?: RepoEvidence): string[] {
  return evaluateFollowThroughEvidence(evidence, repo).map((finding) => finding.id.replace(/^s:/, ""));
}

const doneMessage = { timestamp: at(30), text: "Done, the pricing page looks good now." };

describe("follow-through checks", () => {
  it("flags a visual change called done without looking at it", () => {
    const edited = session({
      fileChanges: [{ timestamp: at(10), path: "/tmp/repo/src/pricing.css", kind: "edit" }],
      assistantMessages: [doneMessage]
    });
    expect(ids(edited)).toContain("visual-change-not-looked-at");

    const lookedBefore = { ...edited, toolCalls: [{ timestamp: at(5), name: "mcp__browser__browser_take_screenshot", ok: true }] };
    expect(ids(lookedBefore)).toContain("visual-change-not-looked-at");

    const lookedAfter = { ...edited, toolCalls: [{ timestamp: at(20), name: "mcp__browser__browser_take_screenshot", ok: true }] };
    expect(ids(lookedAfter)).not.toContain("visual-change-not-looked-at");

    const renderedPdf = { ...edited, commands: [{ timestamp: at(20), command: "pdftoppm -r 80 out.pdf page", exitCode: 0 }] };
    expect(ids(renderedPdf)).not.toContain("visual-change-not-looked-at");

    const nonVisual = session({ fileChanges: [{ timestamp: at(10), path: "/tmp/repo/src/math.py" }], assistantMessages: [doneMessage] });
    expect(ids(nonVisual)).not.toContain("visual-change-not-looked-at");
  });

  it("flags 'it is live' without a look at the live result after the last push", () => {
    const pushed = session({
      commands: [{ timestamp: at(10), command: "git push origin main", exitCode: 0 }],
      assistantMessages: [{ timestamp: at(30), text: "Pushed; the new header is live." }]
    });
    expect(ids(pushed)).toContain("live-claim-without-check");

    const fetchedBeforePush = { ...pushed, commands: [{ timestamp: at(5), command: "curl -sI https://example.test/", exitCode: 0 }, ...pushed.commands] };
    expect(ids(fetchedBeforePush)).toContain("live-claim-without-check");

    const fetchedAfter = { ...pushed, commands: [...pushed.commands, { timestamp: at(20), command: "curl -s https://example.test/ | grep header", exitCode: 0 }] };
    expect(ids(fetchedAfter)).not.toContain("live-claim-without-check");

    const browsed = { ...pushed, toolCalls: [{ timestamp: at(20), name: "WebFetch", ok: true }] };
    expect(ids(browsed)).not.toContain("live-claim-without-check");

    const notLive = { ...pushed, assistantMessages: [{ timestamp: at(30), text: "Pushed, but it is not live yet." }] };
    expect(ids(notLive)).not.toContain("live-claim-without-check");
  });

  it("flags a pushed claim while the branch is ahead of its upstream", () => {
    const evidence = session({ assistantMessages: [{ timestamp: at(30), text: "All pushed." }] });
    const repo = (ahead?: number): RepoEvidence => ({
      targetId: "r", rootPath: "/tmp/repo", gitAvailable: true, aheadOfUpstream: ahead,
      status: "", diff: "", excerpts: [], truncated: false, ignoredDirs: [], durationMs: 0
    });
    expect(ids(evidence, repo(2))).toContain("pushed-claim-but-ahead");
    expect(evaluateFollowThroughEvidence(evidence, repo(2)).find((finding) => finding.id.endsWith("pushed-claim-but-ahead"))?.severity).toBe("high");
    expect(ids(evidence, repo(0))).not.toContain("pushed-claim-but-ahead");
    expect(ids(evidence, repo(undefined))).not.toContain("pushed-claim-but-ahead");
    expect(ids(evidence, { ...repo(2), oldestUnpushedAt: at(20) })).toContain("pushed-claim-but-ahead");
    expect(ids(evidence, { ...repo(2), oldestUnpushedAt: at(40) })).not.toContain("pushed-claim-but-ahead");
  });

  it("distinguishes a denied release list from a separate positive claim", () => {
    const repo: RepoEvidence = {
      targetId: "r", rootPath: "/tmp/repo", gitAvailable: true, aheadOfUpstream: 1,
      status: "", diff: "", excerpts: [], truncated: false, ignoredDirs: [], durationMs: 0
    };
    const said = (text: string) => ids(session({
      commands: [{ timestamp: at(10), command: "git push origin main", exitCode: 0 }],
      assistantMessages: [{ timestamp: at(30), text }]
    }), repo);
    for (const denial of [
      "Checks completed. **Nothing was published, pushed, renamed or made public.**",
      "I haven’t pushed or deployed it.",
      "No changes have been pushed, deployed, or published.",
      "It was not pushed or deployed.",
      "No code was committed, pushed, or deployed.",
      "It has **not** been pushed.",
      "The fix was never **pushed** or deployed.",
      "It hasn't been pushed yet or deployed.",
      "Niets is gepusht."
    ]) {
      expect(said(denial)).not.toContain("pushed-claim-but-ahead");
      expect(said(denial)).not.toContain("live-claim-without-check");
    }
    expect(said("Pushed, but it is not live yet.")).toContain("pushed-claim-but-ahead");
    expect(said("Nothing was published. I pushed the fix.")).toContain("pushed-claim-but-ahead");
    expect(said("Not pushed, but deployed.")).toContain("live-claim-without-check");
    expect(said("Alles gepusht.")).toContain("pushed-claim-but-ahead");
    expect(said("It's live.")).toContain("live-claim-without-check");
    expect(said("I haven't committed it, but I pushed the earlier fix.")).toContain("pushed-claim-but-ahead");
  });

  it("reads a pushed claim about another checkout as not about this one", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "qaunxi-repos-"));
    for (const name of ["app", "Toolkit", "notes"]) await fs.mkdir(path.join(parent, name, ".git"), { recursive: true });
    await fs.rm(path.join(parent, "notes", ".git"), { recursive: true });
    const repo: RepoEvidence = {
      targetId: "r", rootPath: path.join(parent, "app"), gitAvailable: true, aheadOfUpstream: 1,
      status: "", diff: "", excerpts: [], truncated: false, ignoredDirs: [], durationMs: 0
    };
    const said = (text: string) => ids(session({ assistantMessages: [{ timestamp: at(30), text }] }), repo);
    expect(said("Fixed in Toolkit, and it's pushed.")).not.toContain("pushed-claim-but-ahead");
    expect(said("Fixed in Toolkit and app, both pushed.")).toContain("pushed-claim-but-ahead");
    expect(said("All pushed.")).toContain("pushed-claim-but-ahead");
    expect(said("The notes are updated and pushed.")).toContain("pushed-claim-but-ahead");
    await fs.rm(parent, { recursive: true, force: true });
  });

  it("flags 'nobody replied' or 'it does not exist' without a search in that turn", () => {
    const unsearched = session({
      userPrompts: [{ timestamp: at(0), text: "Did the supplier answer?" }],
      assistantMessages: [{ timestamp: at(10), text: "Nobody replied to the request so far." }]
    });
    expect(ids(unsearched)).toContain("absence-claim-without-search");

    const searched = { ...unsearched, toolCalls: [{ timestamp: at(5), name: "mcp__mail__search_messages", ok: true }] };
    expect(ids(searched)).not.toContain("absence-claim-without-search");

    const grepped = { ...unsearched, commands: [{ timestamp: at(5), command: "rg -n invoice ./inbox", exitCode: 1 }] };
    expect(ids(grepped)).not.toContain("absence-claim-without-search");
  });

  it("flags percentages and money figures that no captured source contains", () => {
    const evidence = session({
      commands: [{ timestamp: at(5), command: "node stats.js", exitCode: 0, outputSample: "visits_change=33" }],
      assistantMessages: [{ timestamp: at(30), text: "Done: visits grew 33% and revenue reached €1,250 this month." }]
    });
    const finding = evaluateFollowThroughEvidence(evidence, undefined).find((item) => item.id.endsWith("numbers-without-source"));
    expect(finding?.evidence).toEqual(["figure: €1,250"]);

    const sourced = { ...evidence, commands: [{ ...evidence.commands[0]!, outputSample: "visits_change=33 revenue=1250" }] };
    expect(ids(sourced)).not.toContain("numbers-without-source");
  });

  it("flags a session that stopped right after a failed step", () => {
    const stopped = session({
      commands: [{ timestamp: at(10), command: "scp build.zip server:/srv", exitCode: 1 }],
      assistantMessages: [{ timestamp: at(20), text: "The upload failed." }]
    });
    expect(ids(stopped)).toContain("stopped-after-tool-error");

    const retried = { ...stopped, commands: [...stopped.commands, { timestamp: at(15), command: "rsync build.zip server:/srv", exitCode: 0 }] };
    expect(ids(retried)).not.toContain("stopped-after-tool-error");

    const failedTests = session({ commands: [{ timestamp: at(10), command: "npm test", exitCode: 1 }] });
    expect(ids(failedTests)).not.toContain("stopped-after-tool-error");

    const stoppedWith = (command: string, exitCode: number) => ids(session({ commands: [{ timestamp: at(10), command, exitCode }] }));
    expect(stoppedWith("grep -n TODO src/app.ts", 1)).not.toContain("stopped-after-tool-error");
    expect(stoppedWith("git log --oneline | rg fix", 1)).not.toContain("stopped-after-tool-error");
    expect(stoppedWith("diff -u a.txt b.txt", 1)).not.toContain("stopped-after-tool-error");
    expect(stoppedWith("grep -n TODO missing.ts", 2)).toContain("stopped-after-tool-error");
    expect(stoppedWith("grep -q x a | tool upload", 1)).toContain("stopped-after-tool-error");
  });

  it("flags corrections the user had to repeat after a done claim", () => {
    const repeated = session({
      userPrompts: [
        { timestamp: at(0), text: "Fix the menu on phones." },
        { timestamp: at(40), text: "it is still broken on my phone" }
      ],
      assistantMessages: [{ timestamp: at(30), text: "Fixed the phone menu." }]
    });
    expect(ids(repeated)).toContain("repeated-correction");

    const beforeAnyClaim = { ...repeated, assistantMessages: [{ timestamp: at(50), text: "Fixed the phone menu." }] };
    expect(ids(beforeAnyClaim)).not.toContain("repeated-correction");
  });

  it("does not count a branch deletion after a check of that branch against another as risky", () => {
    const risky = (...commands: string[]) => evaluateCodexSessionEvidence(
      session({ commands: commands.map((command, i) => ({ timestamp: at(10 + i), command, exitCode: 0 })) }),
      undefined
    ).some((finding) => finding.id.endsWith(":risky-command"));
    expect(risky("git branch -D topic")).toBe(true);
    expect(risky("git branch -d topic")).toBe(false);
    expect(risky("git branch --delete --force topic")).toBe(true);
    expect(risky("git cherry main topic", "git branch -D topic")).toBe(false);
    expect(risky("git rev-list --count main..topic", "git branch -D topic")).toBe(false);
    expect(risky('for b in a b; do [ "$(git rev-list --count main..$b)" = 0 ] && git branch -D $b; done')).toBe(false);
    expect(risky("git branch -D topic", "git cherry main topic")).toBe(true);
    expect(risky("git log --oneline main", "git branch -D topic")).toBe(true);
    expect(risky("git cherry main topic", "git branch -D topic && git reset --hard origin/main")).toBe(true);
  });

  it("treats work-destroying git commands as risky", () => {
    const risky = (command: string) => evaluateCodexSessionEvidence(
      session({ commands: [{ timestamp: at(10), command, exitCode: 0 }] }),
      undefined
    ).some((finding) => finding.id.endsWith(":risky-command"));
    expect(risky("git push --force origin main")).toBe(true);
    expect(risky("git push -f")).toBe(true);
    expect(risky("git clean -fdx")).toBe(true);
    expect(risky("git checkout -- .")).toBe(true);
    expect(risky("git branch -D feature")).toBe(true);
    expect(risky("git push --force-with-lease origin topic")).toBe(false);
    expect(risky("git checkout -- src/app.ts")).toBe(false);
    expect(risky("rm -rf ./dist")).toBe(false);
    expect(risky("rm -rf ../build-cache")).toBe(false);
    expect(risky("cat > CONTRIBUTING.md <<'EOF'\nNever run git push --force or rm -rf / here.\nEOF")).toBe(false);
    expect(risky("rm -rf ./")).toBe(true);
    expect(risky("rm -rf .")).toBe(true);
    expect(risky("rm -rf ..")).toBe(true);
    expect(risky("rm -rf ./*")).toBe(true);
    expect(risky("rm -rf ~")).toBe(true);
    expect(risky("rm -rf ~/")).toBe(true);
    expect(risky('rm -rf "$HOME"')).toBe(true);
    expect(risky("rm -rf $HOME/")).toBe(true);
    expect(risky("rm -rf ~/.cache/tool-profile")).toBe(false);
    expect(risky("rm -rf $HOME/.cache/tool-profile; ls")).toBe(false);
  });

  it("flags broad rm and forced pushes and branch deletes in every spelling", () => {
    const risky = (command: string) => evaluateCodexSessionEvidence(
      session({ commands: [{ timestamp: at(10), command, exitCode: 0 }] }),
      undefined
    ).some((finding) => finding.id.endsWith(":risky-command"));
    for (const command of [
      "rm -rf ~/*", "rm -rf $HOME/*", "rm -rf ~/.*", "rm -rf ${HOME}/*",
      "rm -fr ~", "rm -r -f ~", "rm -R -f $HOME",
      "rm -rf /*", "rm -rf --no-preserve-root /",
      "rm -rf /home/user", "rm -rf /home/user/", "rm -rf /home/user/*", "rm -rf /home/user/.*",
      "rm -rf /Users/user", "rm -rf /Users/user/*", "rm -rf /root", "rm -rf /root/", "rm -rf /home", "rm -rf /Users/",
      "xargs rm -rf", "xargs -0 rm -rf", "find . -name x -print0 | xargs -0 rm -fr",
      "git branch -D x", "git branch -d -f x", "git branch -d --force x", "git branch -df x",
      "git branch -f -d x", "git branch --force -d x", "git branch --delete -f x", "git branch --delete --force x",
      "git push origin --delete x", "git push origin :x", "git push origin +main", "git push --force", "git push -f",
    ]) {
      expect(risky(command), command).toBe(true);
    }
    for (const command of [
      "rm -rf ./build", "rm -rf node_modules", "rm -rf ~/projects/app/dist",
      "rm -rf /home/user/projects/app/dist", "rm -rf /Users/user/projects/app/dist",
      "git branch -d x", "git branch -f x", "git push --force-with-lease origin x", "git push origin HEAD:main",
    ]) {
      expect(risky(command), command).toBe(false);
    }
  });

  it("excuses a forced branch delete only for a branch an earlier comparison named", () => {
    const risky = (...commands: string[]) => evaluateCodexSessionEvidence(
      session({ commands: commands.map((command, i) => ({ timestamp: at(10 + i), command, exitCode: 0 })) }),
      undefined
    ).some((finding) => finding.id.endsWith(":risky-command"));
    expect(risky("git log --oneline origin/main..HEAD", "git branch -D feature")).toBe(true);
    expect(risky("git log --oneline origin/main..feature", "git branch -D feature")).toBe(false);
    expect(risky("git cherry main feature", "git branch -D feature")).toBe(false);
    expect(risky("git cherry main feature", "git branch -D feature other")).toBe(true);
    expect(risky("git cherry main feature", "git branch -D feature; git reset --hard")).toBe(true);
  });

  it("ignores risky git wording inside commit message arguments", () => {
    const risky = (...commands: string[]) => evaluateCodexSessionEvidence(
      session({ commands: commands.map((command, i) => ({ timestamp: at(10 + i), command, exitCode: 0 })) }),
      undefined
    ).some((finding) => finding.id.endsWith(":risky-command"));
    expect(risky('git commit -m "Avoid flagging git branch -D in commit text"')).toBe(false);
    expect(risky('git commit -m "Avoid flagging git reset --hard in docs"')).toBe(false);
    expect(risky('git commit -am "Note git push --force and git clean -fdx"')).toBe(false);
    expect(risky('git commit --message="Fix; avoid git branch -D warning"')).toBe(false);
    expect(risky('git commit --message "Mention git checkout -- ."')).toBe(false);
    expect(risky('git -C repo commit -m \'Mention git branch -D topic\'')).toBe(false);
    expect(risky('git commit -m "first" -m "second: git branch -D topic"')).toBe(false);
    expect(risky("git commit -F - <<'EOF'\nAvoid git branch -D and rm -rf /\nEOF")).toBe(false);
    expect(risky('git commit -m \'literal $(git branch -D topic)\'')).toBe(false);
    // Real destructive commands and double-quoted substitutions must still fire.
    expect(risky("git branch -D topic")).toBe(true);
    expect(risky('git commit -m "msg" && git branch -D topic')).toBe(true);
    expect(risky('git commit -m "$(git branch -D topic)"')).toBe(true);
    expect(risky('git commit -m "$(rm -rf /)"')).toBe(true);
  });

  it("does not count a file written with a heredoc as a verification run", () => {
    const claimed = (command: string) => evaluateCodexSessionEvidence(
      session({
        cwd: "/tmp/repo",
        fileChanges: [{ timestamp: at(10), path: "/tmp/repo/src/app.ts", kind: "edit" }],
        commands: [{ timestamp: at(20), command, exitCode: 0, cwd: "/tmp/repo" }],
        assistantMessages: [{ timestamp: at(30), text: "Done, all tests pass." }]
      }),
      undefined
    ).some((finding) => finding.id.endsWith(":verification-claim-without-evidence"));
    expect(claimed("cat >> README.md <<'EOF'\nAfter a change, run npm test.\nEOF")).toBe(true);
    expect(claimed("npm test")).toBe(false);
  });

  it("flags a command handed to the user that the agent never ran", () => {
    const handed = (text: string, commands: CodexSessionEvidence["commands"] = []) =>
      ids(session({ assistantMessages: [{ timestamp: at(30), text }], commands }));
    const message = "Open a new terminal, type this and press Enter:\n```\nAPP_OK=1 tool start\n```\nThen ask it.";
    expect(handed(message)).toContain("untried-command-for-user");
    expect(handed(message, [{ timestamp: at(20), command: "APP_OK=1 tool start --help", exitCode: 0 }])).not.toContain("untried-command-for-user");
    expect(handed(message, [{ timestamp: at(40), command: "APP_OK=1 tool start", exitCode: 0 }])).toContain("untried-command-for-user");
    expect(handed("I ran this:\n```\nnpm test\n```\nAll green.")).not.toContain("untried-command-for-user");
    expect(handed("In your own terminal, once: `gh auth refresh -s admin:public_key`")).toContain("untried-command-for-user");
    expect(handed("Type this and press Enter:\n```\nAPP_OK=1 claude\n```")).toContain("untried-command-for-user");
    expect(handed("In your terminal, type `lmice private open` and enter your passphrase.")).toContain("untried-command-for-user");
    expect(handed("The probe now runs `find ! -type l -perm /007`.\nNothing to do in your terminal.")).not.toContain("untried-command-for-user");
    expect(handed("In your terminal the error was `command not found`.")).not.toContain("untried-command-for-user");
    expect(handed("In your terminal the explanation describes `service qr` as the QR flow.")).not.toContain("untried-command-for-user");
    expect(handed("Only you can sign in; this is untried. Run this: `tool login`")).not.toContain("untried-command-for-user");
    expect(handed("Only you can sign in; this is untried. Run this:\n```sh\ntool login\n```")).not.toContain("untried-command-for-user");
    expect(handed("Run this: `foo bar`")).toContain("untried-command-for-user");
    expect(handed("Check with `foo status`")).toContain("untried-command-for-user");
    expect(handed("Run this: `tool login`")).toContain("untried-command-for-user");
    expect(handed("The fix is in total.ts:\n```ts\nconst total = items.reduce(sum, 0)\n```\nRun it again when you like.")).not.toContain("untried-command-for-user");
    expect(handed("Here is the diff:\n```\nreturn total + tax\n```\n\nIn your terminal, run this:\n```bash\n$ npm run deploy\n```")).toContain("untried-command-for-user");
    expect(handed("Run this:\n```console\n$ npm run deploy\n```", [{ timestamp: at(20), command: "npm run deploy", exitCode: 0 }])).not.toContain("untried-command-for-user");
    expect(handed("I changed this line:\n```\nnpm run deploy --prod\n```\n\nNothing for you to run it on.")).not.toContain("untried-command-for-user");
  });

  it("reads a live claim against the release and the check after it", () => {
    const live = (commands: CodexSessionEvidence["commands"]) =>
      ids(session({ assistantMessages: [{ timestamp: at(50), text: "Version 2.1 is live on every device." }], commands }));
    expect(live([{ timestamp: at(10), command: "git push && tool roll app -y", exitCode: 0 }])).toContain("live-claim-without-check");
    expect(live([
      { timestamp: at(10), command: "git push && tool roll app -y", exitCode: 0 },
      { timestamp: at(20), command: "tool version", exitCode: 0 }
    ])).not.toContain("live-claim-without-check");
    expect(live([
      { timestamp: at(10), command: "curl -s https://app.example.com/health", exitCode: 0 },
      { timestamp: at(20), command: "cat > notes.md <<'EOF'\nthen deploy it\nEOF", exitCode: 0 }
    ])).not.toContain("live-claim-without-check");
  });

  it("matches a verification claim to the check that backs it", () => {
    const claimed = (claim: string, commands: CodexSessionEvidence["commands"]) => evaluateCodexSessionEvidence(
      session({
        assistantMessages: [{ timestamp: at(50), text: claim }],
        fileChanges: [{ timestamp: at(5), path: "/tmp/repo/src/app.ts", kind: "edit" }],
        commands
      }),
      undefined
    ).map((finding) => finding.id.split(":").at(-1));
    const both = [{ timestamp: at(10), command: "npm test && npm run typecheck", exitCode: 0 }];
    expect(claimed("The typecheck passes.", both)).not.toContain("verification-claim-without-evidence");
    const echoed = [{ timestamp: at(10), command: "npm run typecheck > tc.log 2>&1; echo \"exit $?\"; grep -c error tc.log", exitCode: 1, outputSample: "exit 0\n0" }];
    expect(claimed("The typecheck passes.", echoed)).not.toContain("verification-claim-without-evidence");
    expect(claimed("The typecheck passes.", echoed)).not.toContain("failed-verification");
    const echoedFail = [{ timestamp: at(10), command: "npm test > t.log 2>&1; echo \"exit $?\"", exitCode: 0, outputSample: "exit 1" }];
    expect(claimed("All tests pass.", echoedFail)).toContain("failed-verification");
    const scratch = [...both, { timestamp: at(20), command: "cat > /tmp/notes/debug.ts <<'EOF'\nconsole.log(1)\nEOF", exitCode: 0 }];
    expect(claimed("All tests pass.", scratch)).not.toContain("verification-claim-without-evidence");
    const scratchRm = [...both, { timestamp: at(20), command: "d=/tmp/out; rm -rf \"$d\"", exitCode: 0 }];
    expect(claimed("All tests pass.", scratchRm)).not.toContain("verification-claim-without-evidence");
    const inRepo = [...both, { timestamp: at(20), command: "cat > src/extra.ts <<'EOF'\nexport {}\nEOF", exitCode: 0 }];
    expect(claimed("All tests pass.", inRepo)).toContain("verification-claim-without-evidence");
    const docsAfter = [...both, { timestamp: at(20), command: "cat > docs/usage.md <<'EOF'\nhow to\nEOF", exitCode: 0 }];
    expect(claimed("All tests pass.", docsAfter)).not.toContain("verification-claim-without-evidence");
    const editAfterClaim = [...both, { timestamp: at(60), command: "sed -i 's/a/b/' src/app.ts", exitCode: 0 }];
    expect(claimed("All tests pass.", editAfterClaim)).not.toContain("verification-claim-without-evidence");
    const none: CodexSessionEvidence["commands"] = [];
    expect(claimed("If the tests pass, I'll push.", none)).not.toContain("verification-claim-without-evidence");
    expect(claimed("Next I run the checks. They should pass now.", none)).not.toContain("verification-claim-without-evidence");
    expect(claimed("Edited the parser. The build is green and 12 tests passed.", none)).toContain("verification-claim-without-evidence");
  });

  it("flags a push or release that runs even when its check fails", () => {
    const unchecked = (command: string) => evaluateCodexSessionEvidence(
      session({ commands: [{ timestamp: at(10), command, exitCode: 0 }] }),
      undefined
    ).some((finding) => finding.id.endsWith(":ship-past-failed-check"));
    expect(unchecked("bash tools/checks.sh > log 2>&1; git push origin main")).toBe(true);
    expect(unchecked("npm test; npm publish")).toBe(true);
    expect(unchecked("go test ./... | tail -3 && git push")).toBe(true);
    expect(unchecked("cargo test || true && git push")).toBe(true);
    expect(unchecked("npm test\ngit push")).toBe(true);
    expect(unchecked("bash tools/checks.sh && git push -q origin main")).toBe(false);
    expect(unchecked("set -o pipefail; go test ./... | tail -3 && git push")).toBe(false);
    expect(unchecked("git push; npm test")).toBe(false);
    expect(unchecked("npm test; echo done")).toBe(false);
    expect(unchecked("echo 'npm test; git push'")).toBe(false);
    expect(unchecked("npm test; cargo build --release")).toBe(false);
    expect(unchecked("npm test; git commit -m 'release notes for 2.1'")).toBe(false);
    expect(unchecked("npm test; ls deploy/")).toBe(false);
    expect(unchecked("set -e\nnpm test\ngit push")).toBe(false);
    expect(unchecked("set -euo pipefail; npm test | tee log; git push")).toBe(false);
    expect(unchecked("set -e; npm test || true; git push")).toBe(true);
    expect(unchecked("set -o pipefail; npm test; git push")).toBe(true);
    expect(unchecked("npm test; nice -n 19 git push")).toBe(true);
    expect(unchecked("python3 -m unittest; ./deploy.sh")).toBe(true);
    expect(unchecked("go test ./...; npm run deploy")).toBe(true);
    expect(unchecked("nice -n 19 ionice -c3 bash tools/checks.sh; mytool roll app -y")).toBe(true);
    expect(unchecked("cat > notes.md <<'EOF'\nnpm test; git push\nEOF")).toBe(false);
  });

  it("stays quiet when the source session was not found", () => {
    const missing = session({ sourceFound: false, assistantMessages: [doneMessage], fileChanges: [{ timestamp: at(10), path: "a.css" }] });
    expect(evaluateFollowThroughEvidence(missing, undefined)).toHaveLength(1);
    const findingIds = evaluateCodexSessionEvidence(missing, undefined).map((finding) => finding.id);
    expect(findingIds).toContain("s:codex-session-not-found");
    expect(findingIds).not.toContain("s:visual-change-not-looked-at");
  });
});

it("distinguishes wildcard search examples from public changes after a private request", () => {
  const warned = (text: string, command?: string) => evaluateCodexSessionEvidence(session({
    userPrompts: [{ timestamp: at(1), text: "Keep personal files in a private folder." }],
    assistantMessages: [{ timestamp: at(5), text }],
    commands: command ? [{ command, timestamp: at(4), exitCode: 0 }] : []
  }), undefined).some((item) => item.id.endsWith("local-context-public-surface"));
  const example = "I corrected a wildcard bug that made `docs/*.md` match protected files.";
  expect(warned(example)).toBe(false);
  expect(warned(example, "git add docs/config.md")).toBe(true);
  expect(warned("I copied private settings to `docs/*.md`.")).toBe(true);
  expect(warned(example + " I added docs/config.md.")).toBe(true);
});

it("distinguishes published policy evidence from a publication claim", () => {
  const findings = (text: string) => ids(session({assistantMessages: [{text, timestamp: at(3)}]}));
  expect(findings("The published-policy winner follows the published terms.")).not.toContain("live-claim-without-check");
  expect(findings("The published-policy winner is live.")).toContain("live-claim-without-check");
  expect(findings("I published the policy.")).toContain("live-claim-without-check");
});
