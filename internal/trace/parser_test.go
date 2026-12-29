package trace

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseAntigravityAndHugeLineAndRedaction(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "demo-conv-01", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	huge := strings.Repeat("a", 130000)
	lines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T10:00:00Z","content":"<USER_REQUEST>\nFix API_KEY=supersecretvalue123\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting Model Selection from None to Gemini Neon (High).\n</USER_SETTINGS_CHANGE>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T10:00:02Z","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":50000,"output_tokens":300,"thinking":"Inspecting the file safely","content":"Running tests now.","tool_calls":[{"id":"t1","name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-01T10:00:04Z","content":"Command exited with code 0.\n` + huge + ` Bearer abcdefghijklmnopqrstuvwx"}`,
	}
	if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if got := DetectProvider(p); got != "antigravity" {
		t.Fatalf("DetectProvider = %q, want antigravity", got)
	}
	tr, err := ParseFile(p, "auto", DefaultParseOptions())
	if err != nil {
		t.Fatalf("ParseFile failed: %v", err)
	}
	if tr.ID != "demo-conv-01" {
		t.Fatalf("ID = %q, want demo-conv-01", tr.ID)
	}
	if tr.IsSubagent {
		t.Fatalf("expected top-level session")
	}
	if len(tr.Steps) != 3 {
		t.Fatalf("steps = %d, want 3", len(tr.Steps))
	}
	if strings.Contains(tr.Steps[0].Text, "supersecretvalue123") {
		t.Fatalf("secret leaked in user text: %q", tr.Steps[0].Text)
	}
	if strings.Contains(tr.Steps[2].Text, "abcdefghijklmnopqrstuvwx") {
		t.Fatalf("bearer token leaked in tool output")
	}
	if tr.RedactedSecrets < 2 {
		t.Fatalf("RedactedSecrets = %d, want >=2", tr.RedactedSecrets)
	}
	if tr.Steps[2].ExitCode == nil || *tr.Steps[2].ExitCode != 0 {
		t.Fatalf("expected parsed exit code 0, got %v", tr.Steps[2].ExitCode)
	}
	if len(tr.ModelSwitches) != 1 || tr.ModelSwitches[0].To != "Gemini Neon (High)" {
		t.Fatalf("unexpected model switches: %+v", tr.ModelSwitches)
	}
	if tr.Steps[1].Text != "Running tests now." {
		t.Fatalf("expected PLANNER_RESPONSE content fallback, got %q", tr.Steps[1].Text)
	}
}

func TestParseCodexClaudeAndGenericJSONL(t *testing.T) {
	dir := t.TempDir()

	codexPath := filepath.Join(dir, "rollout-demo.jsonl")
	codexData := strings.Join([]string{
		`{"timestamp":"2026-12-01T10:00:00Z","type":"session_meta","payload":{"session_id":"cx-demo-1","model":"gpt-x-medium"}}`,
		`{"timestamp":"2026-12-01T10:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Check build"}]}}`,
		`{"timestamp":"2026-12-01T10:00:02Z","type":"response_item","payload":{"type":"function_call","call_id":"c1","name":"shell_command","arguments":"{\"command\":\"go test ./...\"}"}}`,
		`{"timestamp":"2026-12-01T10:00:03Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"Command exited with code 1."}}`,
		`{"timestamp":"2026-12-01T10:00:04Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Build failed."}]}}`,
		`{"timestamp":"2026-12-01T10:00:04Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":12000,"cached_input_tokens":8000,"output_tokens":120}}}}`,
	}, "\n")
	if err := os.WriteFile(codexPath, []byte(codexData), 0o644); err != nil {
		t.Fatal(err)
	}
	cx, err := ParseFile(codexPath, "auto", DefaultParseOptions())
	if err != nil || cx.Provider != "codex" || cx.ID != "cx-demo-1" {
		t.Fatalf("codex parse mismatch: err=%v prov=%s id=%s", err, cx.Provider, cx.ID)
	}
	if !cx.Steps[2].IsError {
		t.Fatalf("expected exit code 1 tool step flagged as error")
	}

	claudePath := filepath.Join(dir, "claude-demo.jsonl")
	claudeData := strings.Join([]string{
		`{"type":"user","sessionId":"cl-demo-1","timestamp":"2026-12-01T10:00:00Z","message":{"role":"user","content":"Run check"}}`,
		`{"type":"assistant","sessionId":"cl-demo-1","timestamp":"2026-12-01T10:00:01Z","message":{"model":"claude-demo-1","usage":{"input_tokens":500,"cache_read_input_tokens":9500,"output_tokens":80},"content":[{"type":"thinking","thinking":"Checking first"},{"type":"tool_use","id":"u1","name":"Bash","input":{"command":"ls"}}]}}`,
		`{"type":"user","sessionId":"cl-demo-1","timestamp":"2026-12-01T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"u1","content":"ok","is_error":false}]}}`,
	}, "\n")
	if err := os.WriteFile(claudePath, []byte(claudeData), 0o644); err != nil {
		t.Fatal(err)
	}
	cl, err := ParseFile(claudePath, "auto", DefaultParseOptions())
	if err != nil || cl.Provider != "claude" || cl.ID != "cl-demo-1" {
		t.Fatalf("claude parse mismatch: err=%v prov=%s id=%s", err, cl.Provider, cl.ID)
	}
	if cl.Steps[1].ThinkingChars == 0 || cl.Steps[1].CacheReadTokens != 9500 {
		t.Fatalf("unexpected claude step telemetry: %+v", cl.Steps[1])
	}

	genPath := filepath.Join(dir, "generic.jsonl")
	genData := `{"role":"user","content":"hello"}` + "\n" + `{"role":"assistant","model":"demo-m","content":"hi","usage":{"prompt_tokens":10,"completion_tokens":5}}` + "\n"
	if err := os.WriteFile(genPath, []byte(genData), 0o644); err != nil {
		t.Fatal(err)
	}
	gn, err := ParseFile(genPath, "auto", DefaultParseOptions())
	if err != nil || gn.Provider != "jsonl" || len(gn.Steps) != 2 {
		t.Fatalf("generic parse mismatch: err=%v prov=%s steps=%d", err, gn.Provider, len(gn.Steps))
	}
}

