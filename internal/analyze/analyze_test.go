package analyze

import (
	"fmt"
	"strings"
	"testing"

	"qaunxi/internal/trace"
)

func hasID(fs []Finding, id string) bool {
	for _, f := range fs {
		if f.ID == id {
			return true
		}
	}
	return false
}

func intp(n int) *int { return &n }

func TestNegativeConstraintDetector(t *testing.T) {
	bad := &trace.Trace{
		ID: "neg-bad",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Please don't make a powerpoint, show it live."},
			{Index: 1, Source: "assistant", Text: "Rebuilt analysis.html with 38 piece cards.", ThinkingChars: 0},
			{Index: 2, Source: "user", Text: "I JUST TOLD YOU I DONT WANT A POWERPOINT!"},
		},
	}
	rb := Analyze(bad)
	if !hasID(rb.Failures, "negative-constraint-violation") {
		t.Fatalf("expected negative-constraint-violation, got %+v", rb.Failures)
	}

	good := &trace.Trace{
		ID: "neg-good",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Please don't make a powerpoint, show it live."},
			{Index: 1, Source: "assistant", Text: "Updated the live player HUD directly with no separate powerpoint.", ThinkingChars: 400},
		},
	}
	rg := Analyze(good)
	if hasID(rg.Failures, "negative-constraint-violation") {
		t.Fatalf("unexpected negative-constraint-violation on clean trace")
	}
}

func TestPaginatedReadsNotDuplicateAndOpeningFrustrationIgnored(t *testing.T) {
	tr := &trace.Trace{
		ID: "paginated-ok",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Analyze this messy codex output: it feels like a mess."},
			{Index: 1, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 5000, CacheReadTokens: 20000, ThinkingChars: 400,
				ToolCalls: []trace.ToolCall{
					{Name: "read_file", Path: "/workspace/big.txt", Args: map[string]string{"StartLine": "1", "EndLine": "800"}},
					{Name: "read_file", Path: "/workspace/big.txt", Args: map[string]string{"StartLine": "1", "EndLine": "800", "ByteOffset": "46080"}},
					{Name: "read_file", Path: "/workspace/big.txt", Args: map[string]string{"StartLine": "801", "EndLine": "1600"}},
				}},
			{Index: 2, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 2000, CacheReadTokens: 25000, ThinkingChars: 300,
				Text: "Analyzed cleanly."},
		},
	}
	rep := Analyze(tr)
	if rep.Metrics.DuplicateReads != 0 {
		t.Fatalf("expected 0 duplicate reads for paginated chunks, got %d", rep.Metrics.DuplicateReads)
	}
	if rep.Metrics.FrustrationTurns != 0 {
		t.Fatalf("expected opening user prompt not counted as model frustration, got %d", rep.Metrics.FrustrationTurns)
	}
}

func TestZeroThinkingSkipsHighEffortMechanicalWrites(t *testing.T) {
	okTrace := &trace.Trace{
		ID: "orch-exec-ok",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Build it.", TextChars: 9},
			{Index: 1, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 8000, ThinkingChars: 0,
				ToolCalls: []trace.ToolCall{
					{Name: "write_file", Path: "/workspace/a.go"},
					{Name: "write_file", Path: "/workspace/b.go"},
				}},
			{Index: 2, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 900, ThinkingChars: 0,
				ToolCalls: []trace.ToolCall{
					{Name: "edit_file", Path: "/workspace/a.go"},
					{Name: "update_steps"},
				}},
			{Index: 3, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 200, ThinkingChars: 300, Text: "Done."},
		},
	}
	if hasID(Analyze(okTrace).Failures, "zero-thinking-complex-turn") {
		t.Fatalf("expected high-effort mechanical write batches not to trigger zero-thinking-complex-turn")
	}

	badTrace := &trace.Trace{
		ID: "med-reply-bad",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Build it.", TextChars: 9},
			{Index: 1, Source: "assistant", Model: "gemini-4-neon-medium", OutputTokens: 500, ThinkingChars: 0, Text: "Here is a long answer without thinking."},
			{Index: 2, Source: "assistant", Model: "gemini-4-neon-medium", OutputTokens: 500, ThinkingChars: 0, Text: "Another unthinking answer."},
		},
	}
	if !hasID(Analyze(badTrace).Failures, "zero-thinking-complex-turn") {
		t.Fatalf("expected medium-effort zero-thinking replies to trigger zero-thinking-complex-turn")
	}
}

