package review

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestTranscriptCodexPTY(t *testing.T) {
	input := `{"timestamp":"2026-01-01T00:00:00Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","call_id":"a","arguments":"{\"cmd\":\"go test ./...\"}"}}
{"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":{"type":"function_call_output","call_id":"a","output":"Process running with session ID 12"}}
{"timestamp":"2026-01-01T00:00:02Z","type":"response_item","payload":{"type":"function_call","name":"write_stdin","call_id":"b","arguments":"{\"session_id\":12,\"chars\":\"\"}"}}
{"timestamp":"2026-01-01T00:00:03Z","type":"response_item","payload":{"type":"function_call_output","call_id":"b","output":"Process exited with code 0"}}`
	s, e := ParseTranscript(strings.NewReader(input), "codex", 20)
	if e != nil || len(s.Commands) != 1 || s.Commands[0].ExitCode == nil || *s.Commands[0].ExitCode != 0 || s.Commands[0].CompletedAt != "2026-01-01T00:00:03Z" {
		t.Fatalf("%+v %v", s.Commands, e)
	}
	if s.ToolCalls[0].OK == nil {
		t.Fatal("tool result lost after slice growth")
	}
}
func TestTranscriptClaude(t *testing.T) {
	input := `{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"content":[{"type":"tool_use","id":"x","name":"Bash","input":{"command":"false"}}]}}
{"type":"user","timestamp":"2026-01-01T00:00:01Z","message":{"content":[{"type":"tool_result","tool_use_id":"x","is_error":true,"content":"Exit code 1"}]}}`
	s, e := ParseTranscript(strings.NewReader(input), "claude", 10)
	if e != nil || len(s.Commands) != 1 || s.Commands[0].ExitCode == nil || *s.Commands[0].ExitCode != 1 {
		t.Fatalf("%+v %v", s.Commands, e)
	}
}
func TestRedact(t *testing.T) {
	if got := Redact("TOKEN=abc Bearer abcdefghijklmnop sk-abcdefghijklmnop"); strings.Contains(got, "abc") || strings.Contains(got, "sk-") {
		t.Fatal(got)
	}
}

func nestedLine(ts, kind, id string, value any) string {
	p := map[string]any{"type": kind, "call_id": id}
	if kind == "function_call" {
		p["name"] = "exec"
		p["arguments"] = value
	} else {
		p["output"] = value
	}
	b, _ := json.Marshal(map[string]any{"timestamp": ts, "type": "response_item", "payload": p})
	return string(b)
}
func nestedOutput(result string) []any {
	return []any{map[string]any{"type": "input_text", "text": "Script completed\nWall time 0.1 seconds\nOutput:\n"}, map[string]any{"type": "input_text", "text": result}}
}
func TestNestedExecPTY(t *testing.T) {
	lines := []string{nestedLine("2026-01-01T00:00:00Z", "function_call", "a", `text(await tools.exec_command({cmd: "go test ./...", workdir: '/tmp/project'}));`), nestedLine("2026-01-01T00:00:01Z", "function_call_output", "a", nestedOutput(`{"session_id":42,"output":"TOKEN=secretvalue"}`)), nestedLine("2026-01-01T00:00:02Z", "function_call", "b", `text(await tools.write_stdin({session_id: 42, chars: ""}));`), nestedLine("2026-01-01T00:00:03Z", "function_call_output", "b", nestedOutput(`{"exit_code":1,"output":"PASSWORD=secretvalue"}`))}
	s, e := ParseTranscript(strings.NewReader(strings.Join(lines, "\n")), "codex", 20)
	if e != nil || len(s.Commands) != 1 {
		t.Fatalf("commands %+v error %v", s.Commands, e)
	}
	c := s.Commands[0]
	if c.Command != "go test ./..." || c.Cwd != "/tmp/project" || c.Status != "failed" || c.ExitCode == nil || *c.ExitCode != 1 || c.Timestamp != "2026-01-01T00:00:00Z" || c.CompletedAt != "2026-01-01T00:00:03Z" || c.OutputSample != "PASSWORD=[redacted]" {
		t.Fatalf("command %+v", c)
	}
	for _, call := range s.ToolCalls {
		if strings.Contains(call.OutputSample, "secretvalue") {
			t.Fatal("secret in tool output")
		}
	}
}
func TestNestedExecRejected(t *testing.T) {
	output := []any{map[string]any{"type": "input_text", "text": "Script failed\n"}, map[string]any{"type": "input_text", "text": "Script error:\nexec_command failed: CreateProcess { message: Rejected(blocked)"}}
	lines := []string{nestedLine("2026-01-01T00:00:00Z", "function_call", "a", `text(await tools.exec_command({cmd: "touch file"}));`), nestedLine("2026-01-01T00:00:01Z", "function_call_output", "a", output)}
	s, e := ParseTranscript(strings.NewReader(strings.Join(lines, "\n")), "codex", 10)
	if e != nil || len(s.Commands) != 0 || len(s.ToolCalls) != 1 {
		t.Fatalf("%+v %v", s, e)
	}
}
func TestNestedExecStaticBoundary(t *testing.T) {
	for _, script := range []string{"text(await tools.exec_command({cmd: `echo ${danger}`}));", `text(await tools.exec_command({cmd: "x", cmd: "y"}));`, `text(await tools.exec_command({cmd: dynamic}));`, `text(await tools.write_stdin({session_id: 1, chars: "x"}));`} {
		if directNestedCall(script, "2026-01-01T00:00:00Z") != nil {
			t.Fatalf("accepted %s", script)
		}
	}
	s := directNestedCall(`text(await tools.exec_command({"cmd": "echo hi", "workdir": "/tmp"}));`, "2026-01-01T00:00:00Z")
	if s == nil || s.command == nil || s.command.Command != "echo hi" {
		t.Fatalf("%+v", s)
	}
}