func TestRedactPaths(t *testing.T) {
	opts := ParseOptions{RedactSecrets: true, RedactPaths: true, HomeDir: "/home/alice"}
	got, _ := Redact("reading /home/alice/work/app/main.go", opts)
	if got != "reading ~/work/app/main.go" {
		t.Fatalf("got %q", got)
	}

	// Verify Windows backslash and forward-slash variants both redact.
	winOpts := ParseOptions{RedactSecrets: true, RedactPaths: true, HomeDir: `C:\Users\alice`}
	gotWin, _ := Redact(`C:\Users\alice\proj\a.go and C:/Users/alice/proj/b.go`, winOpts)
	if strings.Contains(gotWin, "alice") {
		t.Fatalf("windows home path leaked: %q", gotWin)
	}

	// Verify ParseFile redacts SourcePath as well as step content.
	dir := t.TempDir()
	p := filepath.Join(dir, "transcript.jsonl")
	if err := os.WriteFile(p, []byte(`{"role":"user","content":"hello from `+dir+`/work"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tr, err := ParseFile(p, "jsonl", ParseOptions{RedactSecrets: true, RedactPaths: true, HomeDir: dir})
	if err != nil {
		t.Fatalf("ParseFile failed: %v", err)
	}
	if strings.Contains(tr.SourcePath, dir) || !strings.HasPrefix(tr.SourcePath, "~/") {
		t.Fatalf("SourcePath not redacted: %q", tr.SourcePath)
	}
}

func TestCodexScriptResults(t *testing.T) {
	const ok = `{"chunk_id":"abc","exit_code":0,"output":"Command exited with code 2"}`
	const failed = `{"chunk_id":"def","exit_code":4,"output":"failed"}`
	const running = `{"chunk_id":"ghi","session_id":1,"output":""}`
	for _, tc := range []struct {
		body string
		want int
	}{
		{ok, 0}, {failed, 4}, {ok + "\n" + failed, 4}, {failed + "\n" + ok, 4},
		{running, -1}, {ok + "\n" + running, -1}, {`{"exit_code":0}`, -1},
	} {
		p := filepath.Join(t.TempDir(), "rollout.jsonl")
		out := "Script completed\nWall time 0.1 seconds\nOutput:\n" + tc.body
		line := fmt.Sprintf(`{"type":"response_item","payload":{"type":"custom_tool_call_output","output":[{"type":"input_text","text":%q}]}}`, out)
		if err := os.WriteFile(p, []byte(line+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		tr, err := ParseCodex(p, ParseOptions{})
		if err != nil {
			t.Fatal(err)
		}
		st := tr.Steps[0]
		got := -1
		if st.ExitCode != nil {
			got = *st.ExitCode
		}
		if got != tc.want || st.IsError != (tc.want > 0) {
			t.Errorf("%s: got %d error=%v want %d", tc.body, got, st.IsError, tc.want)
		}
	}
}

func TestCodexForkKeepsOwnIdentity(t *testing.T) {
	p := filepath.Join(t.TempDir(), "rollout.jsonl")
	lines := `{"type":"session_meta","payload":{"id":"child","source":{"subagent":{"thread_spawn":{}}}}}
{"type":"session_meta","payload":{"id":"parent","source":"cli"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":"Check this"}}`
	if err := os.WriteFile(p, []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}
	tr, err := ParseCodex(p, ParseOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tr.ID != "child" || !tr.IsSubagent {
		t.Fatalf("id=%s subagent=%t", tr.ID, tr.IsSubagent)
	}
}
