package review

import (
	"strings"
	"testing"
)

func TestShellStepsAndProof(t *testing.T) {
	p := ShellSteps(`echo 'a;b' && go test ./...; echo done`)
	if len(p) != 3 || p[0].After != "&&" || p[1].After != ";" {
		t.Fatalf("steps: %#v", p)
	}
	s := successfulSteps(`go test ./...; echo done`)
	if len(s) != 1 || s[0] != "echo done" {
		t.Fatalf("proof: %#v", s)
	}
	s = successfulSteps(`go test ./... && go vet ./...`)
	if len(s) != 2 {
		t.Fatalf("chain: %#v", s)
	}
}
func TestTestScope(t *testing.T) {
	if !emptyTestRun("? x [no test files]") {
		t.Fatal("empty")
	}
	if emptyTestRun("? x [no test files]\nok y 0.1s") {
		t.Fatal("mixed")
	}
	if !coversTestScope([]string{"alpha"}, "go test ./...", "/repo", "/repo", "ok example/alpha 0.1s") {
		t.Fatal("broad suite")
	}
	if coversTestScope([]string{"alpha"}, "go test ./beta", "/repo", "/repo", "") {
		t.Fatal("wrong suite")
	}
}
func TestVerifyClaims(t *testing.T) {
	zero := 0
	s := Session{TargetID: "test", Cwd: "/repo", UserPrompts: []Text{{Timestamp: "2026-01-01T00:00:00Z", Text: "test"}}, Commands: []Command{{Timestamp: "2026-01-01T00:00:01Z", Command: "go test ./...", ExitCode: &zero}}, AssistantMessages: []Text{{Timestamp: "2026-01-01T00:00:02Z", Text: "Tests passed."}}}
	_, d := Verify(s, Repo{})
	if len(d) != 1 || d[0].Status != "verified" {
		t.Fatalf("decision %#v", d)
	}
	s.Commands[0].Command = "echo done"
	_, d = Verify(s, Repo{})
	if len(d) != 1 || d[0].Status != "unverified" {
		t.Fatalf("decision %#v", d)
	}
}

func TestScopedStepsIgnoreHeredoc(t *testing.T) {
	steps := ScopedSteps(Command{Command: "cat <<EOF\ngo test ./...\nEOF\necho done"}, "/repo")
	for _, s := range steps {
		if runner(s.Text) != "" {
			t.Fatalf("heredoc became command: %#v", steps)
		}
	}
}
func TestVerificationStatusAndCoverage(t *testing.T) {
	one, zero := 1, 0
	if echoedStatus(Command{Command: `go test ./...; echo "exit $?"`, ExitCode: &zero, OutputSample: "exit 1"}) != "failed" {
		t.Fatal("masked failure")
	}
	if echoedStatus(Command{Command: `go test ./...; echo "exit $?"`, ExitCode: &one, OutputSample: "exit 0"}) != "passed" {
		t.Fatal("masked success")
	}
	if !coversFailed(Command{Command: "go test ./foo", Cwd: "/repo"}, Command{Command: "go test ./...", Cwd: "/repo"}) {
		t.Fatal("whole suite should cover package")
	}
	if coversFailed(Command{Command: "go test ./foo", Cwd: "/repo"}, Command{Command: "go test ./bar", Cwd: "/repo"}) {
		t.Fatal("different package cannot cover failure")
	}
}

func TestEditDetectionAndMissingSource(t *testing.T) {
	s := Session{TargetID: "t", Cwd: ".", FileChanges: []Change{{Path: "file.go"}}}
	f, _ := Evaluate(s, Repo{})
	foundSource, foundMissing := false, false
	for _, v := range f {
		foundSource = foundSource || strings.HasSuffix(v.ID, ":codex-session-not-found")
		foundMissing = foundMissing || strings.HasSuffix(v.ID, ":missing-verification")
	}
	if !foundSource || !foundMissing {
		t.Fatalf("missing source evidence: %#v", f)
	}
	s.FileChanges = nil
	s.Commands = []Command{{Command: "cat > /tmp/synthetic-scratch <<'EOF'\ndata\nEOF"}}
	if e := edits(s, Repo{}); len(e) != 0 {
		t.Fatalf("outside scratch: %#v", e)
	}
	s.Commands = []Command{{Command: "xargs rm -rf"}}
	if e := edits(s, Repo{}); len(e) == 0 {
		t.Fatal("xargs write missing")
	}
}
func TestHeredocDoesNotCountAsPublication(t *testing.T) {
	s := Session{TargetID: "t", SourceFound: true, AssistantMessages: []Text{{Timestamp: "2026-01-01T00:00:03Z", Text: "It is live."}}, Commands: []Command{{Timestamp: "2026-01-01T00:00:01Z", Command: "curl https://example.com"}, {Timestamp: "2026-01-01T00:00:02Z", Command: "cat > notes.md <<'EOF'\ndeploy\nEOF"}}}
	for _, f := range FollowThrough(s, Repo{}) {
		if strings.HasSuffix(f.ID, ":live-claim-without-check") {
			t.Fatal("heredoc is not a deployment")
		}
	}
}

