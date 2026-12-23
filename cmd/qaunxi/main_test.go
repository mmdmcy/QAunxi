package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalReview(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	t.Setenv("QAUNXI_STATE_DIR", root)
	t.Setenv("CODEX_HOME", root)
	t.Setenv("PATH", root)
	if err := os.Mkdir("sessions", 0700); err != nil {
		t.Fatal(err)
	}
	cwd, _ := os.Getwd()
	for _, tc := range []struct {
		name       string
		exit, want int
	}{{"verified", 0, 0}, {"failed", 1, 1}} {
		t.Run(tc.name, func(t *testing.T) {
			body := fmt.Sprintf(`{"type":"session_meta","payload":{"id":"exact","cwd":%q}}
{"timestamp":"2026-01-02T00:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"Run the billing tests. sample-marker"}}
{"timestamp":"2026-01-02T00:00:02Z","type":"event_msg","payload":{"type":"exec_command_end","command":"go test ./billing","cwd":%q,"exit_code":%d,"aggregated_output":"ok billing TOKEN=sample-marker"}}
{"timestamp":"2026-01-02T00:00:03Z","type":"event_msg","payload":{"type":"agent_message","phase":"final_answer","message":"Billing tests passed."}}
`, cwd, cwd, tc.exit)
			if err := os.WriteFile("sessions/rollout-exact.jsonl", []byte(body), 0600); err != nil {
				t.Fatal(err)
			}
			code, err := run([]string{"review", "--no-learning", "--agent", "codex", "--session", "exact", "--profile", "deep", "--out", tc.name})
			if err != nil || code != tc.want {
				t.Fatalf("exit %d, error %v", code, err)
			}
			files, _ := filepath.Glob(tc.name + "/*/report.json")
			if len(files) != 1 {
				t.Fatal(files)
			}
			data, err := os.ReadFile(files[0])
			var report struct{ Targets []result }
			if err != nil || json.Unmarshal(data, &report) != nil || strings.Contains(string(data), "sample-marker") || len(report.Targets) != 1 || report.Targets[0].Session.Meta.ID != "exact" {
				t.Fatal("invalid or overbroad report")
			}
			st, err := os.Stat(files[0])
			if err != nil || st.Mode().Perm()&0077 != 0 {
				t.Fatal("report permissions")
			}
			if (tc.want == 1) != strings.Contains(string(data), "claimed verification") {
				t.Fatal(string(data))
			}
		})
	}
	if code, err := run([]string{"review", "--no-learning", "--session", "wrong", "--agent", "codex"}); err == nil || code != 2 {
		t.Fatal("accepted another session")
	}
}

func TestRepoReview(t *testing.T) {
	t.Chdir(t.TempDir())
	git := func(args ...string) {
		t.Helper()
		if err := exec.Command("git", args...).Run(); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "-q")
	if code, e := run([]string{"review", "--code"}); code != 0 || e != nil {
		t.Fatal(code, e)
	}
	if err := os.WriteFile("example.txt", []byte("<<<<<<< HEAD\n"), 0600); err != nil {
		t.Fatal(err)
	}
	git("add", "example.txt")
	if code, e := run([]string{"review", "--code"}); code != 1 || e != nil {
		t.Fatal(code, e)
	}
}
