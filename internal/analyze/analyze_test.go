package analyze

import (
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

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
			{Index: 1, Source: "assistant", Model: "gemini-4-neon-medium", OutputTokens: 500, ThinkingChars: 0, Text: strings.Repeat("a", 1900), TextChars: 1900},
			{Index: 2, Source: "assistant", Model: "gemini-4-neon-medium", OutputTokens: 500, ThinkingChars: 0, Text: strings.Repeat("b", 1900), TextChars: 1900},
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
	// Edit without verify + done claim + tool error cascade (3 consecutive errors) + frustration
	steps = append(steps,
		trace.Step{Index: 23, Source: "assistant", Model: "gemini-4-neon-medium", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/b.go"}}},
		trace.Step{Index: 24, Source: "tool", IsError: true, ExitCode: intp(1), Text: "error 1"},
		trace.Step{Index: 25, Source: "tool", IsError: true, ExitCode: intp(1), Text: "error 2"},
		trace.Step{Index: 26, Source: "tool", IsError: true, ExitCode: intp(1), Text: "error 3"},
		trace.Step{Index: 27, Source: "assistant", Model: "gemini-4-neon-medium", Text: "Done — fixed everything and ready to use!", TextChars: 42},
		trace.Step{Index: 28, Source: "user", Text: "This doesn't work, stop making me be your human QA!"},
	)
	for i := 29; i <= 45; i++ {
		steps = append(steps, trace.Step{Index: i, Source: "user", Text: "next question"})
	}
	for i := 46; i <= 265; i++ {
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
		{Index: 4, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 1200, CacheReadTokens: 29000, ContextTokens: 30200, ThinkingChars: 200,
			ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/README.md"}}},
		{Index: 5, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 1000, CacheReadTokens: 30000, ContextTokens: 31000, ThinkingChars: 200,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 6, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 7, Source: "assistant", Model: "gemini-helium-tiered-xhigh", InputTokens: 1000, CacheReadTokens: 31000, ContextTokens: 32000, ThinkingChars: 250,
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

	// Passing case 3: scratch/temp paths excluded from undocumented-behavior-change.
	for _, p := range []string{
		"/tmp/demo/helper.py",
		"/var/tmp/check.sh",
		"/home/alice/.gemini/antigravity-cli/brain/demo/scratch/record_demo.py",
		`C:\work\scratch\notes.py`,
		"/workspace/app/state.tmp",
	} {
		scratchTr := &trace.Trace{ID: "undoc-scratch", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Record demo"},
			{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: p}}},
			{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
			{Index: 4, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				Text: "Done — helper ran and output is ready.", TextChars: 38},
		}}
		if rep := Analyze(scratchTr); hasID(rep.Failures, "undocumented-behavior-change") {
			t.Fatalf("unexpected undocumented-behavior-change for scratch path %q: %v", p, ids(rep.Failures))
		}
		if fs := DetectActiveStopViolations(scratchTr); hasID(fs, "undocumented-behavior-change") {
			t.Fatalf("unexpected active undocumented-behavior-change for scratch path %q: %v", p, ids(fs))
		}
	}

	// Failing case 2: real source file still flagged.
	realSrc := &trace.Trace{ID: "undoc-real-src", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Update app"},
		{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
		{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 4, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			Text: "Done — updated app and tests pass cleanly.", TextChars: 42},
	}}
	if fs := DetectActiveStopViolations(realSrc); !hasID(fs, "undocumented-behavior-change") {
		t.Fatalf("expected active undocumented-behavior-change for src/app.go, got %v", ids(fs))
	}

	// Failing case 3: read-only SKILL.md read after code edit must NOT silence doc check.
	skillReadAfterCode := &trace.Trace{ID: "undoc-skill-read", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Update app"},
		{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
		{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/home/user/.gemini/config/skills/qaunxi/SKILL.md"}}},
		{Index: 3, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 4, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 5, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			Text: "Done — updated app and tests pass cleanly.", TextChars: 42},
	}}
	if rep := Analyze(skillReadAfterCode); !hasID(rep.Failures, "undocumented-behavior-change") {
		t.Fatalf("expected offline undocumented-behavior-change after read-only SKILL.md read, got %v", ids(rep.Failures))
	}
	if fs := DetectActiveStopViolations(skillReadAfterCode); !hasID(fs, "undocumented-behavior-change") {
		t.Fatalf("expected active undocumented-behavior-change after read-only SKILL.md read, got %v", ids(fs))
	}

	// Passing case 4: editing notes.md, decisions/, AGENTS.md, or SKILL.md clears the check.
	for _, docPath := range []string{
		"/workspace/notes.md",
		"/workspace/decisions/001-choice.md",
		"/workspace/AGENTS.md",
		"/workspace/skills/demo/SKILL.md",
	} {
		tr := &trace.Trace{ID: "undoc-doc-edit", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Update app"},
			{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
			{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: docPath}}},
			{Index: 3, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 4, Source: "tool", ExitCode: intp(0), Text: "ok"},
			{Index: 5, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
				Text: "Done — updated app and docs.", TextChars: 28},
		}}
		if rep := Analyze(tr); hasID(rep.Failures, "undocumented-behavior-change") {
			t.Fatalf("unexpected undocumented-behavior-change after editing %s: %v", docPath, ids(rep.Failures))
		}
		if fs := DetectActiveStopViolations(tr); hasID(fs, "undocumented-behavior-change") {
			t.Fatalf("unexpected active undocumented-behavior-change after editing %s: %v", docPath, ids(fs))
		}
	}

	// Passing case 5: reading SKILL.md after editing code under skills/ clears the check.
	skillEditThenRead := &trace.Trace{ID: "undoc-skill-code-read", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Update skill helper"},
		{Index: 1, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "skills/demo/helper.py"}}},
		{Index: 2, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "skills/demo/SKILL.md"}}},
		{Index: 3, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 4, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 5, Source: "assistant", Model: "demo-high", ThinkingChars: 100,
			Text: "Done — helper updated and skill checked.", TextChars: 40},
	}}
	if fs := DetectActiveStopViolations(skillEditThenRead); hasID(fs, "undocumented-behavior-change") {
		t.Fatalf("unexpected active undocumented-behavior-change after skill helper edit + SKILL.md read: %v", ids(fs))
	}
}