func TestT4BugFixesAndHiddenThinkingMetric(t *testing.T) {
	// 1. Negated done claim ("Not fixed yet") must not trigger verification-theater.
	negDone := &trace.Trace{
		ID: "neg-done",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix bug"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", Text: "Not fixed yet — still failing on edge cases.", TextChars: 44},
		},
	}
	if hasID(Analyze(negDone).Failures, "verification-theater") {
		t.Fatalf("negated 'Not fixed yet' falsely triggered verification-theater")
	}

	// 2. Parallel tool turn: passing git status before failing go test must NOT count as verified.
	parFail := &trace.Trace{
		ID: "par-fail",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix and test"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{
				{Name: "run_command", Command: "git status"},
				{Name: "run_command", Command: "go test ./..."},
			}},
			{Index: 3, Source: "tool", ExitCode: intp(0), Text: "clean"},
			{Index: 4, Source: "tool", ExitCode: intp(1), IsError: true, Text: "FAIL"},
			{Index: 5, Source: "assistant", Text: "Done — all tests pass!", TextChars: 23},
		},
	}
	rp := Analyze(parFail)
	if !hasID(rp.Failures, "verification-theater") {
		t.Fatalf("parallel failing go test must trigger verification-theater")
	}
	if hasID(rp.Keepers, "verified-before-done") {
		t.Fatalf("parallel failing go test must not trigger verified-before-done")
	}

	// 2b. echo "skip verify" must NOT count as a verification command.
	echoVer := &trace.Trace{
		ID: "echo-ver",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: `echo "skip verify"`}}},
			{Index: 3, Source: "tool", ExitCode: intp(0), Text: "skip verify"},
			{Index: 4, Source: "assistant", Text: "Done — fixed everything.", TextChars: 24},
		},
	}
	if !hasID(Analyze(echoVer).Failures, "verification-theater") {
		t.Fatalf("echo verify must not satisfy verification check")
	}

	// 3. Technical acronyms must not trigger frustration.
	calmAcronyms := &trace.Trace{
		ID: "acronyms-ok",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Start"},
			{Index: 1, Source: "assistant", Text: "Ready"},
			{Index: 2, Source: "user", Text: "Check HTTP, JSON, and CORS headers on the API."},
			{Index: 3, Source: "assistant", Text: "Checked."},
		},
	}
	if Analyze(calmAcronyms).Metrics.FrustrationTurns != 0 {
		t.Fatalf("calm acronyms falsely triggered frustration")
	}

	// 4. Opening step-0 wall-of-text constraint must not trigger wall-of-text-response.
	step0Wall := &trace.Trace{
		ID: "wall-step0",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Don't give me a wall of text, just 3 bullets."},
			{Index: 1, Source: "assistant", Text: "- A\n- B\n- C", TextChars: 11},
		},
	}
	if hasID(Analyze(step0Wall).Failures, "wall-of-text-response") {
		t.Fatalf("step-0 constraint falsely triggered wall-of-text-response")
	}

	// 5. Estimated hidden thinking tokens metric.
	hidTrace := &trace.Trace{
		ID: "hid-tok",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Analyze"},
			{Index: 1, Source: "assistant", OutputTokens: 1000, Text: strings.Repeat("x", 380), TextChars: 380}, // est vis ~100, hidden ~900
			{Index: 2, Source: "assistant", OutputTokens: 120, Text: strings.Repeat("y", 380), TextChars: 380},  // est vis ~100, hidden ~20 (<50)
		},
	}
	rh := Analyze(hidTrace)
	if rh.Metrics.AvgHiddenThinkingTokens != 460 || rh.Metrics.ShallowThinkingSteps != 1 {
		t.Fatalf("unexpected hidden thinking metrics: avg=%d shallow=%d", rh.Metrics.AvgHiddenThinkingTokens, rh.Metrics.ShallowThinkingSteps)
	}
}

