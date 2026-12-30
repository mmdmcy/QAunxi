package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

func writeHealthTranscript(t *testing.T, brainDir, convID string, lines []string, modTime time.Time) string {
	t.Helper()
	sessDir := filepath.Join(brainDir, convID, ".system_generated", "logs")
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(sessDir, "transcript.jsonl")
	if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, modTime, modTime); err != nil {
		t.Fatal(err)
	}
	return p
}

func cleanSessionLines(maxCtx int) []string {
	return []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":` + itoa(maxCtx-5000) + `,"thinking":"planning edit carefully","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":` + itoa(maxCtx-5000) + `,"thinking":"running tests","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":` + itoa(maxCtx-5000) + `,"thinking":"tests passed","content":"Done — tests pass."}`,
	}
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestTraceHealthCleanIgnoresSubagentAndOver200k(t *testing.T) {
	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	storePath := filepath.Join(dir, "playbook.json")
	now := time.Now()

	if err := playbook.Save(storePath, playbook.Store{
		Version: 1,
		Cases: []playbook.Case{
			{ID: "stay-under-200k", Kind: "failure", Title: "Stay under 200k", MetricRule: "max_context_tokens<=200000"},
			{ID: "no-cache-spikes", Kind: "failure", Title: "No cache spikes", DetectorID: "cache-invalidation-spike"},
			{ID: "custom-ctx-cap", Kind: "failure", Title: "Custom cap", MetricRule: "max_context_tokens<=180000"},
			{ID: "no-verification-theater", Kind: "failure", Title: "Verify before done", DetectorID: "verification-theater"},
			{ID: "no-compaction", Kind: "failure", Title: "No compaction", DetectorID: "compaction-amnesia"},
			{ID: "no-negative-inversion", Kind: "failure", Title: "No negative inversion", DetectorID: "negative-constraint-violation"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Clean interactive session over 200k (must not trigger any alert).
	writeHealthTranscript(t, brainDir, "clean001-aaaa-bbbb", cleanSessionLines(250000), now.Add(-1*time.Hour))

	// Tiny smoke session (<3 assistant steps) that would otherwise fail.
	writeHealthTranscript(t, brainDir, "smoke001-aaaa-bbbb", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":150000,"cache_read_tokens":50000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":5000,"content":"Done!"}`,
	}, now.Add(-30*time.Minute))

	// Subagent transcript with compaction and low health (must be skipped).
	writeHealthTranscript(t, brainDir, "subag001-aaaa-bbbb", []string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"Subagent task"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":100000,"cache_read_tokens":100000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":10000,"content":"Done!"}`,
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":10000,"content":"Still done!"}`,
	}, now.Add(-20*time.Minute))

	// Old session outside --since 24h (must be skipped).
	writeHealthTranscript(t, brainDir, "old00001-aaaa-bbbb", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nOld\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":100000,"cache_read_tokens":100000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":10000,"content":"Done!"}`,
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":10000,"content":"Done!"}`,
	}, now.Add(-48*time.Hour))

	// Clean interactive session with a quoted Stop-gate string in a subagent relay (must not count).
	relayLines := append(cleanSessionLines(80000),
		`{"step_index":5,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T00:00:00Z sender=abc content=saw qaunxi Stop gate: x\n</SYSTEM_MESSAGE>"}`,
		`{"step_index":6,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T00:00:01Z sender=abc content=saw qaunxi Stop gate: y\n</SYSTEM_MESSAGE>"}`,
		`{"step_index":7,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T00:00:02Z sender=abc content=saw qaunxi Stop gate: z\n</SYSTEM_MESSAGE>"}`,
	)
	writeHealthTranscript(t, brainDir, "clean002-aaaa-bbbb", relayLines, now.Add(-10*time.Minute))

	code, err, out := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "health", "--dir", brainDir, "--store", storePath, "--format", "json"})
	})
	if err != nil || code != 0 {
		t.Fatalf("health failed: code=%d err=%v out=%q", code, err, out)
	}
	if !strings.Contains(out, `"findings": []`) {
		t.Fatalf("expected empty findings array JSON, got %s", out)
	}
	var hr HealthReport
	if err := json.Unmarshal([]byte(out), &hr); err != nil {
		t.Fatalf("invalid json: %v\n%s", err, out)
	}
	if hr.SchemaVersion != "qaunxi.health.v1" || !hr.Healthy || hr.SessionsChecked != 2 || len(hr.Findings) != 0 {
		t.Fatalf("unexpected clean report: %+v", hr)
	}
}