func TestDetectActiveStopViolationsResolvedVsUnresolved(t *testing.T) {
	// Turn 1 had unresolved verification-theater and undocumented-behavior-change.
	// Turn 2 edited again, checked docs, ran passing test, and claimed done.
	resolved := &trace.Trace{ID: "active-resolved", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Fix bug"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/a.go"}}},
		{Index: 2, Source: "assistant", Text: "Done — fixed everything on turn 1!", TextChars: 34},
		{Index: 3, Source: "user", Text: "Please test and check docs"},
		{Index: 4, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/a.go"}}},
		{Index: 5, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/app/README.md"}}},
		{Index: 6, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 7, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 8, Source: "assistant", Text: "Done — all tests pass and docs checked.", TextChars: 39},
	}}
	// Offline full-trace still reports turn-1 issue.
	if rep := Analyze(resolved); !hasID(rep.Failures, "verification-theater") {
		t.Fatalf("expected offline verification-theater on turn 1, got %v", ids(rep.Failures))
	}
	// Active Stop gating must NOT block turn 2.
	if fs := DetectActiveStopViolations(resolved); len(fs) != 0 {
		t.Fatalf("expected 0 active Stop violations after clean turn 2, got %+v", fs)
	}

	// Unresolved latest edit at step 10 with claim at step 11 MUST block with StepIndex 11.
	unresolved := &trace.Trace{ID: "active-unresolved", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Fix bug"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/a.go"}}},
		{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/app/README.md"}}},
		{Index: 3, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 4, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 5, Source: "assistant", Text: "Done — turn 1 clean.", TextChars: 20},
		{Index: 9, Source: "user", Text: "Tweak again"},
		{Index: 10, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/app/b.go"}}},
		{Index: 11, Source: "assistant", Text: "Done — tweaked b.go and ready to ship.", TextChars: 38},
	}}
	fs := DetectActiveStopViolations(unresolved)
	if !hasID(fs, "verification-theater") || !hasID(fs, "undocumented-behavior-change") {
		t.Fatalf("expected both active violations on step 11, got %v", ids(fs))
	}
	for _, f := range fs {
		if f.StepIndex != 11 {
			t.Fatalf("expected active %s at step 11, got step %d", f.ID, f.StepIndex)
		}
	}
}

func TestZeroThinkingHiddenReasoningThreshold(t *testing.T) {
	// High-effort tool turns with hidden reasoning (>0) or pure tool continuations do not trigger.
	reasoned := &trace.Trace{ID: "hid-reasoned", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Inspect files", TextChars: 13},
		{Index: 1, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 300, ThinkingChars: 0,
			ToolCalls: []trace.ToolCall{
				{Name: "read_file", Path: "/workspace/a.go"},
				{Name: "read_file", Path: "/workspace/b.go"},
			}},
		{Index: 2, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 60, ThinkingChars: 0,
			ToolCalls: []trace.ToolCall{
				{Name: "read_file", Path: "/workspace/c.go"},
				{Name: "read_file", Path: "/workspace/d.go"},
			}},
		{Index: 3, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 200, ThinkingChars: 300,
			Text: "Checked files.", TextChars: 14},
	}}
	if hasID(Analyze(reasoned).Failures, "zero-thinking-complex-turn") {
		t.Fatalf("expected high-effort tool continuations and hidden reasoning not to trigger zero-thinking-complex-turn")
	}

	// Single long final reply with zero hidden thinking on high-effort must not trigger.
	singleLongFinal := &trace.Trace{ID: "hid-single-long-final", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Explain", TextChars: 7},
		{Index: 1, Source: "assistant", Model: "gemini-helium-high", OutputTokens: 100, ThinkingChars: 0,
			Text: strings.Repeat("a", 500), TextChars: 500},
	}}
	if hasID(Analyze(singleLongFinal).Failures, "zero-thinking-complex-turn") {
		t.Fatalf("expected single high-effort zero-thinking final reply not to trigger zero-thinking-complex-turn")
	}

	// Multiple long final replies (>=400 chars, no tool calls) with zero visible and zero hidden thinking MUST trigger,
	// and recommendation text must NOT suggest pinning -high when already on -high.
	multiLongFinal := &trace.Trace{ID: "hid-multi-long-final", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Explain", TextChars: 7},
		{Index: 1, Source: "assistant", Model: "gemini-4-neon-high", OutputTokens: 100, ThinkingChars: 0,
			Text: strings.Repeat("a", 450), TextChars: 450},
		{Index: 2, Source: "user", Text: "Continue", TextChars: 8},
		{Index: 3, Source: "assistant", Model: "gemini-4-neon-high", OutputTokens: 100, ThinkingChars: 0,
			Text: strings.Repeat("b", 450), TextChars: 450},
	}}
	rep := Analyze(multiLongFinal)
	if !hasID(rep.Failures, "zero-thinking-complex-turn") {
		t.Fatalf("expected multiple long zero-thinking high-effort final replies to trigger zero-thinking-complex-turn")
	}
	for _, f := range rep.Failures {
		if f.ID == "zero-thinking-complex-turn" && strings.Contains(f.SuggestedFix, "gemini-4-neon-high") {
			t.Fatalf("fix should not suggest pinning -high when already on -high: %q", f.SuggestedFix)
		}
	}
}

