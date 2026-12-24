package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"qaunxi/internal/playbook"
)

func TestHandleAntigravitySessionStart(t *testing.T) {
	out, err := HandleAntigravity(strings.NewReader(`{"hookEventName":"SessionStart","modelName":"gemini-4-neon-medium"}`), "", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), "injectSteps") || !strings.Contains(string(out), "gemini-4-neon-medium") {
		t.Fatalf("expected low/medium warning, got %s", out)
	}

	out2, err := HandleAntigravity(strings.NewReader(`{"hookEventName":"SessionStart","modelName":"gemini-4-neon-high"}`), "", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if string(out2) != "{}" {
		t.Fatalf("expected empty object for high effort, got %s", out2)
	}
}

func TestHandleAntigravityStopGuardsAndLoopSafety(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "playbook.json")
	stateDir := filepath.Join(dir, "state")
	if _, err := playbook.Pin(storePath, playbook.Case{
		ID: "no-verification-theater", Kind: "failure", DetectorID: "verification-theater", Title: "Verify before done",
	}); err != nil {
		t.Fatal(err)
	}

	badPath := filepath.Join(dir, "bad.jsonl")
	badLines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10000,"tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":11000,"content":"Done — fixed everything!"}`,
	}
	if err := os.WriteFile(badPath, []byte(strings.Join(badLines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	payload := `{"hookEventName":"Stop","conversationId":"conv-bad-1","rootConversationId":"conv-bad-1","transcriptPath":"` + badPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	out, err := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if err != nil {
		t.Fatal(err)
	}
	var res map[string]string
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("invalid json %s: %v", out, err)
	}
	if res["decision"] != "continue" || !strings.Contains(res["reason"], "verification-theater") {
		t.Fatalf("expected continue on verification-theater, got %s", out)
	}

	// Second call on same session must allow (one-shot marker prevents loops).
	out2, err := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out2), `"allow"`) {
		t.Fatalf("expected allow on repeat stop, got %s", out2)
	}

	// continuationActive=true must always allow.
	contPayload := `{"hookEventName":"Stop","conversationId":"conv-bad-2","rootConversationId":"conv-bad-2","transcriptPath":"` + badPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":true}`
	out3, err := HandleAntigravity(strings.NewReader(contPayload), storePath, stateDir)
	if err != nil || !strings.Contains(string(out3), `"allow"`) {
		t.Fatalf("expected allow when continuationActive=true, got %s (err=%v)", out3, err)
	}

	// Clean session allows.
	goodPath := filepath.Join(dir, "good.jsonl")
	goodLines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10000,"thinking":"checking","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":11000,"thinking":"testing","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":12000,"thinking":"verified","content":"Done — tests pass."}`,
	}
	if err := os.WriteFile(goodPath, []byte(strings.Join(goodLines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	goodPayload := `{"hookEventName":"Stop","conversationId":"conv-good","rootConversationId":"conv-good","transcriptPath":"` + goodPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	out4, err := HandleAntigravity(strings.NewReader(goodPayload), storePath, stateDir)
	if err != nil || !strings.Contains(string(out4), `"allow"`) {
		t.Fatalf("expected allow on clean session, got %s (err=%v)", out4, err)
	}
}

