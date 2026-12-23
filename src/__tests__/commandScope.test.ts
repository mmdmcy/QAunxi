import { test } from "node:test";
import { strict as assert } from "node:assert";
import { scopedSteps } from "../checks/commandScope.ts";

test("attributes directory changes and conservative unknowns", () => {
  const steps = scopedSteps({ command: "cd ../other && go test ./...", cwd: "/repo" }, "/repo");
  assert.equal(steps[1].inTarget, false);
  assert.equal(scopedSteps({ command: "cd child && go test", cwd: "/repo" }, "/repo")[1].inTarget, true);
  assert.equal(scopedSteps({ command: "go test", cwd: "/other" }, "/repo")[0].inTarget, false);
  assert.equal(scopedSteps({ command: "cd $WHERE && go test" }, "/repo")[1].proven, false);
});

test("credits only eligible occurrences and normalizes Go", () => {
  const steps = scopedSteps({ command: 'go test; go test && "$(go env GOROOT)/bin/go" test' }, "/repo");
  assert.deepEqual(steps.map(s => s.proven), [false, true, true]);
  assert.equal(steps[2].text, "go test");
  assert.equal(scopedSteps({command: "go test || echo skipped"}, "/repo")[0].proven, false);
});

test("handles semicolon directories and explicit target paths", () => {
  assert.equal(scopedSteps({command: "cd sample; npm test && npm run build"}, "/repo")[1].inTarget, true);
  for (const command of ["cd ../other; go test", "cd - && go test", "go test ../other", "npm --prefix ../other test"]) {
    assert.equal(scopedSteps({command}, "/repo").at(-1)?.inTarget, false, command);
  }
  assert.equal(scopedSteps({command: "go test", cwd: "child"}, "/repo")[0].cwd, "/repo/child");
});
