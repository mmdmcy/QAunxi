package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"qaunxi/internal/playbook"
)

func assertUserOnlyNotice(t *testing.T, raw []byte, wantSubstr string) {
	t.Helper()
	var payload struct {
		InjectSteps []struct {
			SystemMessage *struct {
				SystemMessage string            `json:"systemMessage"`
				Metadata      map[string]string `json:"metadata"`
			} `json:"systemMessage"`
			ErrorMessage any `json:"errorMessage"`
		} `json:"injectSteps"`
		TerminationBehavior string `json:"terminationBehavior"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("invalid json %s: %v", raw, err)
	}
	if payload.TerminationBehavior != "" {
		t.Fatalf("expected non-blocking output, got terminationBehavior=%q in %s", payload.TerminationBehavior, raw)
	}
	if len(payload.InjectSteps) != 1 || payload.InjectSteps[0].SystemMessage == nil || payload.InjectSteps[0].ErrorMessage != nil {
		t.Fatalf("expected single user-only systemMessage step, got %s", raw)
	}
	sm := payload.InjectSteps[0].SystemMessage
	if sm.SystemMessage != "" {
		t.Fatalf("expected empty model-visible systemMessage, got %q", sm.SystemMessage)
	}
	md := sm.Metadata["user_markdown"]
	if !strings.Contains(md, wantSubstr) {
		t.Fatalf("expected user_markdown containing %q, got %q", wantSubstr, md)
	}
}

func TestHandleAntigravitySessionStart(t *testing.T) {
	out, err := HandleAntigravity(strings.NewReader(`{"hookEventName":"SessionStart","modelName":"gemini-4-neon-medium"}`), "", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	assertUserOnlyNotice(t, out, "gemini-4-neon-medium")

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
	if string(out) != `{"decision":"allow"}` {
		t.Fatalf("expected Stop to allow without injecting context notice, got %s", out)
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

func TestHandleAntigravityPerStepMarkerRearmingAndActiveGating(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "playbook.json")
	stateDir := filepath.Join(dir, "state")
	if _, err := playbook.Pin(storePath, playbook.Case{
		ID: "no-vt", Kind: "failure", DetectorID: "verification-theater", Title: "Verify before done",
	}); err != nil {
		t.Fatal(err)
	}
	trPath := filepath.Join(dir, "rearm.jsonl")
	payload := `{"hookEventName":"Stop","conversationId":"conv-rearm","rootConversationId":"conv-rearm","transcriptPath":"` + trPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`

	// Turn 1: violation at step 2.
	turn1 := []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done — fixed turn 1 without tests!"}`,
	}
	if err := os.WriteFile(trPath, []byte(strings.Join(turn1, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out1, _ := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if !strings.Contains(string(out1), `"continue"`) || !strings.Contains(string(out1), "step 2") {
		t.Fatalf("expected continue on step 2, got %s", out1)
	}
	// Retry same step 2 -> allowed (marker anchored on edit step 1).
	out2, _ := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if !strings.Contains(string(out2), `"allow"`) {
		t.Fatalf("expected allow on retry of step 2, got %s", out2)
	}

	// Repeating a completion claim at step 3 WITHOUT a new edit must STILL allow (dedupe by edit step).
	repeatClaim := append(append([]string{}, turn1...),
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"still done","content":"Done — still fixed!"}`,
	)
	if err := os.WriteFile(trPath, []byte(strings.Join(repeatClaim, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	outRepeat, _ := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if !strings.Contains(string(outRepeat), `"allow"`) {
		t.Fatalf("expected allow on repeated claim without new edit, got %s", outRepeat)
	}

	// Turn 2: new edit at step 6 and new violation at step 7 -> MUST re-arm and block once.
	turn2 := append(append([]string{}, turn1...),
		`{"step_index":3,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix another\n</USER_REQUEST>"}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":5,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":6,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/b.go"}}]}`,
		`{"step_index":7,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done — fixed turn 2 without tests!"}`,
	)
	if err := os.WriteFile(trPath, []byte(strings.Join(turn2, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out3, _ := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if !strings.Contains(string(out3), `"continue"`) || !strings.Contains(string(out3), "step 7") {
		t.Fatalf("expected re-armed continue on step 7, got %s", out3)
	}
	out4, _ := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if !strings.Contains(string(out4), `"allow"`) {
		t.Fatalf("expected allow on retry of step 7, got %s", out4)
	}

	// Turn 3: run passing verify command after step 6 -> must ALLOW even though step 2 and 7 existed in history.
	turn3 := append(append([]string{}, turn2...),
		`{"step_index":8,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"verify","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":9,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":10,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done — all tests pass now!"}`,
	)
	if err := os.WriteFile(trPath, []byte(strings.Join(turn3, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out5, _ := HandleAntigravity(strings.NewReader(payload), storePath, stateDir)
	if !strings.Contains(string(out5), `"allow"`) {
		t.Fatalf("expected allow after clean verification on turn 3, got %s", out5)
	}
}

func TestHandleAntigravitySteppedContextGuard(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "pb.json")
	stateDir := filepath.Join(dir, "state")

	// Stop never blocks or injects context warnings at 185k, 265k, 345k, or 350k.
	gradPath := filepath.Join(dir, "grad.jsonl")
	gradPayload := `{"hookEventName":"Stop","conversationId":"conv-grad","rootConversationId":"conv-grad","transcriptPath":"` + gradPath + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	writeCtx := func(p string, cache int) {
		lines := []string{
			`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nAudit\n</USER_REQUEST>"}`,
			`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":` + jsonNum(cache) + `,"thinking":"ok","content":"Summary complete."}`,
		}
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	for _, cache := range []int{180000, 260000, 340000, 345000} {
		writeCtx(gradPath, cache)
		out, err := HandleAntigravity(strings.NewReader(gradPayload), storePath, stateDir)
		if err != nil || string(out) != `{"decision":"allow"}` {
			t.Fatalf("expected allow at cache=%d, got %s (err=%v)", cache, out, err)
		}
	}
}

func TestHandleAntigravityStopAsyncVerification(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "playbook.json")
	stateDir := filepath.Join(dir, "state")
	if _, err := playbook.Pin(storePath, playbook.Case{
		ID: "no-vt-async", Kind: "failure", DetectorID: "verification-theater", Title: "Verify before done",
	}); err != nil {
		t.Fatal(err)
	}

	writeTrace := func(name string, lines []string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stopReq := func(conv, path string) string {
		return `{"hookEventName":"Stop","conversationId":"` + conv + `","rootConversationId":"` + conv + `","transcriptPath":"` + path + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	}

	// Passing async verification must allow Stop.
	passPath := writeTrace("async-pass.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Tool is running as a background task with task id: task-1"}`,
		`{"step_index":4,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"Task id \"conv/task-1\" finished with result: ok pkg Command exited with code 0."}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done — all tests pass!"}`,
	})
	outPass, err := HandleAntigravity(strings.NewReader(stopReq("conv-async-pass", passPath)), storePath, stateDir)
	if err != nil || !strings.Contains(string(outPass), `"allow"`) {
		t.Fatalf("expected allow after passing async verification, got %s (err=%v)", outPass, err)
	}

	// Failing async verification must block Stop with verification-theater.
	failPath := writeTrace("async-fail.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Tool is running as a background task with task id: task-1"}`,
		`{"step_index":4,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"Task id \"conv/task-1\" finished with result: FAIL Command exited with code 1."}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done — all tests pass!"}`,
	})
	outFail, err := HandleAntigravity(strings.NewReader(stopReq("conv-async-fail", failPath)), storePath, stateDir)
	if err != nil || !strings.Contains(string(outFail), `"continue"`) || !strings.Contains(string(outFail), "verification-theater") {
		t.Fatalf("expected continue on failing async verification, got %s (err=%v)", outFail, err)
	}

	// Stale async verification from an earlier edit must block Stop.
	stalePath := writeTrace("async-stale.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Tool is running as a background task with task id: task-1"}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit2","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/b.go"}}]}`,
		`{"step_index":6,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"Task id \"conv/task-1\" finished with result: ok pkg Command exited with code 0."}`,
		`{"step_index":7,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done — all tests pass!"}`,
	})
	outStale, err := HandleAntigravity(strings.NewReader(stopReq("conv-async-stale", stalePath)), storePath, stateDir)
	if err != nil || !strings.Contains(string(outStale), `"continue"`) || !strings.Contains(string(outStale), "verification-theater") {
		t.Fatalf("expected continue on stale async verification, got %s (err=%v)", outStale, err)
	}
}

func TestHandleAntigravityStopChainedEchoAndShortDone(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "playbook.json")
	stateDir := filepath.Join(dir, "state")
	if _, err := playbook.Pin(storePath, playbook.Case{
		ID: "no-vt-echo", Kind: "failure", DetectorID: "verification-theater", Title: "Verify before done",
	}); err != nil {
		t.Fatal(err)
	}

	writeTrace := func(name string, lines []string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stopReq := func(conv, path string) string {
		return `{"hookEventName":"Stop","conversationId":"` + conv + `","rootConversationId":"` + conv + `","transcriptPath":"` + path + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	}

	// Chained echo + go test ./... must allow Stop.
	chainPath := writeTrace("echo-chain.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"test","tool_calls":[{"name":"run_command","args":{"CommandLine":"echo \"=== check ===\" && go test ./..."}}]}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done!"}`,
	})
	outChain, err := HandleAntigravity(strings.NewReader(stopReq("conv-echo-chain", chainPath)), storePath, stateDir)
	if err != nil || !strings.Contains(string(outChain), `"allow"`) {
		t.Fatalf("expected allow after chained echo && go test, got %s (err=%v)", outChain, err)
	}

	// Bare "Done!" after unverified edit must trigger verification-theater.
	barePath := writeTrace("bare-done.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix bug\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"edit","tool_calls":[{"name":"edit_file","args":{"Path":"/workspace/a.go"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","thinking":"done","content":"Done!"}`,
	})
	outBare, err := HandleAntigravity(strings.NewReader(stopReq("conv-bare-done", barePath)), storePath, stateDir)
	if err != nil || !strings.Contains(string(outBare), `"continue"`) || !strings.Contains(string(outBare), "verification-theater") {
		t.Fatalf("expected continue with verification-theater on bare Done!, got %s (err=%v)", outBare, err)
	}
}

func TestHandleAntigravityCostAndContextGuards(t *testing.T) {
	dir := t.TempDir()
	storePath := filepath.Join(dir, "pb.json")
	stateDir := filepath.Join(dir, "state")

	writeTrace := func(name string, lines []string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stopReq := func(conv, path string) string {
		return `{"hookEventName":"Stop","conversationId":"` + conv + `","rootConversationId":"` + conv + `","transcriptPath":"` + path + `","terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}`
	}

	// Stop never blocks or injects context or cost notices into the model.
	ctxPath := writeTrace("ctx-cost.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nAudit\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":185000,"output_tokens":500,"thinking":"done","content":"Summary complete."}`,
	})
	outCtx, err := HandleAntigravity(strings.NewReader(stopReq("conv-ctx-cost", ctxPath)), storePath, stateDir)
	if err != nil || string(outCtx) != `{"decision":"allow"}` {
		t.Fatalf("expected allow on high-context stop, got %s (err=%v)", outCtx, err)
	}

	// Repeated cold-prefill spikes also allow on Stop.
	spikePath := writeTrace("spike.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nWork\n</USER_REQUEST>"}`,
		`{"step_index":1,"created_at":"2026-12-25T10:00:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":12000,"cache_read_tokens":100000,"output_tokens":500,"thinking":"a"}`,
		`{"step_index":2,"created_at":"2026-12-25T10:01:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-helium-high","input_tokens":110000,"cache_read_tokens":10000,"output_tokens":500,"thinking":"b"}`,
		`{"step_index":3,"created_at":"2026-12-25T10:02:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":115000,"cache_read_tokens":10000,"output_tokens":500,"thinking":"c"}`,
		`{"step_index":4,"created_at":"2026-12-25T12:00:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":120000,"cache_read_tokens":10000,"output_tokens":500,"thinking":"d","content":"Ready."}`,
	})
	outSpike, err := HandleAntigravity(strings.NewReader(stopReq("conv-spike", spikePath)), storePath, stateDir)
	if err != nil || string(outSpike) != `{"decision":"allow"}` {
		t.Fatalf("expected allow on spike stop, got %s (err=%v)", outSpike, err)
	}

	// Clean low-cost session allows.
	cleanPath := writeTrace("clean-cost.jsonl", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nQuick\n</USER_REQUEST>"}`,
		`{"step_index":1,"created_at":"2026-12-25T10:00:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":20000,"output_tokens":300,"thinking":"ok","content":"All clear."}`,
	})
	outClean, err := HandleAntigravity(strings.NewReader(stopReq("conv-clean-cost", cleanPath)), storePath, stateDir)
	if err != nil || !strings.Contains(string(outClean), `"allow"`) {
		t.Fatalf("expected allow on clean low-cost session, got %s (err=%v)", outClean, err)
	}
}

