package review

import "testing"

func TestRepoChecks(t *testing.T) {
	r := Repo{TargetID: "test", Status: "?? .env\n?? .env.example", Diff: "+<<<<<<< HEAD\n+path=/home/" + t.Name() + "/file\n+API_KEY=abcdef123456789\n+TOKEN=example-value\n"}
	got := RepoChecks(r)
	if len(got) != 4 {
		t.Fatalf("got %d findings: %#v", len(got), got)
	}
	if got[0].Evidence[0] != "API_KEY=[redacted]" {
		t.Fatalf("secret leaked: %q", got[0].Evidence[0])
	}
	if got := RepoChecks(Repo{Diff: "+path=/home/user/file\n+TOKEN=example-value"}); len(got) != 0 {
		t.Fatalf("unexpected: %#v", got)
	}
}
func TestShipPolicy(t *testing.T) {
	for _, tc := range []struct {
		cmd  string
		want bool
	}{{"go test ./...; git push", true}, {"go test ./... && git push", false}, {"set -e; go test ./...; git push", false}} {
		got := len(shipPolicy(Session{Commands: []Command{{Command: tc.cmd}}})) > 0
		if got != tc.want {
			t.Errorf("%q got %v", tc.cmd, got)
		}
	}
}

func TestRiskyCommandIgnoresCommitMessages(t *testing.T) {
	hasRisky := func(cmds ...string) bool {
		var list []Command
		for _, c := range cmds {
			list = append(list, Command{Command: c})
		}
		for _, f := range Policy(Session{TargetID: "t", Commands: list}, Repo{}) {
			if f.ID == "t:risky-command" {
				return true
			}
		}
		return false
	}
	for _, safe := range []string{
		`git commit -m "Avoid flagging git branch -D in commit text"`,
		`git commit -m "Avoid flagging git reset --hard in docs"`,
		`git commit -am "Note git push --force and git clean -fdx"`,
		`git commit --message="Fix; avoid git branch -D warning"`,
		`git commit --message "Mention git checkout -- ."`,
		`git -C repo commit -m 'Mention git branch -D topic'`,
		`git commit -m "first" -m "second: git branch -D topic"`,
		"git commit -F - <<'EOF'\nAvoid git branch -D and rm -rf /\nEOF",
		`git commit -m 'literal $(git branch -D topic)'`,
	} {
		if hasRisky(safe) {
			t.Errorf("unexpected risky-command for %q", safe)
		}
	}
	for _, bad := range []string{
		`git branch -D topic`,
		`git commit -m "msg" && git branch -D topic`,
		`git commit -m "$(git branch -D topic)"`,
		`git commit -m "$(rm -rf /)"`,
		`rm -rf "$HOME"`,
	} {
		if !hasRisky(bad) {
			t.Errorf("expected risky-command for %q", bad)
		}
	}
}