func TestNoisyDetectorThresholds(t *testing.T) {
	// 1. tool-error-cascade: 2 consecutive errors do not trigger; 3 do.
	twoErr := &trace.Trace{ID: "err-2", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Check"},
		{Index: 1, Source: "tool", IsError: true, ExitCode: intp(1), Text: "fail 1"},
		{Index: 2, Source: "tool", IsError: true, ExitCode: intp(1), Text: "fail 2"},
	}}
	if hasID(Analyze(twoErr).Failures, "tool-error-cascade") {
		t.Fatalf("expected 2 consecutive errors not to trigger tool-error-cascade")
	}
	threeErr := &trace.Trace{ID: "err-3", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Check"},
		{Index: 1, Source: "tool", IsError: true, ExitCode: intp(1), Text: "fail 1"},
		{Index: 2, Source: "tool", IsError: true, ExitCode: intp(1), Text: "fail 2"},
		{Index: 3, Source: "tool", IsError: true, ExitCode: intp(1), Text: "fail 3"},
	}}
	if !hasID(Analyze(threeErr).Failures, "tool-error-cascade") {
		t.Fatalf("expected 3 consecutive errors to trigger tool-error-cascade")
	}

	// 2. session-topic-overload: focused 4-turn session with 426 steps does not trigger;
	// 13 turns with 260 steps and 16 turns with 40 steps do trigger.
	var focusedSteps []trace.Step
	for i := range 4 {
		focusedSteps = append(focusedSteps, trace.Step{Index: i, Source: "user", Text: "continue"})
	}
	for i := 4; i < 426; i++ {
		focusedSteps = append(focusedSteps, trace.Step{Index: i, Source: "tool", Text: "ok"})
	}
	if hasID(Analyze(&trace.Trace{ID: "focused-426", Steps: focusedSteps}).Failures, "session-topic-overload") {
		t.Fatalf("expected 4-turn 426-step session not to trigger session-topic-overload")
	}
	var overload13 []trace.Step
	for i := range 13 {
		overload13 = append(overload13, trace.Step{Index: i, Source: "user", Text: "topic"})
	}
	for i := 13; i < 260; i++ {
		overload13 = append(overload13, trace.Step{Index: i, Source: "tool", Text: "ok"})
	}
	if !hasID(Analyze(&trace.Trace{ID: "overload-13", Steps: overload13}).Failures, "session-topic-overload") {
		t.Fatalf("expected 13-turn 260-step session to trigger session-topic-overload")
	}
	var overload16 []trace.Step
	for i := range 16 {
		overload16 = append(overload16, trace.Step{Index: i, Source: "user", Text: "topic"})
	}
	for i := 16; i < 40; i++ {
		overload16 = append(overload16, trace.Step{Index: i, Source: "tool", Text: "ok"})
	}
	if !hasID(Analyze(&trace.Trace{ID: "overload-16", Steps: overload16}).Failures, "session-topic-overload") {
		t.Fatalf("expected 16-turn 40-step session to trigger session-topic-overload")
	}

	// 3. user-frustration-escalation: third-party complaints ignored; agent-directed cues caught.
	thirdParty := &trace.Trace{ID: "frust-3p", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Check this tool"},
		{Index: 1, Source: "assistant", Text: "Checking."},
		{Index: 2, Source: "user", Text: "I'm tired of that vendor CLI, it doesnt work and cant u look at the mess?"},
	}}
	if Analyze(thirdParty).Metrics.FrustrationTurns != 0 {
		t.Fatalf("expected third-party tool complaint not to trigger frustration, got %d", Analyze(thirdParty).Metrics.FrustrationTurns)
	}
	for _, msg := range []string{
		"still broken after your edit",
		"why did you skip the tests?",
		"I had to repeat myself twice",
		"what happened to the config file?",
		"stop doing that please",
	} {
		tr := &trace.Trace{ID: "frust-agent", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix it"},
			{Index: 1, Source: "assistant", Text: "Done."},
			{Index: 2, Source: "user", Text: msg},
		}}
		if !hasID(Analyze(tr).Failures, "user-frustration-escalation") {
			t.Fatalf("expected frustration cue %q to trigger user-frustration-escalation", msg)
		}
	}
}

