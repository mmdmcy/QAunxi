import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { evaluateRepoEvidence } from "../checks/repoChecks.ts";
import type { RepoEvidence } from "../core/types.ts";

function repo(diff: string, status = ""): RepoEvidence {
  return { targetId: "repo", rootPath: "/srv/app", gitAvailable: true, status, diff, excerpts: [], truncated: false, ignoredDirs: [], durationMs: 0 };
}

const ids = (evidence: RepoEvidence) => evaluateRepoEvidence(evidence).map((finding) => finding.id.split(":").at(-1));

describe("repository change checks", () => {
  it("finds a secret on an added line, never on a removed one or a placeholder", () => {
    expect(ids(repo("+++ b/config.ts\n+const apiKey = \"sk-live0123456789abcdefghij\""))).toContain("secret-in-diff");
    expect(ids(repo("+-----BEGIN OPENSSH PRIVATE KEY-----"))).toContain("secret-in-diff");
    expect(ids(repo("-const apiKey = \"sk-live0123456789abcdefghij\""))).not.toContain("secret-in-diff");
    expect(ids(repo("+API_KEY=your-api-key-here"))).not.toContain("secret-in-diff");
    const finding = evaluateRepoEvidence(repo("+TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123")).find((item) => item.id.endsWith("secret-in-diff"));
    expect(finding?.evidence?.join(" ")).not.toContain("abcdefghijklmnop");
  });

  it("finds a private file among the changes but not an example file", () => {
    expect(ids(repo("", "?? .env\n M src/app.ts"))).toContain("private-file-in-changes");
    expect(ids(repo("", "A  certs/server.key"))).toContain("private-file-in-changes");
    expect(ids(repo("", "?? .env.example"))).not.toContain("private-file-in-changes");
  });

  it("finds conflict markers left in added lines", () => {
    expect(ids(repo("+<<<<<<< HEAD\n+a\n+=======\n+b\n+>>>>>>> topic"))).toContain("conflict-marker");
    expect(ids(repo("+// ======= section ======="))).not.toContain("conflict-marker");
  });

  it("finds a personal home folder path but not a generic one", () => {
    expect(ids(repo("+const data = \"/home/jdoe/projects/app/data.json\""))).toContain("home-path-in-diff");
    expect(ids(repo("+path = 'C:\\\\Users\\\\jdoe\\\\AppData'"))).toContain("home-path-in-diff");
    expect(ids(repo("+Install into /home/user/.local/bin or /Users/$USER/bin."))).not.toContain("home-path-in-diff");
  });

  it("finds nothing in a clean change", () => {
    expect(ids(repo("+++ b/src/sum.ts\n+export const sum = (a: number, b: number) => a + b;"))).toEqual([]);
  });
});