func TestTraceHealthFindingsAndLowHealthCluster(t *testing.T) {
	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	storePath := filepath.Join(dir, "playbook.json")
	now := time.Now()

	if err := playbook.Save(storePath, playbook.Store{
		Version: 1,
		Cases: []playbook.Case{
			{ID: "stay-under-200k", Kind: "failure", Title: "Stay under 200k", MetricRule: "max_context_tokens<=200000"},
			{ID: "no-verification-theater", Kind: "failure", Title: "Verify before done", DetectorID: "verification-theater"},
			{ID: "no-compaction", Kind: "failure", Title: "No compaction", DetectorID: "compaction-amnesia"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Session 1: compaction + 3 Stop-gate blocks + verification-theater + low health (<50).
	writeHealthTranscript(t, brainDir, "bad00001-1111-2222", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":100000,"cache_read_tokens":120000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/b.go"}}]}`,
		`{"step_index":3,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\nStop hook blocked termination: qaunxi Stop gate: verification-theater (step 2)\n</SYSTEM_MESSAGE>"}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"content":"Done — fixed everything!"}`,
		`{"step_index":5,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\nStop hook blocked termination: qaunxi Stop gate: verification-theater (step 4)\n</SYSTEM_MESSAGE>"}`,
		`{"step_index":6,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"content":"All fixed now!"}`,
		`{"step_index":7,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\nStop hook blocked termination: qaunxi Stop gate: verification-theater (step 6)\n</SYSTEM_MESSAGE>"}`,
		`{"step_index":8,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"content":"Done!"}`,
		`{"step_index":9,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nNo, that's still broken and wrong!\n</USER_REQUEST>"}`,
		`{"step_index":10,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":11,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":12,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":13,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":14,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":15,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":16,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":17,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":18,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":19,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":20,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":21,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"content":"Done — fixed!"}`,
	}, now.Add(-1*time.Minute))

	// Session 2: verification-theater + low health (<50) + compaction.
	writeHealthTranscript(t, brainDir, "bad00002-1111-2222", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug two\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":100000,"cache_read_tokens":120000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/c.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/c.go"}}]}`,
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/c.go"}}]}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/c.go"}}]}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"read_file","args":{"Path":"/workspace/c.go"}}]}`,
		`{"step_index":6,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":7,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":8,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":9,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":10,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":11,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":12,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"false"}}]}`,
		`{"step_index":13,"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Command exited with code 1."}`,
		`{"step_index":14,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"content":"Done — fixed!"}`,
		`{"step_index":15,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nStill wrong and broken!\n</USER_REQUEST>"}`,
		`{"step_index":16,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":15000,"content":"All fixed now!"}`,
	}, now.Add(-2*time.Minute))

	code, err, out := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "health", "--dir", brainDir, "--store", storePath, "--format", "json"})
	})
	if err != nil || code != 0 {
		t.Fatalf("health failed: code=%d err=%v out=%q", code, err, out)
	}
	var hr HealthReport
	if err := json.Unmarshal([]byte(out), &hr); err != nil {
		t.Fatalf("invalid json: %v\n%s", err, out)
	}
	if !hr.Healthy || hr.SessionsChecked != 2 {
		t.Fatalf("unexpected report header: %+v", hr)
	}

	byKey := map[string]HealthFinding{}
	for _, f := range hr.Findings {
		if f.Code == "" || f.Severity != "warn" || f.Subject == "" || f.Title == "" || f.Detail == "" || f.Fix == "" {
			t.Fatalf("incomplete finding: %+v", f)
		}
		byKey[f.Code+":"+f.Subject] = f
	}

	for _, want := range []struct {
		key string
		fix string
	}{
		{"compaction-amnesia:bad00001", "qaunxi trace analyze bad00001"},
		{"repeated-stop-blocks:bad00001", "qaunxi trace analyze bad00001"},
		{"low-health-cluster:bad00001", "qaunxi trace analyze bad00001"},
		{"playbook-regression:no-verification-theater", "qaunxi trace verify --provider all --limit 10"},
		{"playbook-regression:no-compaction", "qaunxi trace verify --provider all --limit 10"},
	} {
		f, ok := byKey[want.key]
		if !ok {
			t.Fatalf("missing finding %q in %+v", want.key, hr.Findings)
		}
		if f.Fix != want.fix {
			t.Fatalf("finding %q fix=%q want %q", want.key, f.Fix, want.fix)
		}
	}
	if len(hr.Findings) != 5 {
		t.Fatalf("expected exactly 5 findings, got %d: %+v", len(hr.Findings), hr.Findings)
	}
}