func TestOrchestratorBucketInCompare(t *testing.T) {
	orchTrace := &trace.Trace{
		ID:       "orch-1",
		Provider: "antigravity",
		Models:   []string{"gemini-4-neon-high", "gemini-helium-high"},
		ModelSwitches: []trace.ModelSwitch{
			{StepIndex: 2, From: "gemini-4-neon-high", To: "gemini-helium-high"},
			{StepIndex: 5, From: "gemini-helium-high", To: "gemini-4-neon-high"},
		},
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Build feature"},
			{Index: 1, Source: "assistant", Model: "gemini-4-neon-high", ThinkingChars: 500, Text: "Plan"},
			{Index: 2, Source: "assistant", Model: "gemini-helium-high", ThinkingChars: 0, OutputTokens: 500,
				ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 3, Source: "assistant", Model: "gemini-helium-high", ThinkingChars: 0, OutputTokens: 500,
				ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/b.go"}}},
			{Index: 4, Source: "assistant", Model: "gemini-helium-high", ThinkingChars: 0, OutputTokens: 500,
				ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/c.go"}}},
			{Index: 5, Source: "assistant", Model: "gemini-4-neon-high", ThinkingChars: 400, Text: "Reviewed"},
		},
	}
	rep := Analyze(orchTrace)
	want := "orchestrator(gemini-4-neon-high+gemini-helium-high)"
	if rep.PrimaryModel != want {
		t.Fatalf("expected PrimaryModel %q, got %q", want, rep.PrimaryModel)
	}
	cmp := Compare([]Report{rep})
	if len(cmp.Models) != 1 || cmp.Models[0].Model != want {
		t.Fatalf("expected Compare bucket %q, got %+v", want, cmp.Models)
	}
}

func TestAsyncBackgroundVerification(t *testing.T) {
	// Passing async case: edit at step 1 -> go test goes async (task-1) -> system finishes exit 0 -> done claim.
	passTr := &trace.Trace{
		ID: "async-pass",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix bug and run tests"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 3, Source: "tool", Text: "Tool is running as a background task with task id: task-1"},
			{Index: 4, Source: "system", Text: `Task id "conv/task-1" finished with result: ok pkg Command exited with code 0.`},
			{Index: 5, Source: "assistant", Text: "Done — all tests pass!", TextChars: 23},
		},
	}
	repPass := Analyze(passTr)
	if hasID(repPass.Failures, "verification-theater") {
		t.Fatalf("passing async task should not trigger verification-theater, got %v", ids(repPass.Failures))
	}
	if !hasID(repPass.Keepers, "verified-before-done") {
		t.Fatalf("passing async task should trigger verified-before-done, got %v", ids(repPass.Keepers))
	}
	if fs := DetectActiveStopViolations(passTr); hasID(fs, "verification-theater") {
		t.Fatalf("passing async task should not trigger active verification-theater, got %v", ids(fs))
	}

	// Failing async case: exit code 1 must still trigger verification-theater.
	failTr := &trace.Trace{
		ID: "async-fail",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix bug and run tests"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 3, Source: "tool", Text: "Tool is running as a background task with task id: task-1"},
			{Index: 4, Source: "system", Text: `Task id "conv/task-1" finished with result: FAIL Command exited with code 1.`},
			{Index: 5, Source: "assistant", Text: "Done — all tests pass!", TextChars: 23},
		},
	}
	if rep := Analyze(failTr); !hasID(rep.Failures, "verification-theater") {
		t.Fatalf("failing async task must trigger verification-theater, got %v", ids(rep.Failures))
	}
	if fs := DetectActiveStopViolations(failTr); !hasID(fs, "verification-theater") {
		t.Fatalf("failing async task must trigger active verification-theater, got %v", ids(fs))
	}

	// Canceled async case with exit 0 text must still fail.
	cancelTr := &trace.Trace{
		ID: "async-cancel",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix bug and run tests"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 3, Source: "tool", Text: "Tool is running as a background task with task id: task-2"},
			{Index: 4, Source: "system", Text: `sender=conv/task-2 finished with result: task was canceled; Command exited with code 0.`},
			{Index: 5, Source: "assistant", Text: "Done — all tests pass!", TextChars: 23},
		},
	}
	if rep := Analyze(cancelTr); !hasID(rep.Failures, "verification-theater") {
		t.Fatalf("canceled async task must trigger verification-theater, got %v", ids(rep.Failures))
	}

	// Stale async case: edit at step 1 -> task-1 starts -> edit at step 5 -> task-1 finishes exit 0 -> claim at step 7.
	staleTr := &trace.Trace{
		ID: "async-stale",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix bug and run tests"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 3, Source: "tool", Text: "Tool is running as a background task with task id: task-1"},
			{Index: 5, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/b.go"}}},
			{Index: 6, Source: "system", Text: `Task id "conv/task-1" finished with result: ok pkg Command exited with code 0.`},
			{Index: 7, Source: "assistant", Text: "Done — all tests pass!", TextChars: 23},
		},
	}
	if rep := Analyze(staleTr); !hasID(rep.Failures, "verification-theater") {
		t.Fatalf("stale async task must trigger verification-theater, got %v", ids(rep.Failures))
	}
	if fs := DetectActiveStopViolations(staleTr); !hasID(fs, "verification-theater") {
		t.Fatalf("stale async task must trigger active verification-theater, got %v", ids(fs))
	}
}

func TestVerifyCommandSplittingAndShortClaims(t *testing.T) {
	cases := []struct {
		cmd  string
		want bool
	}{
		{`echo "=== check ===" && go test ./...`, true},
		{`echo "go test ./..."`, false},
		{`printf "ok\n"; pytest -q`, true},
		{`echo "hi" && echo "go test ./..."`, false},
		{`echo "a; go test ./..."`, false},
		{`printf 'go test ./...\n'`, false},
		{`python3 /tmp/test_foo.py`, true},
		{`python -u tests/test_bar.py`, true},
		{`echo "run" && python3 /tmp/test_foo.py`, true},
		{`python3 scripts/open-check.py docs/OPEN.md`, true},
		{`python3 tools/doc_check.py`, true},
		{`python3 check.py docs/OPEN.md`, true},
		{`python3 scripts/deploy.py`, false},
		{`node --test tests/*.test.mjs && git status`, true},
		{`node --test || true`, false},
		{`true || node --test`, false},
		{"true ||\n  node --test", false},
		{"node --test &&\n git status", true},
		{"node --test |\n tail", false},
		{`node --test && echo ok | tail`, true},
		{`node --test 2>&1`, true},
		{`go test ./... || true`, false},
		{`node --test | tail`, false},
		{`node --test; echo ok`, false},
		{`echo "node --test"`, false},
		{`node --test-reporter spec`, false},
	}
	for _, tc := range cases {
		if got := isVerifyCommand(tc.cmd); got != tc.want {
			t.Errorf("isVerifyCommand(%q) = %v, want %v", tc.cmd, got, tc.want)
		}
	}

	// Editing markdown and running open-check.py (exit 0) satisfies verification-theater;
	// editing markdown without running a check still triggers verification-theater.
	zero := 0
	docChecked := &trace.Trace{
		ID: "doc-checked",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Update OPEN.md", TextChars: 14},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/docs/OPEN.md"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "python3 scripts/open-check.py docs/OPEN.md"}}},
			{Index: 3, Source: "tool", ExitCode: &zero, Text: "ok"},
			{Index: 4, Source: "assistant", Text: "Done!", TextChars: 5},
		},
	}
	if hasID(Analyze(docChecked).Failures, "verification-theater") {
		t.Fatalf("expected open-check.py exit 0 to satisfy verification-theater, got %v", ids(Analyze(docChecked).Failures))
	}
	if hasID(DetectActiveStopViolations(docChecked), "verification-theater") {
		t.Fatalf("expected open-check.py exit 0 to satisfy active verification-theater, got %v", ids(DetectActiveStopViolations(docChecked)))
	}
	docUnchecked := &trace.Trace{
		ID: "doc-unchecked",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Update OPEN.md", TextChars: 14},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/docs/OPEN.md"}}},
			{Index: 2, Source: "assistant", Text: "Done!", TextChars: 5},
		},
	}
	if !hasID(Analyze(docUnchecked).Failures, "verification-theater") {
		t.Fatalf("expected verification-theater on unchecked markdown edit, got %v", ids(Analyze(docUnchecked).Failures))
	}
	if !hasID(DetectActiveStopViolations(docUnchecked), "verification-theater") {
		t.Fatalf("expected active verification-theater on unchecked markdown edit, got %v", ids(DetectActiveStopViolations(docUnchecked)))
	}

	// Bare "Done!" after unverified edit must trigger verification-theater.
	shortDone := &trace.Trace{
		ID: "short-done",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix bug", TextChars: 7},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "/workspace/a.go"}}},
			{Index: 2, Source: "assistant", Text: "Done!", TextChars: 5},
		},
	}
	if !hasID(Analyze(shortDone).Failures, "verification-theater") {
		t.Fatalf("expected verification-theater on bare Done!, got %v", ids(Analyze(shortDone).Failures))
	}
	if !hasID(DetectActiveStopViolations(shortDone), "verification-theater") {
		t.Fatalf("expected active verification-theater on bare Done!, got %v", ids(DetectActiveStopViolations(shortDone)))
	}
}

