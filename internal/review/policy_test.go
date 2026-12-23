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