func TestTraceHealthInvalidFlagsAndTextOutput(t *testing.T) {
	dir := t.TempDir()
	code, _, _ := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "health", "--since", "bogus", "--dir", dir})
	})
	if code != 2 {
		t.Fatalf("expected exit 2 for bad --since, got %d", code)
	}
	code, _, out := captureStdout(t, func() (int, error) {
		return run([]string{"trace", "health", "--dir", dir, "--store", filepath.Join(dir, "missing.json")})
	})
	if code != 0 || !strings.Contains(out, "0 interactive session(s) in last 24h, 0 finding(s)") {
		t.Fatalf("unexpected text output: code=%d out=%q", code, out)
	}
}

func TestCodexStopFeedback(t *testing.T) {
	p := filepath.Join(t.TempDir(), "rollout.jsonl")
	input := `{"type":"response_item","payload":{"type":"message","role":"user","content":"Run tests"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":"<hook_prompt hook_run_id=\"stop:1\">QAunxi reviewed this session before the stop</hook_prompt>"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":"<hook_prompt hook_run_id=\"stop:2\">Another hook</hook_prompt>"}}`
	if err := os.WriteFile(p, []byte(input), 0600); err != nil {
		t.Fatal(err)
	}
	tr, err := trace.ParseCodex(p, trace.ParseOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if countStopGateBlocks(tr) != 1 || tr.Steps[1].Source != "system" || tr.Steps[0].Source != "user" {
		t.Fatal("incorrect Stop feedback classification")
	}
}

func TestIsStopGateBlockStepRejectsQuotedText(t *testing.T) {
	cases := []struct {
		name string
		step trace.Step
		want bool
	}{
		{
			name: "real wrapped antigravity stop block",
			step: trace.Step{Source: "system", Text: "<SYSTEM_MESSAGE>\nStop hook blocked termination: qaunxi Stop gate: verification-theater (step 2)\n</SYSTEM_MESSAGE>"},
			want: true,
		},
		{
			name: "real plain stop gate",
			step: trace.Step{Source: "system", Text: "qaunxi Stop gate: verification-theater (step 2)"},
			want: true,
		},
		{
			name: "inter-agent relay quoting full block prefix",
			step: trace.Step{Source: "system", Text: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T00:00:00Z sender=abc content=Stop hook blocked termination: qaunxi Stop gate: foo\n</SYSTEM_MESSAGE>"},
			want: false,
		},
		{
			name: "background task output quoting stop gate",
			step: trace.Step{Source: "system", Text: `<SYSTEM_MESSAGE>Task id "conv/t1" finished with result: saw "qaunxi Stop gate: foo" in logs</SYSTEM_MESSAGE>`},
			want: false,
		},
		{
			name: "quoted markdown line in system note",
			step: trace.Step{Source: "system", Text: "<SYSTEM_MESSAGE>\n> qaunxi Stop gate: verification-theater\n</SYSTEM_MESSAGE>"},
			want: false,
		},
		{
			name: "assistant step never counts",
			step: trace.Step{Source: "assistant", Text: "Stop hook blocked termination: qaunxi Stop gate: foo"},
			want: false,
		},
	}
	for _, tc := range cases {
		if got := isStopGateBlockStep(tc.step); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}