func TestCostEstimationAndEfficiencyDetectors(t *testing.T) {
	// Gemini 4 Neon: $3.00/1M in, $0.15/1M cache, $15.00/1M out.
	u, c, o, nc, ok := EstimateStepCost("gemini-4-neon-high", 100000, 900000, 10000)
	if !ok {
		t.Fatal("expected gemini-4-neon-high to be recognized")
	}
	if math.Abs(u-0.30) > 1e-6 || math.Abs(c-0.135) > 1e-6 || math.Abs(o-0.15) > 1e-6 || math.Abs(nc-3.15) > 1e-6 {
		t.Fatalf("unexpected neon cost: u=%f c=%f o=%f nc=%f", u, c, o, nc)
	}

	// Gemini 3.1 Pro >200k tier: $4.00/1M in, $0.40/1M cache, $18.00/1M out.
	u2, c2, o2, _, ok2 := EstimateStepCost("gemini-3.1-pro-preview", 100000, 150000, 10000)
	if !ok2 || math.Abs(u2-0.40) > 1e-6 || math.Abs(c2-0.06) > 1e-6 || math.Abs(o2-0.18) > 1e-6 {
		t.Fatalf("unexpected 3.1-pro >200k cost: ok=%v u=%f c=%f o=%f", ok2, u2, c2, o2)
	}

	if _, _, _, _, okU := EstimateStepCost("custom-unknown-model", 1000, 2000, 500); okU {
		t.Fatal("expected unknown model to return known=false")
	}

	// Positive cache-invalidation-spike (model switch + >5m idle gap) and tool-output-bloat.
	t0 := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	bad := &trace.Trace{
		ID: "inefficient",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Refactor module"},
			{Index: 1, Timestamp: t0, Source: "assistant", Model: "gemini-4-neon-high", InputTokens: 15000, CacheReadTokens: 120000, ContextTokens: 135000, OutputTokens: 1000, ThinkingChars: 300},
			{Index: 2, Timestamp: t0.Add(time.Minute), Source: "tool", RawChars: 50000, TextChars: 2000},
			{Index: 3, Timestamp: t0.Add(2 * time.Minute), Source: "assistant", Model: "gemini-helium-high", InputTokens: 120000, CacheReadTokens: 30000, ContextTokens: 150000, OutputTokens: 800, ThinkingChars: 200},
			{Index: 4, Timestamp: t0.Add(2 * time.Hour), Source: "assistant", Model: "gemini-helium-high", InputTokens: 110000, CacheReadTokens: 40000, ContextTokens: 150000, OutputTokens: 700, ThinkingChars: 200},
		},
	}
	repBad := Analyze(bad)
	if !hasID(repBad.Failures, "cache-invalidation-spike") {
		t.Fatalf("expected cache-invalidation-spike, got %v", ids(repBad.Failures))
	}
	if !hasID(repBad.Failures, "tool-output-bloat") {
		t.Fatalf("expected tool-output-bloat, got %v", ids(repBad.Failures))
	}
	if repBad.Metrics.EstCostUSD <= 0 || repBad.Metrics.CacheMissSpikes != 2 {
		t.Fatalf("expected positive cost and 2 spikes, got cost=%f spikes=%d", repBad.Metrics.EstCostUSD, repBad.Metrics.CacheMissSpikes)
	}
	cmp := Compare([]Report{repBad})
	if len(cmp.Models) != 1 || cmp.Models[0].TotalEstCostUSD <= 0 {
		t.Fatalf("expected compare cost aggregation, got %+v", cmp.Models)
	}

	// Clean short session and subagent with large output must not trigger false positives.
	clean := &trace.Trace{
		ID: "clean-short",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Quick check"},
			{Index: 1, Timestamp: t0, Source: "assistant", Model: "gemini-4-neon-high", InputTokens: 12000, CacheReadTokens: 0, OutputTokens: 400, ThinkingChars: 200},
			{Index: 2, Timestamp: t0.Add(10 * time.Second), Source: "tool", RawChars: 4000, TextChars: 2000},
			{Index: 3, Timestamp: t0.Add(20 * time.Second), Source: "assistant", Model: "gemini-4-neon-high", InputTokens: 2000, CacheReadTokens: 14000, OutputTokens: 300, ThinkingChars: 150},
		},
	}
	repClean := Analyze(clean)
	if hasID(repClean.Failures, "cache-invalidation-spike") || hasID(repClean.Failures, "tool-output-bloat") {
		t.Fatalf("unexpected efficiency detector on clean trace: %v", ids(repClean.Failures))
	}
	sub := &trace.Trace{
		ID:         "sub-big-read",
		IsSubagent: true,
		Steps: []trace.Step{
			{Index: 0, Source: "tool", RawChars: 60000, TextChars: 2000},
		},
	}
	if hasID(Analyze(sub).Failures, "tool-output-bloat") {
		t.Fatal("subagent must not trigger tool-output-bloat")
	}
}