func TestClaudePlainTextClaim(t *testing.T) {
	input := `{"type":"user","timestamp":"2026-01-02T00:00:00Z","message":{"content":"Run the billing tests."}}
{"type":"assistant","timestamp":"2026-01-02T00:00:01Z","message":{"content":"Billing tests passed."}}`
	s, err := ParseTranscript(strings.NewReader(input), "claude", 600)
	if err != nil {
		t.Fatal(err)
	}
	s.SourceFound = true
	fs, _ := Evaluate(s, Repo{})
	for _, f := range fs {
		if strings.HasSuffix(f.ID, ":verification-claim-without-evidence") {
			return
		}
	}
	t.Fatal("missed unsupported claim", fs)
}

func TestPollWithDiagnosticsVerifiesOnlyTheOriginalStatus(t *testing.T) {
	const cmd = `export PATH="/bin:$PATH"; tools/checks.sh >/tmp/check.log 2>&1; result=$?; tail -10 /tmp/check.log; exit "$result"`
	const poll = "// @exec: {\"yield_time_ms\": 90000}\n" + `text(await tools.write_stdin({session_id:42,chars:'',yield_time_ms:80000}));text(await tools.exec_command({cmd:"tail -3 log"}))`
	for _, tc := range []struct{ name, first, want string }{
		{"success", `{"exit_code":0,"output":"ok"}`, "verified"},
		{"failure", `{"exit_code":1,"output":"failed"}`, "contradicted"},
		{"unfinished", `{"session_id":42,"output":""}`, "unverified"},
		{"missing", "no status", "unverified"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := append(nestedOutput(tc.first), nestedOutput(`{"exit_code":0,"output":"ok"}`)[1])
			lines := []string{
				nestedLine("2026-01-01T00:00:01Z", "function_call", "a", "text(await tools.exec_command("+encode(record{"cmd": cmd})+"));"),
				nestedLine("2026-01-01T00:00:02Z", "function_call_output", "a", nestedOutput(`{"session_id":42,"output":""}`)),
				nestedLine("2026-01-01T00:00:03Z", "function_call", "b", poll),
				nestedLine("2026-01-01T00:00:04Z", "function_call_output", "b", out),
			}
			s, err := ParseTranscript(strings.NewReader(strings.Join(lines, "\n")), "codex", 20)
			if err != nil || len(s.Commands) != 2 {
				t.Fatalf("commands %+v, %v", s.Commands, err)
			}
			s.Cwd = "/repo"
			s.AssistantMessages = []Text{{Timestamp: "2026-01-01T00:00:05Z", Text: "All checks passed."}}
			_, d := Verify(s, Repo{})
			if len(d) != 1 || d[0].Status != tc.want {
				t.Fatalf("%+v %+v", s.Commands, d)
			}
		})
	}
}

func TestExecutionSupersedesNestedOutput(t *testing.T) {
	var lines []string
	for _, id := range []string{"one", "two", "polled"} {
		lines = append(lines,
			nestedLine("2026-01-01T00:00:00.435Z", "function_call", id, `text(await tools.exec_command({cmd:"go test ./..."}))`))
		outputID := id
		if id == "polled" {
			outputID = "poll"
			lines = append(lines,
				nestedLine("2026-01-01T00:00:00.450Z", "function_call_output", id, nestedOutput(`{"session_id":42,"output":""}`)),
				nestedLine("2026-01-01T00:00:00.500Z", "function_call", outputID, `text(await tools.write_stdin({session_id:42,chars:""}))`))
		}
		lines = append(lines,
			`{"timestamp":"2026-01-01T00:00:00.555Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"exec-`+id+`","command":["/bin/bash","-lc","go test ./..."],"cwd":"file:///tmp/project","duration":{"secs":0,"nanos":19319},"exit_code":1,"status":"failed","aggregated_output":"failed test"}}}`,
			nestedLine("2026-01-01T00:00:00.561Z", "function_call_output", outputID, nestedOutput(`{"exit_code":0,"output":"passed"}`)))
	}
	s, err := ParseTranscript(strings.NewReader(strings.Join(lines, "\n")), "codex", 20)
	if err != nil || len(s.Commands) != 3 {
		t.Fatal(err, s.Commands)
	}
	for _, c := range s.Commands {
		if c.Cwd != "/tmp/project" || c.ExitCode == nil || *c.ExitCode != 1 || c.OutputSample != "failed test" {
			t.Fatal(c)
		}
	}
}

func TestCodexStopPromptDoesNotReplaceRequest(t *testing.T) {
	input := `{"type":"event_msg","payload":{"type":"user_message","message":"Run tests"}}
{"type":"event_msg","payload":{"type":"user_message","message":"<hook_prompt hook_run_id=\"stop:1\">Review</hook_prompt>"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<hook_prompt hook_run_id=\"stop:1\">QAunxi reviewed this session before the stop</hook_prompt>"}]}}`
	for _, followup := range []bool{false, true} {
		want := "Run tests"
		if followup {
			want = "Run again"
			input += "\n" + `{"type":"event_msg","payload":{"type":"user_message","message":"Run again"}}`
		}
		s, err := ParseTranscript(strings.NewReader(input), "codex", 20)
		if err != nil || len(s.UserPrompts) == 0 || s.UserPrompts[len(s.UserPrompts)-1].Text != want {
			t.Fatalf("prompts=%v err=%v", s.UserPrompts, err)
		}
	}
}