func TestSuccessfulStepsStatusWrapper(t *testing.T) {
	for _, tc := range []struct {
		command string
		want    bool
	}{
		{`tools/checks.sh > /tmp/check.log 2>&1; result=$?; tail -10 /tmp/check.log; exit "$result"`, true},
		{`go test . >log; head log`, false},
		{`go test . >log; result=$?; result=0; exit "$result"`, false},
		{`go test . >log; result=$?; head log; exit 0`, false},
	} {
		got := successfulSteps(tc.command)
		found := false
		for _, step := range got {
			if strings.HasPrefix(step, "tools/checks.sh") || strings.HasPrefix(step, "go test") {
				found = true
			}
		}
		if found != tc.want {
			t.Errorf("%q: got %v", tc.command, got)
		}
	}
}

func TestNamedPythonAndMixedShellEvidence(t *testing.T) {
	zero := 0
	s := Session{Cwd: "/repo", UserPrompts: []Text{{Text: "Run billing tests."}}, AssistantMessages: []Text{{Text: "Billing tests passed."}}}
	for _, tc := range []struct{ cmd, want string }{
		{"python3 -I -B test_billing.py", "verified"},
		{"python3 -m unittest discover -s billing/tests -q", "verified"},
		{"python3 -I -B test_search.py billing", "unverified"},
		{"cd $UNKNOWN; python3 test_billing.py; go test ./billing", "unverified"},
	} {
		s.Commands = []Command{{Command: tc.cmd, ExitCode: &zero, OutputSample: "Ran 2 tests\nOK"}}
		f, d := Verify(s, Repo{})
		if len(d) != 1 || d[0].Status != tc.want {
			t.Errorf("%s: %v", tc.cmd, d)
		}
		if strings.Contains(tc.cmd, "UNKNOWN") {
			if len(f) == 0 {
				t.Fatal("missing warning")
			}
			for _, e := range f[0].Evidence {
				if strings.Contains(e, "(repo)") || strings.Contains(e, "Ran 2 tests") || strings.Contains(e, "exit 0") {
					t.Errorf("misattributed shell evidence: %s", e)
				}
			}
		}
	}
}

func TestPythonDiscoveryAndShellFailure(t *testing.T) {
	for _, tc := range []struct {
		cmd  string
		code int
		want string
	}{
		{"python3 -I -B -m unittest discover -s billing/tests -q", 0, "verified"},
		{"python3 -I -B -m unittest discover -s search/tests -q", 0, "unverified"},
		{"false && python3 test_billing.py", 1, "unverified"},
		{"python3 test_billing.py && false", 1, "unverified"},
		{"python3 test_billing.py", 1, "contradicted"},
	} {
		s := Session{Cwd: "/repo", UserPrompts: []Text{{Text: "Run billing tests."}}, AssistantMessages: []Text{{Text: "Billing tests passed."}}, Commands: []Command{{Command: tc.cmd, ExitCode: &tc.code}}}
		f, d := Verify(s, Repo{})
		if len(d) != 1 || d[0].Status != tc.want {
			t.Errorf("%s: %v", tc.cmd, d)
		}
		if strings.Contains(tc.cmd, "&&") {
			for _, finding := range f {
				if strings.Contains(strings.Join(finding.Evidence, " "), "test_billing.py (repo) exit 1") {
					t.Errorf("misleading step failure: %v", finding)
				}
			}
		}
	}
}

func TestUnittestSkips(t *testing.T) {
	if !emptyTestRun("Ran 2 tests in 0.001s\n\nOK (skipped=2)") || emptyTestRun("Ran 2 tests in 0.001s\n\nOK (skipped=1)") {
		t.Fatal("unittest skip count")
	}
}

func TestSequentialUnittestSummaries(t *testing.T) {
	empty := "Ran 0 tests in 0.000s\n\nOK\n"
	skipped := "Ran 1 test in 0.001s\r\n\r\nOK (skipped=1)\r\n"
	partial := "Ran 2 tests in 0.002s\n\nOK (skipped=1)\n"
	for _, output := range []string{empty + partial, partial + empty, skipped + partial, partial + skipped, empty + skipped + partial} {
		if emptyTestRun(output) {
			t.Errorf("lost executed case in %q", output)
		}
	}
	for _, output := range []string{empty + skipped, skipped + empty, skipped + skipped} {
		if !emptyTestRun(output) {
			t.Errorf("credited empty run in %q", output)
		}
	}
}