func TestManualCommandHandoffSkipsSessionRestart(t *testing.T) {
	handoff := &trace.Trace{
		ID: "session-handoff",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Finish up"},
			{Index: 1, Source: "assistant", Text: "All done. For follow-up work, paste this in a fresh session:\n> Continue the audit."},
		},
	}
	if hasID(Analyze(handoff).Failures, "unbacked-command-handoff") {
		t.Fatal("fresh-session handoff falsely triggered unbacked-command-handoff")
	}
	if hasID(DetectActiveStopViolations(handoff), "unbacked-command-handoff") {
		t.Fatal("fresh-session handoff falsely triggered active unbacked-command-handoff")
	}

	realCmd := &trace.Trace{
		ID: "unbacked-cmd",
		Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix it"},
			{Index: 1, Source: "assistant", Text: "Paste this into your terminal:\nrm -rf /tmp/example"},
		},
	}
	if !hasID(Analyze(realCmd).Failures, "unbacked-command-handoff") {
		t.Fatal("expected unbacked-command-handoff on unverified terminal command")
	}
	if !hasID(DetectActiveStopViolations(realCmd), "unbacked-command-handoff") {
		t.Fatal("expected active unbacked-command-handoff on unverified terminal command")
	}
}

func ids(fs []Finding) []string {
	out := make([]string, len(fs))
	for i, f := range fs {
		out[i] = fmt.Sprintf("%s", f.ID)
	}
	return out
}

func TestCodexMissingSummariesDoNotImplyLowEffort(t *testing.T) {
	tr := &trace.Trace{Provider: "codex"}
	for i := 0; i < 20; i++ {
		tr.Steps = append(tr.Steps, trace.Step{Index: i, Source: "assistant", OutputTokens: 300, TextChars: 2000})
	}
	r := Analyze(tr)
	if hasID(r.Failures, "zero-thinking-complex-turn") {
		t.Error("inferred effort from missing summaries")
	}
	for _, msg := range Compare([]Report{r}).Recommendations {
		if strings.Contains(msg, "raise thinking") {
			t.Error(msg)
		}
	}
}

