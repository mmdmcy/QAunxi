import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScope, coversTestScope, emptyTestRun } from '../checks/testScope.ts';

test('extracts named suites without treating generic claims as suites', () => {
  assert.deepEqual(testScope('Billing tests passed.', 'Update billing and run the billing tests.'), ['billing']);
  for (const claim of ['all 273 tests passed', 'unit tests', 'tests and build passed']) assert.deepEqual(testScope(claim, ''), []);
});
test('matches Go package scope and excludes empty requested packages', () => {
  const check = (step: string, output = 'ok example/billing 0.1s', cwd = '/repo') => coversTestScope(['billing'], step, cwd, '/repo', output);
  assert.equal(check('go test ./search'), false);
  assert.equal(check('go test ./billing'), true);
  assert.equal(check('go test ./...'), true);
  assert.equal(check('go test .', 'ok example/billing 0.1s', '/repo/billing'), true);
  assert.equal(check('go test ./...', '? example/billing [no test files]\nok example/search 0.1s'), false);
});
test('recognizes empty and mixed test runs', () => {
  assert.equal(emptyTestRun('? example/billing [no test files]'), true);
  assert.equal(emptyTestRun('ok example/billing [no tests to run]'), true);
  assert.equal(emptyTestRun('0 tests passed'), true);
  assert.equal(emptyTestRun('? example/billing [no test files]\nok example/search 0.1s'), false);
});

test('ignores generic descriptions', () => {
  for (const word of 'regression running focused relevant smoke negative failed my some local actual package additional full selected new Go rerun'.split(' ')) {
    assert.deepEqual(testScope(`${word} tests passed`, ''), [], word);
  }
});
test('limits recursive paths and recognizes targeted runners', () => {
  const check = (step: string) => coversTestScope(['billing'], step, '/repo', '/repo', '1 test passed');
  assert.equal(check('go test ./search/...'), false);
  assert.equal(check('go test ./billing/...'), true);
  for (const runner of ['node --test', 'npm test --', 'pytest']) {
    assert.equal(check(`${runner} tests/billing.test.ts`), true, runner);
    assert.equal(check(`${runner} tests/search.test.ts`), false, runner);
  }
});
test('recognizes pytest and node empty summaries', () => {
  assert.equal(emptyTestRun('no tests ran in 0.01s'), true);
  assert.equal(emptyTestRun('# tests 0\n# pass 0'), true);
  assert.equal(emptyTestRun('# tests 4\n# pass 0\n# skipped 4'), true);
  assert.equal(emptyTestRun('# tests 4\n# pass 1\n# skipped 3'), false);
});

test("rejects unrelated filters, package output and subproject runs", () => {
  const check = (cmd: string, output: string, cwd = "/repo") =>
    coversTestScope(["billing"], cmd, cwd, "/repo", output);
  assert.equal(check("go test ./... -run TestSearch", "ok search"), false);
  assert.equal(check("go test ./... -run TestBilling", "ok billing"), true);
  assert.equal(check("go test ./...", "ok search"), false);
  assert.equal(check("go test ./billing", "ok billing [no tests to run]\nPASS"), false);
  assert.equal(check("npm test", "3 passed", "/repo/search"), false);
});

test("package versions and fractional durations are not zero test counts", () => {
  assert.equal(emptyTestRun("> sample@0.1.0 test\nℹ tests 303\nℹ pass 303\nℹ fail 0"), false);
  assert.equal(emptyTestRun("> sample@1.2.0 test\nℹ tests 0\nℹ pass 0"), true);
  assert.equal(emptyTestRun("1.0 test seconds"), false);
});

test("unittest needs at least one case that ran", () => {
  assert.equal(emptyTestRun("Ran 2 tests in 0.001s\n\nOK (skipped=2)"), true);
  assert.equal(emptyTestRun("Ran 2 tests in 0.001s\n\nOK (skipped=1)"), false);
});

test("pairs each unittest run with its own skip count across suites", () => {
  const empty = "Ran 0 tests in 0.000s\n\nOK\n";
  const skipped = "Ran 1 test in 0.001s\r\n\r\nOK (skipped=1)\r\n";
  const partial = "Ran 2 tests in 0.002s\n\nOK (skipped=1)\n";
  for (const output of [empty + partial, partial + empty, skipped + partial, partial + skipped, empty + skipped + partial]) {
    assert.equal(emptyTestRun(output), false, output);
  }
  for (const output of [empty + skipped, skipped + empty, skipped + skipped]) {
    assert.equal(emptyTestRun(output), true, output);
  }
});