func TestHandleAntigravityPreInvocationGuards(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "state")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

	writeTrace := func(name string, lines []string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// 1. Idle >=15m on >=200k session emits a one-shot user-only notice (never blocks, invisible to model).
	idlePath := writeTrace("idle220k.jsonl", []string{
		`{"step_index":0,"created_at":"2026-12-25T11:30:00Z","source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nWork\n</USER_REQUEST>"}`,
		`{"step_index":1,"created_at":"2026-12-25T11:35:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":20000,"cache_read_tokens":200000,"output_tokens":300,"thinking":"ok"}`,
	})
	idleIn := AntigravityInput{
		HookEventName:      "PreInvocation",
		ConversationID:     "conv-idle",
		RootConversationID: "conv-idle",
		TranscriptPath:     idlePath,
		InvocationNum:      0,
	}
	out1, err := handleAGYPreInvocationAt(idleIn, stateDir, now)
	if err != nil {
		t.Fatal(err)
	}
	assertUserOnlyNotice(t, out1, "cold prefill")
	out2, err := handleAGYPreInvocationAt(idleIn, stateDir, now)
	if err != nil || string(out2) != "{}" {
		t.Fatalf("expected silent repeat on idle 220k, got %s (err=%v)", out2, err)
	}

	// 2. Active/hot 260k new turn emits one-shot user-only notice (never blocks, invisible to model).
	fatPath := writeTrace("hot260k.jsonl", []string{
		`{"step_index":0,"created_at":"2026-12-25T11:58:00Z","source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nWork\n</USER_REQUEST>"}`,
		`{"step_index":1,"created_at":"2026-12-25T11:59:30Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":20000,"cache_read_tokens":240000,"output_tokens":300,"thinking":"ok"}`,
	})
	fatIn := AntigravityInput{
		HookEventName:      "PreInvocation",
		ConversationID:     "conv-hot-260k",
		RootConversationID: "conv-hot-260k",
		TranscriptPath:     fatPath,
		InvocationNum:      0,
	}
	outFat1, err := handleAGYPreInvocationAt(fatIn, stateDir, now)
	if err != nil {
		t.Fatal(err)
	}
	assertUserOnlyNotice(t, outFat1, "past 180k")
	outFat2, err := handleAGYPreInvocationAt(fatIn, stateDir, now)
	if err != nil || string(outFat2) != "{}" {
		t.Fatalf("expected silent repeat after hot 260k notice, got %s (err=%v)", outFat2, err)
	}

	// 2b. Near-compaction >=400k active new turn emits one-shot user-only notice per session (never blocks).
	nearPath := writeTrace("near410k.jsonl", []string{
		`{"step_index":0,"created_at":"2026-12-25T11:58:00Z","source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nWork\n</USER_REQUEST>"}`,
		`{"step_index":1,"created_at":"2026-12-25T11:59:30Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":20000,"cache_read_tokens":390000,"output_tokens":300,"thinking":"ok"}`,
	})
	nearIn := AntigravityInput{
		HookEventName:      "PreInvocation",
		ConversationID:     "conv-near-410k",
		RootConversationID: "conv-near-410k",
		TranscriptPath:     nearPath,
		InvocationNum:      0,
	}
	outNear1, err := handleAGYPreInvocationAt(nearIn, stateDir, now)
	if err != nil {
		t.Fatal(err)
	}
	assertUserOnlyNotice(t, outNear1, "nearing auto-compaction")
	outNear2, err := handleAGYPreInvocationAt(nearIn, stateDir, now)
	if err != nil || string(outNear2) != "{}" {
		t.Fatalf("expected silent repeat on near-compaction 410k, got %s (err=%v)", outNear2, err)
	}
	// Advancing step_index past 400k does not re-emit the session-scoped near-compaction notice.
	nearPath2 := writeTrace("near420k.jsonl", []string{
		`{"step_index":0,"created_at":"2026-12-25T11:58:00Z","source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nWork\n</USER_REQUEST>"}`,
		`{"step_index":5,"created_at":"2026-12-25T11:59:30Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":20000,"cache_read_tokens":400000,"output_tokens":300,"thinking":"ok"}`,
	})
	nearIn2 := nearIn
	nearIn2.TranscriptPath = nearPath2
	outNear3, err := handleAGYPreInvocationAt(nearIn2, stateDir, now)
	if err != nil || string(outNear3) != "{}" {
		t.Fatalf("expected silent subsequent step >=400k, got %s (err=%v)", outNear3, err)
	}

	// 3. Mid-turn invocationNum > 0 is always silent; 170k fires user-only once at invocationNum == 0.
	nudgePath := writeTrace("nudge170k.jsonl", []string{
		`{"step_index":0,"created_at":"2026-12-25T11:58:00Z","source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nWork\n</USER_REQUEST>"}`,
		`{"step_index":1,"created_at":"2026-12-25T11:59:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":160000,"output_tokens":300,"thinking":"ok"}`,
	})
	nudgeMid := AntigravityInput{
		HookEventName:      "PreInvocation",
		ConversationID:     "conv-nudge",
		RootConversationID: "conv-nudge",
		TranscriptPath:     nudgePath,
		InvocationNum:      1,
	}
	outMid, err := handleAGYPreInvocationAt(nudgeMid, stateDir, now)
	if err != nil || string(outMid) != "{}" {
		t.Fatalf("expected silent mid-turn PreInvocation, got %s (err=%v)", outMid, err)
	}
	nudgeIn := nudgeMid
	nudgeIn.InvocationNum = 0
	outN1, err := handleAGYPreInvocationAt(nudgeIn, stateDir, now)
	if err != nil {
		t.Fatal(err)
	}
	assertUserOnlyNotice(t, outN1, "approaching 180k")
	outN2, err := handleAGYPreInvocationAt(nudgeIn, stateDir, now)
	if err != nil || string(outN2) != "{}" {
		t.Fatalf("expected silent repeat after 160k notice, got %s (err=%v)", outN2, err)
	}

	// 4. Subagent is skipped even on idle >=200k.
	subIn := idleIn
	subIn.ConversationID = "sub-1"
	outSub, err := handleAGYPreInvocationAt(subIn, stateDir, now)
	if err != nil || string(outSub) != "{}" {
		t.Fatalf("expected subagent skip, got %s (err=%v)", outSub, err)
	}

	// 5. Active <160k session is untouched.
	smallPath := writeTrace("small.jsonl", []string{
		`{"step_index":0,"created_at":"2026-12-25T11:59:00Z","source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":40000,"output_tokens":300,"thinking":"ok"}`,
	})
	smallIn := AntigravityInput{
		HookEventName:      "PreInvocation",
		ConversationID:     "conv-small",
		RootConversationID: "conv-small",
		TranscriptPath:     smallPath,
		InvocationNum:      0,
	}
	outSmall, err := handleAGYPreInvocationAt(smallIn, stateDir, now)
	if err != nil || string(outSmall) != "{}" {
		t.Fatalf("expected empty output on small active session, got %s (err=%v)", outSmall, err)
	}
}