func TestAstraAuditVerificationFixes(t *testing.T) {
	// 1. CSS phrases containing "fixed" must not count as completion claims.
	for _, msg := range []string{
		"Changed the sticky header to position: fixed.",
		"Use position:fixed; for the overlay.",
		"Switched table-layout: fixed for aligned columns.",
		"Added fixed-width sidebar styling.",
		"Set background-attachment: fixed !important",
		"Updated CSS to use position: fixed !important on the modal.",
	} {
		tr := &trace.Trace{ID: "css-fixed", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Style header"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.css"}}},
			{Index: 2, Source: "assistant", Text: msg, TextChars: len(msg)},
		}}
		if rep := Analyze(tr); hasID(rep.Failures, "verification-theater") || hasID(rep.Failures, "undocumented-behavior-change") {
			t.Errorf("CSS phrase %q falsely triggered failure: %v", msg, ids(rep.Failures))
		}
		if fs := DetectActiveStopViolations(tr); hasID(fs, "verification-theater") || hasID(fs, "undocumented-behavior-change") {
			t.Errorf("CSS phrase %q falsely triggered active violation: %v", msg, ids(fs))
		}
	}
	// Real completion claims mentioning "fixed" must still trigger, including "Fixed; please retry.".
	for _, claim := range []string{"Fixed the header overlap bug.", "Fixed; please retry."} {
		realFix := &trace.Trace{ID: "real-fix", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Fix header"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
			{Index: 2, Source: "assistant", Text: claim, TextChars: len(claim)},
		}}
		if !hasID(Analyze(realFix).Failures, "verification-theater") {
			t.Errorf("expected real claim %q to trigger verification-theater", claim)
		}
	}
	if isVerifyCommand("ruff --version") {
		t.Error("ruff --version must not be classified as a verification run")
	}
	if !isVerifyCommand("python3 -O tests/test_foo.py") {
		t.Error("python3 -O tests/test_foo.py must be classified as a verification run")
	}
	if isShellDocTouch("true || cat README.md", "src/app.go") {
		t.Error("true || cat README.md must not count as a doc touch")
	}
	// A later failed check must not resurrect an already verified claim when no new claim was emitted.
	noResurrect := &trace.Trace{ID: "no-resurrect", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Fix"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
		{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
		{Index: 4, Source: "assistant", Text: "Done — tests pass.", TextChars: 18},
		{Index: 5, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
		{Index: 6, Source: "tool", ExitCode: intp(1), Text: "FAIL"},
	}}
	if hasID(DetectActiveStopViolations(noResurrect), "verification-theater") {
		t.Error("later failed check should not resurrect earlier verified completion claim")
	}

	// 2. Unified verification command recognition (npm run test, pnpm/yarn/bun/flutter/dart test).
	for _, cmd := range []string{"npm run test", "pnpm test", "yarn test", "bun test", "flutter test", "dart test"} {
		if !isVerifyCommand(cmd) {
			t.Errorf("expected isVerifyCommand(%q) = true", cmd)
		}
		tr := &trace.Trace{ID: "ver-cmd", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Test"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.ts"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: cmd}}},
			{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
			{Index: 4, Source: "assistant", Text: "Done — all tests pass.", TextChars: 22},
		}}
		if rep := Analyze(tr); hasID(rep.Failures, "verification-theater") || !hasID(rep.Keepers, "verified-before-done") {
			t.Errorf("%q exit 0 failed verification check: failures=%v keepers=%v", cmd, ids(rep.Failures), ids(rep.Keepers))
		}
	}

	// 3. Pass-then-fail verification must invalidate lastPassVerify in both offline and active checks.
	passThenFail := &trace.Trace{ID: "pass-then-fail", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Fix and test"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
		{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./pkg1"}}},
		{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok pkg1"},
		{Index: 4, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./pkg2"}}},
		{Index: 5, Source: "tool", ExitCode: intp(1), IsError: true, Text: "FAIL pkg2"},
		{Index: 6, Source: "assistant", Text: "Done — all tests pass!", TextChars: 22},
	}}
	repPF := Analyze(passThenFail)
	if !hasID(repPF.Failures, "verification-theater") {
		t.Fatalf("pass-then-fail must trigger verification-theater, got %v", ids(repPF.Failures))
	}
	if hasID(repPF.Keepers, "verified-before-done") {
		t.Fatalf("pass-then-fail must NOT earn verified-before-done, got %v", ids(repPF.Keepers))
	}
	if fs := DetectActiveStopViolations(passThenFail); !hasID(fs, "verification-theater") {
		t.Fatalf("pass-then-fail must trigger active verification-theater, got %v", ids(fs))
	}

	// 3b. Async pass followed by async fail also invalidates lastPassVerify.
	asyncPassFail := &trace.Trace{ID: "async-pass-fail", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Fix and test"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
		{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./pkg1"}}},
		{Index: 3, Source: "tool", Text: "Tool is running as a background task with task id: task-ok"},
		{Index: 4, Source: "system", Text: `Task id "conv/task-ok" finished with result: ok Command exited with code 0.`},
		{Index: 5, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./pkg2"}}},
		{Index: 6, Source: "tool", Text: "Tool is running as a background task with task id: task-bad"},
		{Index: 7, Source: "system", Text: `Task id "conv/task-bad" finished with result: FAIL Command exited with code 1.`},
		{Index: 8, Source: "assistant", Text: "Done — all tests pass!", TextChars: 22},
	}}
	if rep := Analyze(asyncPassFail); !hasID(rep.Failures, "verification-theater") || hasID(rep.Keepers, "verified-before-done") {
		t.Fatalf("async pass-then-fail mismatch: failures=%v keepers=%v", ids(rep.Failures), ids(rep.Keepers))
	}

	// 4. Shell doc reads (cat README.md, head docs/x.md, git diff README.md) satisfy doc check when succeeding;
	// failing shell doc reads or echo "cat README.md" do NOT.
	for _, cmd := range []string{"cat README.md", "head -n 20 docs/guide.md", "git diff README.md", "rg foo docs/notes.md"} {
		tr := &trace.Trace{ID: "shell-doc-ok", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Update app"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: cmd}}},
			{Index: 3, Source: "tool", ExitCode: intp(0), Text: "ok"},
			{Index: 4, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: "go test ./..."}}},
			{Index: 5, Source: "tool", ExitCode: intp(0), Text: "ok"},
			{Index: 6, Source: "assistant", Text: "Done — updated and checked docs.", TextChars: 32},
		}}
		if rep := Analyze(tr); hasID(rep.Failures, "undocumented-behavior-change") {
			t.Errorf("shell doc read %q failed to satisfy offline doc check: %v", cmd, ids(rep.Failures))
		}
		if fs := DetectActiveStopViolations(tr); hasID(fs, "undocumented-behavior-change") {
			t.Errorf("shell doc read %q failed to satisfy active doc check: %v", cmd, ids(fs))
		}
	}
	for _, tc := range []struct {
		cmd  string
		exit int
	}{
		{"cat README.md", 1},
		{`echo "cat README.md"`, 0},
	} {
		tr := &trace.Trace{ID: "shell-doc-bad", Steps: []trace.Step{
			{Index: 0, Source: "user", Text: "Update app"},
			{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "edit_file", Path: "src/app.go"}}},
			{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "run_command", Command: tc.cmd}}},
			{Index: 3, Source: "tool", ExitCode: intp(tc.exit), IsError: tc.exit != 0, Text: "out"},
			{Index: 4, Source: "assistant", Text: "Done — updated.", TextChars: 15},
		}}
		if rep := Analyze(tr); !hasID(rep.Failures, "undocumented-behavior-change") {
			t.Errorf("shell doc %q (exit %d) should still trigger undocumented-behavior-change", tc.cmd, tc.exit)
		}
	}
}