func TestHandleAntigravityContextGuard(t *testing.T) {
	dir := t.TempDir()
	ctxPath := filepath.Join(dir, "big.jsonl")
	lines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nAudit repo\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":185000,"thinking":"done","content":"Summary complete."}`,
	}
	if err := os.WriteFile(ctxPath, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	payload := `{"hookEventName":"Stop","conversationId":"conv-big","rootConversationId":"conv-big","transcriptPath":"` + ctxPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	out, err := HandleAntigravity(strings.NewReader(payload), filepath.Join(dir, "pb.json"), filepath.Join(dir, "state"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"continue"`) || !strings.Contains(string(out), "180k rot zone") {
		t.Fatalf("expected context guard warning, got %s", out)
	}
}

func TestHandleGenericEventFilterAndCompaction(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "state")
	storePath := filepath.Join(dir, "pb.json")
	compactedPath := filepath.Join(dir, "compacted.jsonl")
	lines := []string{
		`{"type":"user","sessionId":"cl-1","message":{"role":"user","content":"Work"}}`,
		`{"type":"assistant","sessionId":"cl-1","message":{"model":"demo","usage":{"input_tokens":10000,"cache_read_input_tokens":140000,"output_tokens":100},"content":[{"type":"text","text":"step 1"}]}}`,
		`{"type":"assistant","sessionId":"cl-1","message":{"model":"demo","usage":{"input_tokens":10000,"cache_read_input_tokens":20000,"output_tokens":100},"content":[{"type":"text","text":"compacted"}]}}`,
	}
	if err := os.WriteFile(compactedPath, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Non-Stop event must return {} and NOT write the marker.
	startPayload := `{"hook_event_name":"SessionStart","session_id":"cl-1","transcript_path":"` + compactedPath + `"}`
	out1, err := HandleGeneric("claude", strings.NewReader(startPayload), storePath, stateDir)
	if err != nil || string(out1) != "{}" {
		t.Fatalf("expected {} on SessionStart, got %s (err=%v)", out1, err)
	}

	// Subsequent Stop event must still fire because compaction occurred even below 180k peak.
	stopPayload := `{"hook_event_name":"Stop","session_id":"cl-1","transcript_path":"` + compactedPath + `"}`
	out2, err := HandleGeneric("claude", strings.NewReader(stopPayload), storePath, stateDir)
	if err != nil || !strings.Contains(string(out2), "systemMessage") {
		t.Fatalf("expected Stop systemMessage on compacted session, got %s (err=%v)", out2, err)
	}
}

func TestHandleAntigravityStopUndocumentedChange(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "playbook.json")
	stateDir := filepath.Join(dir, "state")
	if _, err := playbook.Pin(storePath, playbook.Case{
		ID: "no-undoc", Kind: "failure", DetectorID: "undocumented-behavior-change", Title: "Check docs before done",
	}); err != nil {
		t.Fatal(err)
	}

	badPath := filepath.Join(dir, "undoc.jsonl")
	badLines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nUpdate CLI\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10000,"thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/app/cli.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":11000,"thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":12000,"thinking":"done","content":"Done — CLI updated and tests pass cleanly."}`,
	}
	if err := os.WriteFile(badPath, []byte(strings.Join(badLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	payload := `{"hookEventName":"Stop","conversationId":"conv-undoc","rootConversationId":"conv-undoc","transcriptPath":"` + badPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	out1, err := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if err != nil || !strings.Contains(string(out1), `"continue"`) || !strings.Contains(string(out1), "undocumented-behavior-change") {
		t.Fatalf("expected continue on undocumented-behavior-change, got %s (err=%v)", out1, err)
	}
	out2, err := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if err != nil || !strings.Contains(string(out2), `"allow"`) {
		t.Fatalf("expected allow on repeat stop (one-shot), got %s (err=%v)", out2, err)
	}

	goodPath := filepath.Join(dir, "docd.jsonl")
	goodLines := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nUpdate CLI\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10000,"thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/app/cli.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":10500,"thinking":"docs","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/app/README.md"}}]}`,
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":11000,"thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":4,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":12000,"thinking":"done","content":"Done — CLI and README updated, tests pass."}`,
	}
	if err := os.WriteFile(goodPath, []byte(strings.Join(goodLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	goodPayload := `{"hookEventName":"Stop","conversationId":"conv-docd","rootConversationId":"conv-docd","transcriptPath":"` + goodPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	out3, err := HandleAntigravity(strings.NewReader(goodPayload), storePath, stateDir)
	if err != nil || !strings.Contains(string(out3), `"allow"`) {
		t.Fatalf("expected allow when docs updated, got %s (err=%v)", out3, err)
	}
}