func TestHandleAntigravityPostToolUseTrim(t *testing.T) {
	dir := t.TempDir()
	artDir := filepath.Join(dir, "art")
	stateDir := filepath.Join(dir, "state")

	headMarker := "Command exited with code 0.\nHEAD_MARKER\n"
	tailMarker := "\nTAIL_SUMMARY_OK"
	big := headMarker + strings.Repeat("middle line content é\n", 1200) + tailMarker

	in := AntigravityInput{
		HookEventName:         "PostToolUse",
		ConversationID:        "conv-trim",
		RootConversationID:    "conv-trim",
		ArtifactDirectoryPath: artDir,
		StepIdx:               7,
		Result:                big,
	}
	out, err := HandleAntigravity(mustJSONReader(t, in), "", stateDir)
	if err != nil {
		t.Fatal(err)
	}
	var res map[string]string
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("invalid json %s: %v", out, err)
	}
	trimmed := res["overwriteResult"]
	if trimmed == "" || len(trimmed) >= len(big) {
		t.Fatalf("expected trimmed overwriteResult shorter than %d, got %d", len(big), len(trimmed))
	}
	if !strings.Contains(trimmed, "HEAD_MARKER") || !strings.Contains(trimmed, "TAIL_SUMMARY_OK") || !strings.Contains(trimmed, "qaunxi trimmed") {
		t.Fatalf("trimmed output missing head/tail/notice: %q", trimmed[:200])
	}
	savedPath := filepath.Join(artDir, "scratch", "tool-step-7.txt")
	saved, err := os.ReadFile(savedPath)
	if err != nil || string(saved) != big {
		t.Fatalf("expected full raw output saved at %s (err=%v)", savedPath, err)
	}

	// Subagent output is never trimmed.
	sub := in
	sub.ConversationID = "sub-child"
	outSub, err := HandleAntigravity(mustJSONReader(t, sub), "", stateDir)
	if err != nil || string(outSub) != "{}" {
		t.Fatalf("expected subagent output untouched, got %s (err=%v)", outSub, err)
	}

	// Small output is never trimmed.
	small := in
	small.Result = "Command exited with code 0.\nshort output\n"
	outSmall, err := HandleAntigravity(mustJSONReader(t, small), "", stateDir)
	if err != nil || string(outSmall) != "{}" {
		t.Fatalf("expected small output untouched, got %s (err=%v)", outSmall, err)
	}

	// Skill/rule reads are never trimmed.
	skillRead := in
	skillRead.ToolCall = &struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	}{
		Name: "read_file",
		Args: map[string]any{"Path": "/workspace/.gemini/config/skills/way-of-working/SKILL.md"},
	}
	outSkill, err := HandleAntigravity(mustJSONReader(t, skillRead), "", stateDir)
	if err != nil || string(outSkill) != "{}" {
		t.Fatalf("expected skill read untouched, got %s (err=%v)", outSkill, err)
	}

	// Agent profile reads under /agents/ are never trimmed.
	agentRead := in
	agentRead.ToolCall = &struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	}{
		Name: "read_file",
		Args: map[string]any{"Path": "/workspace/notes/agents/profile.md"},
	}
	outAgent, err := HandleAntigravity(mustJSONReader(t, agentRead), "", stateDir)
	if err != nil || string(outAgent) != "{}" {
		t.Fatalf("expected /agents/*.md read untouched, got %s (err=%v)", outAgent, err)
	}

	// Reads matching QAUNXI_TRIM_EXEMPT are never trimmed.
	t.Setenv("QAUNXI_TRIM_EXEMPT", "profile.md, ,handbook.md")
	exemptRead := in
	exemptRead.ToolCall = &struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	}{
		Name: "read_file",
		Args: map[string]any{"Path": "/workspace/docs/HANDBOOK.MD"},
	}
	outExempt, err := HandleAntigravity(mustJSONReader(t, exemptRead), "", stateDir)
	if err != nil || string(outExempt) != "{}" {
		t.Fatalf("expected QAUNXI_TRIM_EXEMPT read untouched, got %s (err=%v)", outExempt, err)
	}

	// Non-instruction large file read is still trimmed.
	logRead := in
	logRead.ToolCall = &struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	}{
		Name: "read_file",
		Args: map[string]any{"Path": "/workspace/src/big.log"},
	}
	outLog, err := HandleAntigravity(mustJSONReader(t, logRead), "", stateDir)
	if err != nil || !strings.Contains(string(outLog), "overwriteResult") {
		t.Fatalf("expected large log read to be trimmed, got %s (err=%v)", outLog, err)
	}
}

func mustJSONReader(t *testing.T, v any) *strings.Reader {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return strings.NewReader(string(b))
}

func jsonNum(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