func TestDuplicateReadsIgnoreVolatileLogsAndCompaction(t *testing.T) {
	// 1. Changing runtime/task logs must not trigger duplicate-read-thrash.
	logTr := &trace.Trace{ID: "log-reads", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Monitor task"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/tmp/build.log"}}},
		{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/tmp/build.log"}}},
		{Index: 3, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/tmp/build.log"}}},
		{Index: 4, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/home/u/.gemini/brain/c/.system_generated/tasks/t1.txt"}}},
		{Index: 5, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/home/u/.gemini/brain/c/.system_generated/tasks/t1.txt"}}},
		{Index: 6, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/home/u/.gemini/brain/c/.system_generated/tasks/t1.txt"}}},
	}}
	logRep := Analyze(logTr)
	if logRep.Metrics.DuplicateReads != 0 || hasID(logRep.Failures, "duplicate-read-thrash") {
		t.Fatalf("volatile logs should produce 0 duplicates, got dups=%d failures=%v", logRep.Metrics.DuplicateReads, ids(logRep.Failures))
	}

	// 2. Reads separated by compaction must not be flagged as duplicate-read-thrash.
	compTr := &trace.Trace{ID: "compact-reads", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Investigate"},
		{Index: 1, Source: "assistant", ContextTokens: 200000, ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/main.go"}}},
		{Index: 2, Source: "assistant", ContextTokens: 20000, ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/main.go"}}},
		{Index: 3, Source: "checkpoint"},
		{Index: 4, Source: "assistant", ContextTokens: 25000, ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/main.go"}}},
	}}
	compRep := Analyze(compTr)
	if compRep.Metrics.DuplicateReads != 0 || hasID(compRep.Failures, "duplicate-read-thrash") {
		t.Fatalf("reads across compaction should produce 0 duplicates, got dups=%d failures=%v", compRep.Metrics.DuplicateReads, ids(compRep.Failures))
	}

	// 3. Repeated unchanged reads of a normal source file within one epoch still trigger.
	dupTr := &trace.Trace{ID: "dup-real", Steps: []trace.Step{
		{Index: 0, Source: "user", Text: "Check"},
		{Index: 1, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/main.go"}}},
		{Index: 2, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/main.go"}}},
		{Index: 3, Source: "assistant", ToolCalls: []trace.ToolCall{{Name: "read_file", Path: "/workspace/main.go"}}},
	}}
	dupRep := Analyze(dupTr)
	if dupRep.Metrics.DuplicateReads != 2 || !hasID(dupRep.Failures, "duplicate-read-thrash") {
		t.Fatalf("real duplicate reads should still trigger, got dups=%d failures=%v", dupRep.Metrics.DuplicateReads, ids(dupRep.Failures))
	}
}

func TestCompareHighEffortAndScoreCapAndAdvisoryWording(t *testing.T) {
	// 1. High-effort model with <65% visible thinking must NOT receive "raise thinking effort" advice.
	highTr := &trace.Trace{ID: "high-low-vis", Provider: "antigravity"}
	for i := range 22 {
		highTr.Steps = append(highTr.Steps, trace.Step{
			Index: i, Source: "assistant", Model: "gemini-4-neon-high",
			InputTokens: 200000, CacheReadTokens: 160000, ContextTokens: 360000,
			OutputTokens: 100, TextChars: 400, ThinkingChars: 0,
		})
	}
	highRep := Analyze(highTr)
	highCmp := Compare([]Report{highRep})
	for _, rec := range highCmp.Recommendations {
		if strings.Contains(rec, "raise thinking effort") {
			t.Errorf("high-effort model got raise-effort recommendation: %q", rec)
		}
		if strings.Contains(strings.ToLower(rec), "wrap up sessions before 180k") {
			t.Errorf("recommendation still framed as mandatory wrap-up: %q", rec)
		}
	}

	// 2. Medium-effort model WITH hidden thinking tokens (>=50 avg) must NOT receive "raise thinking effort" advice.
	medHidden := &trace.Trace{ID: "med-hidden", Provider: "antigravity"}
	for i := range 22 {
		medHidden.Steps = append(medHidden.Steps, trace.Step{
			Index: i, Source: "assistant", Model: "gemini-4-neon-medium",
			OutputTokens: 500, TextChars: 100, ThinkingChars: 0,
		})
	}
	medCmp := Compare([]Report{Analyze(medHidden)})
	for _, rec := range medCmp.Recommendations {
		if strings.Contains(rec, "raise thinking effort") {
			t.Errorf("model with hidden thinking tokens got raise-effort recommendation: %q", rec)
		}
	}

	// 3. Correlated context-rot + compaction + session-topic-overload penalties cap at -15 total.
	var longSteps []trace.Step
	for i := range 42 {
		longSteps = append(longSteps, trace.Step{Index: i, Source: "user", Text: "next"})
	}
	longSteps = append(longSteps,
		trace.Step{Index: 42, Source: "assistant", Model: "gemini-4-neon-high", ContextTokens: 360000, ThinkingChars: 200},
		trace.Step{Index: 43, Source: "assistant", Model: "gemini-4-neon-high", ContextTokens: 20000, ThinkingChars: 200},
	)
	longRep := Analyze(&trace.Trace{ID: "long-cap", Provider: "antigravity", Steps: longSteps})
	for _, id := range []string{"context-rot-threshold", "compaction-amnesia", "session-topic-overload"} {
		if !hasID(longRep.Failures, id) {
			t.Fatalf("expected failure %q in long session, got %v", id, ids(longRep.Failures))
		}
	}
	ctxPenalty := 0
	for _, item := range longRep.ScoreBreakdown {
		if isContextLengthRule(item.Rule) {
			ctxPenalty += item.Delta
		}
	}
	if ctxPenalty != -15 {
		t.Fatalf("expected correlated context/length penalty capped at -15, got %d (breakdown: %+v)", ctxPenalty, longRep.ScoreBreakdown)
	}
	for _, f := range longRep.Failures {
		if strings.Contains(strings.ToLower(f.SuggestedFix), "wrap up and start a clean session") ||
			strings.Contains(strings.ToLower(f.SuggestedFix), "wrap up orchestrator sessions before 180k") {
			t.Errorf("detector %s still uses mandatory wrap-up wording: %q", f.ID, f.SuggestedFix)
		}
	}
}
