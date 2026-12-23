package review

import "testing"

func TestMergedCheckout(t *testing.T) {
	const before = "2026-01-01T00:00:01Z"
	const merge = "2026-01-01T00:00:02Z"
	const after = "2026-01-01T00:00:03Z"
	for _, tc := range []struct {
		name   string
		mutate func(*Session, *Repo)
		want   bool
	}{
		{"accepts post-merge run", func(*Session, *Repo) {}, true},
		{"rejects unrelated checkout", func(s *Session, _ *Repo) { s.Commands[2].Cwd = "/other" }, false},
		{"rejects failed merge", func(s *Session, _ *Repo) { s.Commands[1].ExitCode = ptr(1) }, false},
		{"rejects competing merges", func(s *Session, _ *Repo) { s.Commands = append(s.Commands, s.Commands[1]) }, false},
		{"rejects unmapped branch", func(s *Session, _ *Repo) { s.Commands[1].Command = "git -C ../sampleapp merge --ff-only other" }, false},
		{"rejects pre-merge run", func(s *Session, _ *Repo) { s.Commands[2].Timestamp = before }, false},
		{"rejects dirty launch folder", func(_ *Session, r *Repo) { r.Status = " M file.ts" }, false},
		{"rejects mixed patch", func(s *Session, _ *Repo) { s.ToolCalls[0].ArgumentsSample += "\n*** Add File: local.ts" }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := Session{Cwd: "/launch", TargetID: "test", UserPrompts: []Text{{Timestamp: before, Text: "Go for it."}},
				AssistantMessages: []Text{{Timestamp: "2026-01-01T00:00:04Z", Text: "Fixed sampleapp. TypeScript tests passed."}},
				ToolCalls:         []Tool{{Timestamp: before, Name: "apply_patch", ArgumentsSample: "*** Update File: ../work/file.ts"}},
				Commands: []Command{
					{Timestamp: before, Command: "cd ../sampleapp && git worktree add -b fix ../work HEAD", ExitCode: ptr(0)},
					{Timestamp: merge, Command: "git -C ../sampleapp merge --ff-only fix", ExitCode: ptr(0)},
					{Timestamp: after, Command: "npm test", Cwd: "/sampleapp", ExitCode: ptr(0), OutputSample: "✔ rejects invalid input"},
				}}
			r := Repo{}
			tc.mutate(&s, &r)
			_, decisions := Verify(s, r)
			if len(decisions) != 1 || (decisions[0].Status == "verified") != tc.want {
				t.Fatalf("unexpected decisions %v", decisions)
			}
		})
	}
}