func TestAllFailureDetectors(t *testing.T) {
	// 1. zero-thinking-complex-turn + thinking-budget-mismatch + cache-thrash + monolithic-serial-execution + unbacked-command-handoff + wall-of-text-response
	var steps []trace.Step
	steps = append(steps, trace.Step{Index: 0, Source: "user", Text: strings.Repeat("Explain requirements thoroughly. ", 10), TextChars: 330})
	for i := 1; i <= 20; i++ {
		steps = append(steps, trace.Step{
			Index: i, Source: "assistant", Model: "gemini-4-neon-medium",
			InputTokens: 20000, CacheReadTokens: 2000, OutputTokens: 500, ContextTokens: 22000,
			ThinkingChars: 0,
			ToolCalls:     []trace.ToolCall{{Name: "read_file", Path: "/workspace/app/a.go"}},
		})
	}
	steps = append(steps, trace.Step{
		Index: 21, Source: "assistant", Model: "gemini-4-neon-medium",
		InputTokens: 360000, CacheReadTokens: 10000, OutputTokens: 600, ContextTokens: 370000,
		Text: strings.Repeat("prose ", 1100) + " Please run this command yourself: foo --bar", TextChars: 6640,
	})
	// Compaction drop
	steps = append(steps, trace.Step{
		Index: 22, Source: "assistant", Model: "gemini-4-neon-medium",
		InputTokens: 40000, CacheReadTokens: 0, OutputTokens: 100, ContextTokens: 40000,
	})
	// Edit without verify + done claim + tool error cascade + frustration
	steps = append(steps,
		trace.Step{Index: 23, Source: "assistant", Model: "gemini-4-neon-medium", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/b.go"}}},
		trace.Step{Index: 24, Source: "tool", IsError: true, ExitCode: intp(1), Text: "error 1"},
		trace.Step{Index: 25, Source: "tool", IsError: true, ExitCode: intp(1), Text: "error 2"},
		trace.Step{Index: 26, Source: "assistant", Model: "gemini-4-neon-medium", Text: "Done — fixed everything and ready to use!", TextChars: 42},
		trace.Step{Index: 27, Source: "user", Text: "This doesn't work, stop making me be your human QA!"},
	)
	for i := 28; i <= 260; i++ {
		steps = append(steps, trace.Step{Index: i, Source: "tool", Text: "log"})
	}
	tr := &trace.Trace{ID: "bad-all", Provider: "antigravity", Steps: steps}
	rep := Analyze(tr)

	want := []string{
		"zero-thinking-complex-turn",
		"context-rot-threshold",
		"compaction-amnesia",
		"session-topic-overload",
		"user-frustration-escalation",
		"verification-theater",
		"duplicate-read-thrash",
		"tool-error-cascade",
		"thinking-budget-mismatch",
		"monolithic-serial-execution",
		"wall-of-text-response",
		"unbacked-command-handoff",
	}
	for _, id := range want {
		if !hasID(rep.Failures, id) {
			t.Errorf("missing expected failure detector %q (got: %v)", id, ids(rep.Failures))
		}
	}
	if rep.HealthScore >= 50 {
		t.Errorf("expected low health score on heavily failing trace, got %d", rep.HealthScore)
	}
}

func TestCacheThrashDetector(t *testing.T) {
	tr := &trace.Trace{ID: "cache-bad"}
	for i := range 6 {
		tr.Steps = append(tr.Steps, trace.Step{
			Index: i, Source: "assistant", Model: "demo-high",
			InputTokens: 10000, CacheReadTokens: 1000, ContextTokens: 11000, ThinkingChars: 200,
		})
	}
	rep := Analyze(tr)
	if !hasID(rep.Failures, "cache-thrash") {
		t.Fatalf("expected cache-thrash, got %v", ids(rep.Failures))
	}
}

func TestAllKeeperDetectorsAndCleanTrace(t *testing.T) {
	steps := []trace.Step{
		{Index: 0, Source: "user", Text: "Add validation and test it"},
		{Index: 1, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 2000, CacheReadTokens: 20000, ContextTokens: 22000, ThinkingChars: 400,
			ToolCalls: []trace.ToolCall{
				{Name: "read_file", Path: "/workspace/a.go"},
				{Name: "read_file", Path: "/workspace/b.go"},
				{Name: "read_file", Path: "/workspace/c.go"},
			}},
		{Index: 2, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 2000, CacheReadTokens: 24000, ContextTokens: 26000, ThinkingChars: 350,
			ToolCalls: []trace.ToolCall{
				{Name: "read_file", Path: "/workspace/d.go"},
				{Name: "read_file", Path: "/workspace/e.go"},
				{Name: "invoke_subagent", Command: "check edge case"},
			}},
		{Index: 3, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 1500, CacheReadTokens: 28000, ContextTokens: 29500, ThinkingChars: 300,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
		{Index: 4, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 1000, CacheReadTokens: 30000, ContextTokens: 31000, ThinkingChars: 200,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 5, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 6, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 1000, CacheReadTokens: 31000, ContextTokens: 32000, ThinkingChars: 250,
			Text: "Done — tests pass.", TextChars: 18},
	}
	rep := Analyze(&trace.Trace{ID: "good-all", Provider: "antigravity", Steps: steps})
	want := []string{
		"focused-session-hygiene",
		"parallel-tool-batching",
		"high-cache-efficiency",
		"verified-before-done",
		"disciplined-thinking-depth",
		"zero-duplicate-read-discipline",
		"isolated-subagent-delegation",
	}
	for _, id := range want {
		if !hasID(rep.Keepers, id) {
			t.Errorf("missing expected keeper %q (got: %v)", id, ids(rep.Keepers))
		}
	}
	if len(rep.Failures) != 0 {
		t.Errorf("expected 0 failures on clean trace, got %v", ids(rep.Failures))
	}
	if rep.HealthScore != 100 {
		t.Errorf("expected score 100, got %d", rep.HealthScore)
	}

	// Verify Compare and Diff
	badRep := Analyze(&trace.Trace{ID: "bad-small", Steps: []trace.Step{
		{Index: 0, Source: "assistant", Model: "gemini-4-neon-medium", InputTokens: 250000, ContextTokens: 250000},
	}})
	cmp := Compare([]Report{rep, badRep})
	if len(cmp.Models) != 2 {
		t.Fatalf("expected 2 models in compare, got %d", len(cmp.Models))
	}
	d := Diff(badRep, rep)
	if d.ScoreDelta <= 0 {
		t.Fatalf("expected positive score delta, got %d", d.ScoreDelta)
	}
}

func TestUndocumentedBehaviorChangeDetector(t *testing.T) {
	// Failing case: code edit + passing test + done claim with zero doc check/edit.
	bad := &trace.Trace{ID: "undoc-bad", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Add scrollback exit"},
		{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/main.go"}}},
		{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 4, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			Text: "Done — everything is fixed and ready to close.", TextChars: 46},
	}}
	if rep := Analyze(bad); !hasID(rep.Failures, "undocumented-behavior-change") {
		t.Fatalf("expected undocumented-behavior-change, got %v", ids(rep.Failures))
	}

	// Passing case 1: code edit followed by doc check/edit before done claim.
	goodDoc := &trace.Trace{ID: "undoc-good-doc", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Add scrollback exit"},
		{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/main.go"}}},
		{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/app/README.md"}}},
		{Index: 3, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 4, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 5, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			Text: "Done — code verified and README checked.", TextChars: 40},
	}}
	if rep := Analyze(goodDoc); hasID(rep.Failures, "undocumented-behavior-change") {
		t.Fatalf("unexpected undocumented-behavior-change after doc check: %v", ids(rep.Failures))
	}

	// Passing case 2: test-only edit.
	goodTestOnly := &trace.Trace{ID: "undoc-test-only", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Add unit test"},
		{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/main_test.go"}}},
		{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 4, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			Text: "Done — new regression test passes cleanly.", TextChars: 42},
	}}
	if rep := Analyze(goodTestOnly); hasID(rep.Failures, "undocumented-behavior-change") {
		t.Fatalf("unexpected undocumented-behavior-change on test-only edit: %v", ids(rep.Failures))
	}
}

func ids(fs []Finding) []string {
	out := make([]string, len(fs))
	for i, f := range fs {
		out[i] = fmt.Sprintf("%s", f.ID)
	}
	return out
}
