package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func captureStdout(t *testing.T, fn func() (int, error)) (int, error, string) {
	t.Helper()
	orig := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	code, runErr := fn()
	_ = w.Close()
	os.Stdout = orig
	b, _ := io.ReadAll(r)
	_ = r.Close()
	return code, runErr, string(b)
}

func TestVersionAndTracePlaybookFlow(t *testing.T) {
	code, err, out := captureStdout(t, func() (int, error) {
		return run([]string{"version"})
	})
	if err != nil || code != 0 || !strings.HasPrefix(out, "qaunxi ") {
		t.Fatalf("version failed: code=%d err=%v out=%q", code, err, out)
	}

	dir := t.TempDir()
	t.Setenv("QAUNXI_STATE_DIR", dir)
	t.Setenv("QAUNXI_PLAYBOOK", "")
	t.Setenv("QAUNXI_HOOK_STATE", "")

	sessDir := filepath.Join(dir, "brain", "conv-1", ".system_generated", "logs")
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	badPath := filepath.Join(sessDir, "transcript.jsonl")
	badLines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10000,"thinking":"editing","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":11000,"thinking":"done","content":"Done — fixed everything!"}`,
	}
	if err := os.WriteFile(badPath, []byte(strings.Join(badLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	goodPath := filepath.Join(dir, "good.jsonl")
	goodLines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10000,"thinking":"editing","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":11000,"thinking":"testing","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":12000,"thinking":"verified","content":"Done — tests pass."}`,
	}
	if err := os.WriteFile(goodPath, []byte(strings.Join(goodLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "scan", "--dir", filepath.Join(dir, "brain")})
	})
	if err != nil || code != 0 || !strings.Contains(out, "Total: 1 session(s)") {
		t.Fatalf("scan failed: code=%d err=%v out=%q", code, err, out)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "analyze", badPath, "--format", "json"})
	})
	if err != nil || code != 0 || !strings.Contains(out, "verification-theater") {
		t.Fatalf("analyze failed: code=%d err=%v out=%q", code, err, out)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "pin", "--id", "no-vt", "--kind", "failure", "--detector", "verification-theater", "--title", "Verify before done"})
	})
	if err != nil || code != 0 || !strings.Contains(out, "pinned no-vt") {
		t.Fatalf("pin failed: code=%d err=%v out=%q", code, err, out)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "playbook", "list"})
	})
	if err != nil || code != 0 || !strings.Contains(out, "no-vt") {
		t.Fatalf("playbook list failed: code=%d err=%v out=%q", code, err, out)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "verify", badPath})
	})
	if err != nil || code != 1 || !strings.Contains(out, "REGRESSED") {
		t.Fatalf("verify bad expected exit 1, got code=%d err=%v out=%q", code, err, out)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "verify", goodPath})
	})
	if err != nil || code != 0 {
		t.Fatalf("verify good expected exit 0, got code=%d err=%v out=%q", code, err, out)
	}

	code, err, out = captureStdout(t, func() (int, error) {
		return run([]string{"trace", "playbook", "remove", "no-vt"})
	})
	if err != nil || code != 0 || !strings.Contains(out, "removed no-vt") {
		t.Fatalf("playbook remove failed: code=%d err=%v out=%q", code, err, out)
	}
}

func TestHookAntigravityCLI(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("QAUNXI_STATE_DIR", dir)
	t.Setenv("QAUNXI_PLAYBOOK", "")
	t.Setenv("QAUNXI_HOOK_STATE", "")

	origIn := os.Stdin
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.WriteString(`{"hookEventName":"SessionStart","modelName":"gemini-4-neon-medium"}`)
	_ = w.Close()
	os.Stdin = r
	defer func() {
		os.Stdin = origIn
		_ = r.Close()
	}()

	code, runErr, out := captureStdout(t, func() (int, error) {
		return run([]string{"hook", "antigravity"})
	})
	if runErr != nil || code != 0 || !strings.Contains(out, `"user_markdown"`) || !strings.Contains(out, `"systemMessage":""`) || !strings.Contains(out, "gemini-4-neon-medium") {
		t.Fatalf("hook antigravity failed: code=%d err=%v out=%q", code, runErr, out)
	}
}

func TestTraceAnalyzeHTMLRedactsSourcePath(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("QAUNXI_STATE_DIR", fakeHome)
	t.Setenv("QAUNXI_PLAYBOOK", "")
	t.Setenv("QAUNXI_HOOK_STATE", "")

	traceDir := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-redact", ".system_generated", "logs")
	if err := os.MkdirAll(traceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	trPath := filepath.Join(traceDir, "transcript.jsonl")
	line := `{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nCheck ` + fakeHome + `/app\n</USER_REQUEST>"}` + "\n"
	if err := os.WriteFile(trPath, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	outHTML := filepath.Join(fakeHome, "audit.html")
	code, err, _ := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "analyze", trPath, "--format", "html", "--out", outHTML, "--redact-paths"})
	})
	if err != nil || code != 0 {
		t.Fatalf("trace analyze html failed: code=%d err=%v", code, err)
	}
	b, err := os.ReadFile(outHTML)
	if err != nil {
		t.Fatal(err)
	}
	html := string(b)
	if strings.Contains(html, fakeHome) {
		t.Fatalf("HTML leaked unredacted home path %q", fakeHome)
	}
	if !strings.Contains(html, "~/") {
		t.Fatalf("expected redacted ~/ path in HTML")
	}
}

func TestTraceCompareOrchestratorAndScratchExclusion(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("QAUNXI_STATE_DIR", dir)
	t.Setenv("QAUNXI_PLAYBOOK", "")
	t.Setenv("QAUNXI_HOOK_STATE", "")

	sessDir := filepath.Join(dir, "brain", "conv-orch", ".system_generated", "logs")
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	trPath := filepath.Join(sessDir, "transcript.jsonl")
	lines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nRun demo script\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"planning","content":"Handing off"}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-helium-high","output_tokens":500,"tool_calls":[{"name":"edit_file","args":{"Path":"/home/alice/.gemini/antigravity-cli/brain/demo/scratch/record_demo.py"}}]}`,
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-helium-high","output_tokens":500,"tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":4,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"reviewing","content":"Done — scratch script verified cleanly."}`,
	}
	if err := os.WriteFile(trPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	code, err, out := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "analyze", trPath, "--format", "json"})
	})
	if err != nil || code != 0 {
		t.Fatalf("analyze failed: code=%d err=%v out=%q", code, err, out)
	}
	if strings.Contains(out, "undocumented-behavior-change") {
		t.Fatalf("expected scratch path to be excluded from undocumented-behavior-change, got %s", out)
	}
	if !strings.Contains(out, "orchestrator(gemini-4-neon-high+gemini-helium-high)") {
		t.Fatalf("expected orchestrator primary_model in analyze output, got %s", out)
	}

	code, err, cmpOut := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "compare", "--provider", "antigravity", "--dir", filepath.Join(dir, "brain")})
	})
	if err != nil || code != 0 {
		t.Fatalf("compare failed: code=%d err=%v out=%q", code, err, cmpOut)
	}
	if !strings.Contains(cmpOut, "orchestrator(gemini-4-neon-high+gemini-helium-high)") {
		t.Fatalf("expected orchestrator bucket in compare output, got %s", cmpOut)
	}
}