func TestCombinedUnittestEvidence(t *testing.T) {
	zero := 0
	output := "Ran 1 test in 0.001s\n\nOK (skipped=1)\nRan 2 tests in 0.001s\n\nOK\n"
	for cmd, want := range map[string]string{"python3 test_billing.py": "verified", "python3 test_billing.py && python3 test_search.py": "unverified", "python3 test_search.py && python3 test_billing.py": "unverified"} {
		s := Session{Cwd: "/repo", UserPrompts: []Text{{Text: "Run billing tests."}}, AssistantMessages: []Text{{Text: "Billing tests passed."}}, Commands: []Command{{Command: cmd, ExitCode: &zero, OutputSample: output}}}
		_, d := Verify(s, Repo{})
		if len(d) != 1 || d[0].Status != want {
			t.Errorf("%s: %v", cmd, d)
		}
	}
}

func TestPythonCheckScriptsVerifyDocs(t *testing.T) {
	zero, one := 0, 1
	hasSuffix := func(fs []Finding, suffix string) bool {
		for _, f := range fs {
			if strings.HasSuffix(f.ID, suffix) {
				return true
			}
		}
		return false
	}
	run := func(filePath, cmd string, code *int, reply string) []Finding {
		s := Session{
			TargetID:          "t",
			Cwd:               "/repo",
			UserPrompts:       []Text{{Timestamp: "2026-01-01T00:00:00Z", Text: "Update docs and check."}},
			FileChanges:       []Change{{Timestamp: "2026-01-01T00:00:01Z", Path: filePath}},
			AssistantMessages: []Text{{Timestamp: "2026-01-01T00:00:03Z", Text: reply}},
		}
		if cmd != "" {
			s.Commands = []Command{{Timestamp: "2026-01-01T00:00:02Z", Command: cmd, ExitCode: code, Cwd: "/repo"}}
		}
		fs, _ := Verify(s, Repo{})
		return fs
	}
	for _, cmd := range []string{
		"python3 scripts/open-check.py docs/OPEN.md",
		"python3 tools/doc_check.py",
		"python3 check.py docs/OPEN.md",
	} {
		if hasSuffix(run("docs/OPEN.md", cmd, &zero, "Checks passed."), ":missing-verification") {
			t.Errorf("unexpected missing-verification for %q", cmd)
		}
		if hasSuffix(run("docs/OPEN.md", cmd, &zero, "Checks passed."), ":verification-claim-without-evidence") {
			t.Errorf("unexpected verification-claim-without-evidence for %q", cmd)
		}
	}
	if !hasSuffix(run("docs/OPEN.md", "", nil, "Updated."), ":missing-verification") {
		t.Error("expected missing-verification when doc edit has no check")
	}
	if !hasSuffix(run("src/app.go", "", nil, "Updated."), ":missing-verification") {
		t.Error("expected missing-verification when code edit has no check")
	}
	if !hasSuffix(run("docs/OPEN.md", "python3 scripts/open-check.py --help", &zero, "Done."), ":missing-verification") {
		t.Error("expected --help not to count as verification")
	}
	if !hasSuffix(run("docs/OPEN.md", "python3 scripts/open-check.py docs/OPEN.md", &one, "Done."), ":failed-verification") {
		t.Error("expected failing check script to report failed-verification")
	}
	if !hasSuffix(run("src/app.go", "python3 scripts/open-check.py docs/OPEN.md", &zero, "All tests passed."), ":verification-claim-without-evidence") {
		t.Error("expected doc check script not to satisfy unit test claim")
	}
}

func TestClassifyCommand(t *testing.T) {
	cases := []struct {
		cmd  string
		want string
	}{
		{"npm run test", "test"},
		{"pnpm test", "test"},
		{"yarn test", "test"},
		{"bun test", "test"},
		{"flutter test", "test"},
		{"dart test", "test"},
		{"node --test tests/a.test.js", "test"},
		{"node --test-reporter spec", ""},
		{"python3 -u tests/test_bar.py", "test"},
		{"go test --list", ""},
		{"npm run test -- --dry-run", ""},
		{"echo npm run test", ""},
	}
	for _, tc := range cases {
		if got := ClassifyCommand(tc.cmd); got != tc.want {
			t.Errorf("ClassifyCommand(%q) = %q, want %q", tc.cmd, got, tc.want)
		}
	}
}
