import path from "node:path";

// Adjectives and runner names describe a test run without naming a suite.
const generic = new Set(`all unit integration the these those automated existing new meaningful
  successful passing other both required targeted related relevant project available changed added
  extra individual single each every execute ran this that to regression running focused smoke
  negative failed my some local actual package additional full selected go rerun run passed and
  with for of no any npm node python cargo on entire end-to-end e2e following only more
  build lint typecheck check positive first final previous current independent manual real controlled`.split(/\s+/));

export function testScope(claim: string, request: string): string[] {
  const scopes = new Set<string>();
  for (const text of [claim, request]) {
    for (const pair of text.matchAll(/\b([a-z][\w-]*)\s+and\s+([a-z][\w-]*)\s+tests?\b/gi)) {
      if (![pair[1], pair[2]].some(word => generic.has(word.toLowerCase()))) scopes.add(pair[1].toLowerCase());
    }
    for (const match of text.matchAll(/\b([a-z][a-z0-9_-]*)\s+tests?\b/gi)) {
      const name = match[1].toLowerCase();
      if (!generic.has(name)) scopes.add(name);
    }
  }
  return [...scopes];
}

const emptyPackage = /\[no test files\]|\[no tests to run\]/i;
export function unittestSuites(output: string) {
  // An empty suite must not mask another suite in the same invocation.
  const summaries = output.matchAll(/^Ran (\d+) tests? in [\d.]+s\s+OK(?: \(skipped=(\d+)(?:, [^)\r\n]+)?\)| \(expected failures=\d+\))?\r?$/gm);
  let used = false, empty = false;
  for (const [, ran, skipped] of summaries) {
    if (Number(ran) > Number(skipped ?? 0)) used = true;
    else empty = true;
  }
  return { used, empty };
}

export function emptyTestRun(output: string): boolean {
  const { used, empty } = unittestSuites(output);
  if (used || empty) return !used;
  if (/^\s*(?:#|ℹ)?\s*(?:tests|pass)\s+0\b/im.test(output)) return true;
  if (!emptyPackage.test(output) && !/(?<![\w.])(?:0 tests?|no tests? (?:found|ran|collected)|0 passed|skipped all)\b/i.test(output)) return false;
  return !output.split(/\r?\n/).some(line =>
    !emptyPackage.test(line) && /^(?:ok\s+\S+|--- PASS:)|\b[1-9]\d*\s+(?:tests?\s+)?passed\b/i.test(line));
}

function matches(value: string, name: string): boolean {
  return value.toLowerCase().split(/[\\/.]+/).some(part => part === name || part.split(/[_-]/).includes(name));
}

export function coversTestScope(scope: string[], step: string, cwd: string, root: string, output: string): boolean {
  if (emptyTestRun(output)) return false;
  if (!scope.length) return true;
  const go = /\bgo\s+test\b([^\n;&|]*)/.exec(step);
  // Only the script or discovery directory names the suite.
  const py = /^python3?\s+(?:-[IB]+\s+)*(?:((?:[\w./-]+\/)?test_[\w-]+\.py)|-m\s+unittest\s+discover\s+-s\s+([\w./-]+))(?:\s+-[qv]+)*$/.exec(step);
  if (py) {
    const rel = path.relative(root, path.resolve(cwd, py[1] || py[2]));
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel) && scope.every(name => matches(rel, name));
  }
  const locations: string[] = [];
  let broad = false;
  if (go) {
    const args = go[1].trim().split(/\s+/).map(arg => arg.replace(/["']/g, ""));
    const packages = args.filter(arg => arg.startsWith("./") || arg === ".");
    if (!packages.length) packages.push(".");
    for (const pkg of packages) {
      const base = path.resolve(cwd, pkg.replace(/\/\.\.\.$/, ""));
      if (pkg.endsWith("/...") && base === path.resolve(root)) broad = true;
      else locations.push(path.relative(root, base));
    }
  } else {
    const runner = /\b(?:jest|vitest|pytest|mocha|playwright\s+test|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test)(?:\s|$)([^\n;&|]*)/i.exec(step);
    if (!runner) return false;
    const args = runner[1].trim().split(/\s+/).filter(arg => arg && !arg.startsWith("-"));
    if (!args.length && path.resolve(cwd) === path.resolve(root)) broad = true;
    for (const arg of args.length ? args : ["."]) locations.push(path.relative(root, path.resolve(cwd, arg)));
  }
  return scope.every(name => {
    if (!broad && !locations.some(value => matches(value, name))) return false;
    const filter = step.match(/\s(?:-run|--test-name-pattern|-k|--grep)(?:=|\s+)(\S+)/)?.[1];
    if (filter && !filter.toLowerCase().includes(name)) return false;
    if (!go) return true;
    // With a mixed Go run, a different package's pass cannot clear a skip.
    const packages = output.split(/\r?\n/).filter(line => /^(?:ok|\?)\s+/.test(line));
    const applicable = packages.filter(line => matches(line.split(/\s+/)[1], name));
    if (applicable.length) return applicable.some(line => /^ok\s/.test(line) && !emptyPackage.test(line));
    return !packages.length || /\[truncated|chars truncated|tokens truncated/i.test(output);
  });
}
