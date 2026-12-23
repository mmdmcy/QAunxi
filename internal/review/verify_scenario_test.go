package review

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCompletedScenarios(t *testing.T) {
	root := t.TempDir()
	qa := filepath.Join(root, "sample-qa")
	if err := os.Mkdir(qa, 0700); err != nil {
		t.Fatal(err)
	}
	shell := func(sec int, script, out string, code int) string {
		status := "completed"
		if code != 0 {
			status = "failed"
		}
		return fmt.Sprintf(`{"type":"event_msg","timestamp":"2026-01-01T00:00:0%dZ","payload":{"type":"item_completed","item":{"type":"CommandExecution","command":["/bin/bash","-lc",%q],"cwd":"file://%s","duration":{"secs":0,"nanos":999},"status":%q,"exit_code":%d,"aggregated_output":%q}}}`+"\n", sec, script, qa, status, code, out)
	}
	script := "python3 verify.py allow reject"
	partial := "allow 0 isolated profile true\nworker\nallow PASS\n"
	output := partial + "reject PASS"
	summary := shell(4, "python3 verify-results.py", "PASS allow\nPASS reject", 0)
	for _, tc := range []struct{ name, commands, want string }{
		{"full", shell(3, script, output, 0), "verified"},
		{"truncated", shell(3, script, partial+strings.Repeat("x", 4000), 0) + summary, "verified"},
		{"failed", shell(3, script, output, 1), "contradicted"},
		{"masked", shell(3, script+" || true", output, 0), "unverified"},
		{"partial", shell(3, script, partial, 0) + summary, "unverified"},
		{"summary", summary, "unverified"},
		{"checkout", shell(3, script, output, 0), "unverified"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "checkout" {
				if err := os.Mkdir(filepath.Join(qa, ".git"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			s, err := ParseTranscript(strings.NewReader(tc.commands), "codex", 100)
			if err != nil {
				t.Fatal(err)
			}
			s.Cwd = filepath.Join(root, "repo")
			s.UserPrompts = []Text{{Timestamp: "2026-01-01T00:00:01Z", Text: "QA everything on sample."}}
			s.AssistantMessages = []Text{{Timestamp: "2026-01-01T00:00:05Z", Text: "Sample passed the controlled tests. Verified the real client."}}
			f, d := Verify(s, Repo{})
			if len(d) != 1 || d[0].Status != tc.want || strings.Contains(fmt.Sprint(f), "real entry point") != (tc.want != "verified") {
				t.Fatal(f, d)
			}
		})
	}
}
