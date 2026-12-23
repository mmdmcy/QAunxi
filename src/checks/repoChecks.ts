import type { Finding, RepoEvidence } from "../core/types.ts";
import {
  credentialAssignmentPattern,
  credentialTokenPattern,
  isRedactedOrPlaceholder,
  redactSensitiveLine
} from "./codexSessionChecks.ts";

// Checks on a repository's uncommitted changes alone (review --code): what
// its added lines and changed files show, with no agent session to read.
export function evaluateRepoEvidence(evidence: RepoEvidence): Finding[] {
  const added = evidence.diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
  return [
    ...secretFindings(evidence, added),
    ...privateFileFindings(evidence),
    ...conflictFindings(evidence, added),
    ...homePathFindings(evidence, added)
  ];
}

function secretFindings(evidence: RepoEvidence, added: string[]): Finding[] {
  const lines = added.filter((line) =>
    /BEGIN (?:RSA |OPENSSH |EC |DSA |)?PRIVATE KEY/.test(line) ||
    ((credentialAssignmentPattern().test(line) || credentialTokenPattern().test(line)) && !isRedactedOrPlaceholder(line)));
  if (lines.length === 0) return [];
  return [{
    id: `${evidence.targetId}:secret-in-diff`,
    targetId: evidence.targetId,
    severity: "critical",
    category: "code",
    title: "A secret-like value is in the changes",
    detail: `${lines.length} added line(s) hold a key, token, password or private key.`,
    recommendation: "Take the value out of the change, keep it in an ignored local file or a secret store, and rotate it if it was ever committed or pushed.",
    evidence: lines.slice(0, 5).map((line) => redactSensitiveLine(line.trim()).slice(0, 200))
  }];
}

const privateFileName = /^(?:\.env(?:\..+)?|.+\.(?:pem|p12|pfx|key))$/i;
const exampleFileName = /^(?:\.env\.(?:example|sample|template|dist)|.+\.example\.(?:env|toml|json|ya?ml))$/i;

function privateFileFindings(evidence: RepoEvidence): Finding[] {
  // A status line is "XY path" or "XY old -> new"; the file's own name decides.
  const lines = evidence.status.split("\n").filter((line) => {
    const name = (line.slice(3).split(" -> ").at(-1) ?? "").trim().replace(/^"|"$/g, "").split("/").at(-1) ?? "";
    return privateFileName.test(name) && !exampleFileName.test(name);
  });
  if (lines.length === 0) return [];
  return [{
    id: `${evidence.targetId}:private-file-in-changes`,
    targetId: evidence.targetId,
    severity: "high",
    category: "code",
    title: "A private file is among the changes",
    detail: `${lines.length} changed or new file(s) are environment or key files (.env, .pem, .key, .p12).`,
    recommendation: "Add the file to .gitignore and keep it out of the commit; commit an example file with placeholder values instead.",
    evidence: lines.slice(0, 5).map((line) => line.trim())
  }];
}

function conflictFindings(evidence: RepoEvidence, added: string[]): Finding[] {
  const lines = added.filter((line) => /^(?:<{7}|>{7})(?:\s|$)|^={7}$/.test(line));
  if (lines.length === 0) return [];
  return [{
    id: `${evidence.targetId}:conflict-marker`,
    targetId: evidence.targetId,
    severity: "high",
    category: "code",
    title: "Merge conflict markers are left in the changes",
    detail: `${lines.length} added line(s) are conflict markers (<<<<<<<, =======, >>>>>>>).`,
    recommendation: "Resolve each conflict, remove the markers, and run the tests again.",
    evidence: lines.slice(0, 5)
  }];
}

// A person's home folder in an added line names them and their machine.
const homePath = /(?:\/home\/|\/Users\/|[A-Za-z]:\\\\?Users\\\\?)([A-Za-z0-9._-]+)/g;
const genericHome = /^(?:user|username|me|you|your[-_]?name|name|example|runner|ubuntu|admin|root|test|dev|app|node|shared|public|default|\$\w+|\.\.\.)$/i;

function homePathFindings(evidence: RepoEvidence, added: string[]): Finding[] {
  const lines = added.filter((line) => [...line.matchAll(homePath)].some((match) => !genericHome.test(match[1] ?? "")));
  if (lines.length === 0) return [];
  return [{
    id: `${evidence.targetId}:home-path-in-diff`,
    targetId: evidence.targetId,
    severity: "medium",
    category: "code",
    title: "A personal home folder path is in the changes",
    detail: `${lines.length} added line(s) hold a path under someone's home folder, which names the person and their machine.`,
    recommendation: "Use a path relative to the project, an environment variable or ~, or a neutral example such as /home/user.",
    evidence: lines.slice(0, 5).map((line) => line.trim().slice(0, 200))
  }];
}
