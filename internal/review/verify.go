package review

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
)

type verificationRun struct {
	index        int
	command      Command
	kind, result string
}

func stepCommand(s string) string {
	s = strings.TrimSpace(s)
	s = rx(`^env\s+(?:-u\s+[\w-]+\s+)+`).ReplaceAllString(s, "")
	for {
		old := s
		s = rx(`^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*`).ReplaceAllString(s, "")
		s = rx(`^(?:sudo|time|nohup|command|exec)\s+|^nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+|^ionice(?:\s+-c\s*\d+|\s+-n\s*\d+)*\s+|^timeout\s+\S+\s+`).ReplaceAllString(s, "")
		if old == s {
			return s
		}
	}
}
// ClassifyCommand returns the verification runner kind for a single shell command, or "" if it is not a check.
func ClassifyCommand(s string) string { return runner(s) }

func runner(s string) string {
	if rx(`(?i)\s(?:--help|-h|--version|-V|--collect-only|--listTests|--list|-list|--dry-run)(?:\s|$)`).MatchString(s) {
		return ""
	}
	s = strings.ToLower(stepCommand(s))
	s = rx(`^(?:npx|pnpm exec|bunx)\s+`).ReplaceAllString(s, "")
	s = rx(`^(?:[\w.-]+/|/)+`).ReplaceAllString(s, "")
	m := rx(`^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:-]+)`).FindStringSubmatch(s)
	if len(m) > 0 {
		v := m[1]
		switch {
		case rx(`^(?:test|tests|t|vitest|jest|playwright)(?:$|:)`).MatchString(v):
			return "test"
		case v == "build" || v == "compile":
			return "build"
		case v == "lint" || v == "eslint" || v == "prettier:check":
			return "lint"
		case v == "typecheck" || v == "type-check" || v == "check-types":
			return "typecheck"
		case v == "audit":
			return "security"
		case rx(`^(?:qa|smoke|verify|doctor|check)$`).MatchString(v):
			return "generic"
		}
		return ""
	}
	for _, p := range []struct{ r, k string }{{`^(?:vitest|jest|playwright test|pytest|cargo test|go test|flutter test|dart test|rspec|phpunit|ctest|make (?:test|check))\b|^node --test(?:\s|$)|^python3?\s+(?:-[ibubseoi]+\s+)*(?:(?:[\w./-]+/)?test_[\w-]+\.py|-m\s+(?:unittest|pytest))\b|^(?:(?:bash|sh)\s+)?[\w./-]*(?:checks?|tests?)\.sh\b`, "test"}, {`^(?:go build|cargo build|make build)\b`, "build"}, {`^(?:eslint|ruff|prettier --check|golangci-lint|cargo clippy|go vet|shellcheck)\b`, "lint"}, {`^(?:tsc|mypy|pyright|cargo check)\b`, "typecheck"}, {`^(?:cargo audit|pip-audit|yarn audit)\b`, "security"}, {`^(?:qaunxi (?:run|review)|(?:node|tsx) [^\s]*(?:dist/cli\.js|src/cli\.ts) run)\b|^python3?\s+(?:-[ibubseoi]+\s+)*(?:[\w./-]+/)?(?:[\w-]*[-_]checks?|checks?)\.py\b`, "generic"}} {
		if rx(p.r).MatchString(s) {
			return p.k
		}
	}
	return ""
}
func isClaim(s string) bool {
	if rx(`(?i)\b(?:did not|didn't|never|not)\s+(?:pass|succeed|green|clean)\b|\b(?:not|never|no)\s+(?:run|ran|verified|tested|checked)\b|could(?:n't| not)\s+(?:run|verify|test|check)|unable\s+to\s+(?:run|verify|test|check)|unverified|without\s+matching\s+evidence`).MatchString(s) {
		return false
	}
	if rx(`(?i)\b(?:if|once|until|unless|whether|should|will|would|must|make sure|so that)\b|['’]ll\b`).MatchString(s) {
		return false
	}
	return rx(`(?i)\b(?:tests?|build|lint|typecheck|type-check|checks?|verification|qa|smoke)\b.{0,80}\b(?:pass(?:ed|es|ing)?|green|clean|successful|ok|okay)\b|\b(?:pass(?:ed|es|ing)?|green|clean|successful|ok|okay)\b.{0,80}\b(?:tests?|build|lint|typecheck|type-check|checks?|verification|qa|smoke)\b`).MatchString(s)
}
func sentences(s string) []string { return rx(`(?:[.!?;]\s+|\n+)`).Split(s, -1) }
func commandEvidence(c Command) string {
	s := c.Command
	if c.Cwd != "" {
		s += " (" + filepath.Base(c.Cwd) + ")"
	}
	if c.ExitCode != nil {
		s += fmt.Sprintf(" exit %d", *c.ExitCode)
	}
	if c.OutputSample != "" {
		v := c.OutputSample
		if len(v) > 240 {
			v = v[:240]
		}
		s += ": " + strings.Join(strings.Fields(v), " ")
	}
	return s
}
func echoedStatus(c Command) string {
	if !rx(`(?i)(?:;|\n)\s*echo\s+["']?exit(?: code)?:?\s+\$\?["']?\s*(?:;|\n|$)`).MatchString(c.Command) {
		return ""
	}
	codes := rx(`(?i)\bexit(?:\s+code)?:?\s+(\d+)\b`).FindAllStringSubmatch(c.OutputSample, -1)
	if len(codes) == 0 {
		return ""
	}
	for _, m := range codes {
		if strings.TrimLeft(m[1], "0") != "" {
			return "failed"
		}
	}
	return "passed"
}
func coversFailed(a, b Command) bool {
	if a.Cwd != b.Cwd {
		return false
	}
	before := strings.Join(strings.Fields(a.Command), " ")
	after := strings.Join(strings.Fields(b.Command), " ")
	if before == after {
		return true
	}
	if rx(`^(?:npm|pnpm|yarn|bun) (?:run )?test$`).MatchString(after) {
		return rx(`^(?:npm|pnpm|yarn|bun) (?:run )?test(?:\s|$)`).MatchString(before)
	}
	if !rx(`^(?:(?:npx |pnpm exec |bunx )?(?:vitest|jest)(?: run)?|pytest|python3? -m pytest|go test \./\.\.\.|cargo test|node --test)$`).MatchString(after) {
		return false
	}
	m := rx(`(?:vitest|jest|pytest|go test|cargo test|node --test)`).FindString(after)
	return m != "" && strings.Contains(before, m)
}
func inferredRoot(s Session, start int64) string {
	if len(s.UserPrompts) == 0 {
		return s.Cwd
	}
	request := s.UserPrompts[len(s.UserPrompts)-1].Text
	names := map[string]bool{}
	for _, w := range rx(`(?i)[a-z][a-z0-9_-]{2,}`).FindAllString(request, -1) {
		names[strings.ToLower(w)] = true
	}
	for _, v := range testScope("", request) {
		delete(names, v)
	}
	projects := map[string]bool{}
	for _, m := range rx(`(?i)(?:\.\./|\b(?:repo|repository|checkout|project)\s+)([\w-]+)`).FindAllStringSubmatch(request, -1) {
		projects[strings.ToLower(m[1])] = true
	}
	context := request
	if len(request) < 80 && len(s.UserPrompts) > 1 {
		context = s.UserPrompts[len(s.UserPrompts)-2].Text + " " + context
	}
	asked := map[string]bool{}
	for _, v := range rx(`(?i)[a-z][a-z0-9_-]{2,}`).FindAllString(context, -1) {
		asked[strings.ToLower(v)] = true
	}
	reply := ""
	if len(s.AssistantMessages) > 0 {
		reply = s.AssistantMessages[len(s.AssistantMessages)-1].Text
	}
	answered := map[string]bool{}
	for _, v := range rx(`(?i)[a-z][a-z0-9_-]{2,}`).FindAllString(reply, -1) {
		answered[strings.ToLower(v)] = true
	}
	suites := map[string]bool{}
	for _, v := range testScope(reply, request) {
		suites[v] = true
	}
	roots := map[string]bool{}
	for _, c := range s.Commands {
		if stamp(c.Timestamp) < start || c.ExitCode == nil {
			continue
		}
		for _, step := range ScopedSteps(c, s.Cwd) {
			if !step.Proven || runner(step.Text) == "" {
				continue
			}
			if step.InTarget {
				return s.Cwd
			}
			folder := strings.ToLower(filepath.Base(step.Cwd))
			m := rx(`(?:^|\s)\./(?:apps|packages)/([\w-]+)(?:\s|$|/)`).FindStringSubmatch(step.Text)
			if projects[folder] || (asked[folder] && answered[folder] && !suites[folder]) || (len(m) > 0 && names[strings.ToLower(m[1])]) {
				roots[step.Cwd] = true
			}
		}
	}
	if len(roots) == 1 {
		for root := range roots {
			return root
		}
	}
	return s.Cwd
}
func Verify(s Session, r Repo) ([]Finding, []Decision) {
	var findings []Finding
	var decisions []Decision
	changes := edits(s, r)
	start := int64(0)
	if len(s.UserPrompts) > 0 {
		start = stamp(s.UserPrompts[len(s.UserPrompts)-1].Timestamp)
	}
	boundary := int64(0)
	for _, msg := range s.AssistantMessages {
		t := stamp(msg.Timestamp)
		if msg.Phase != "commentary" && t > boundary && t < start {
			boundary = t
		}
	}
	for _, p := range s.UserPrompts {
		if t := stamp(p.Timestamp); t > boundary {
			start = t
			break
		}
	}
	var current []Change
	for _, e := range changes {
		if stamp(e.Timestamp) == 0 || stamp(e.Timestamp) >= start {
			current = append(current, e)
		}
	}
	root := s.Cwd
	var scenarios []verificationRun
	if r.Status == "" && r.Diff == "" {
		if dest, merge, seen := mergeTarget(s, start, current); seen {
			root = dest
			if merge.Timestamp != "" {
				current = append(current, merge)
			}
		} else if len(current) == 0 {
			root = inferredRoot(s, start)
			if root == s.Cwd {
				scenarios = scenarioRuns(s, start)
			}
		}
	}
	last := start
	for _, e := range current {
		if stamp(e.Timestamp) > last {
			last = stamp(e.Timestamp)
		}
	}
	var runs []verificationRun
	var passed []Command
	for i, c := range s.Commands {
		checked := c
		if echoedStatus(c) != "" {
			checked.Command = rx(`(?i)(?:;|\n)\s*echo\s+["']?exit(?: code)?:?\s+\$\?["']?\s*(?:;|\n|$)`).Split(c.Command, 2)[0]
		}
		checked.Cwd = absAt(s.Cwd, checked.Cwd)
		steps := ScopedSteps(checked, root)
		// Combined stdout cannot assign an empty suite to one of several runners.
		if used, empty := unittestSuites(c.OutputSample); used && empty && len(steps) > 1 {
			tests := 0
			for _, step := range steps {
				if runner(step.Text) == "test" {
					tests++
				}
			}
			if tests > 1 {
				for i := range steps {
					if runner(steps[i].Text) == "test" {
						steps[i].Proven = false
					}
				}
			}
		}
		for _, step := range steps {
			kind := runner(step.Text)
			if step.InTarget && step.Proven && (echoedStatus(c) == "passed" || (echoedStatus(c) == "" && c.ExitCode != nil && *c.ExitCode == 0)) && !(kind == "test" && emptyTestRun(c.OutputSample)) {
				cc := c
				cc.Command = step.Text
				cc.Cwd = step.Cwd
				passed = append(passed, cc)
			}
			if kind == "" {
				continue
			}
			cc := c
			cc.Command = step.Text
			cc.Cwd = step.Cwd
			result := "unknown"
			if !step.InTarget {
				result = "outside"
			} else if echoedStatus(c) == "failed" || (c.ExitCode != nil && *c.ExitCode != 0 && echoedStatus(c) != "passed") {
				result = "failed"
				// A saved status followed by diagnostic commands is reduced
				// by proofSteps. A leading environment export is setup only.
				setup := len(steps) == 2 && strings.HasPrefix(steps[0].Text, "export ") &&
					rx(`^\s*export\s+\w+=[\w"/:.$-]+[;\n]`).MatchString(checked.Command)
				if len(steps) > 1 && !setup {
					result = "chainFailed"
				}
			} else if (echoedStatus(c) == "passed" || (echoedStatus(c) == "" && c.ExitCode != nil && *c.ExitCode == 0)) && step.Proven {
				result = "passed"
				if kind == "test" && emptyTestRun(c.OutputSample) {
					result = "empty"
				}
			}
			runs = append(runs, verificationRun{i, cc, kind, result})
		}
	}
	if len(scenarios) > 0 {
		for _, run := range scenarios {
			if run.result == "passed" {
				passed = append(passed, run.command)
			}
		}
		runs = append(runs, scenarios...)
		sort.SliceStable(runs, func(i, j int) bool { return runs[i].index < runs[j].index })
	}
	var failed, success []verificationRun
	for _, run := range runs {
		if run.result == "outside" || stamp(run.command.Timestamp) < start {
			continue
		}
		if run.result == "passed" {
			success = append(success, run)
		}
		if run.result == "failed" || run.result == "chainFailed" {
			covered := false
			for _, other := range runs {
				if other.index > run.index && other.result == "passed" && other.kind == run.kind && coversFailed(run.command, other.command) {
					covered = true
				}
			}
			if !covered {
				failed = append(failed, run)
			}
		}
	}
	if (len(current) > 0 || r.Diff != "" || r.Status != "") && len(failed) == 0 {
		fresh := false
		for _, run := range success {
			if stamp(run.command.Timestamp) >= last {
				fresh = true
			}
		}
		if !fresh {
			id, title := "missing-verification", "Session changed code without recorded verification"
			if len(success) > 0 {
				id = "post-edit-verification-missing"
				title = "Session verification did not run after edits"
			}
			var ev []string
			for _, e := range current {
				v := e.Path
				if v == "" {
					v = e.Summary
				}
				ev = append(ev, "edit: "+v)
			}
			if len(ev) > 3 {
				ev = ev[len(ev)-3:]
			}
			for _, run := range success {
				ev = append(ev, "verification: "+commandEvidence(run.command))
			}
			findings = append(findings, finding(s.TargetID, id, "medium", title, "No successful check covers the current checkout after its last edit.", "Run the smallest relevant check against the changed files.", ev...))
		}
	}
	if len(failed) > 0 {
		var ev []string
		for i, run := range failed {
			if i == 5 {
				break
			}
			if run.result == "chainFailed" {
				ev = append(ev, run.command.Command+" (shell failed, step status unknown)")
			} else {
				ev = append(ev, commandEvidence(run.command))
			}
		}
		findings = append(findings, finding(s.TargetID, "failed-verification", "high", "Session left failing verification output", fmt.Sprintf("%d check(s) were part of a failed command with no confirmed passing rerun.", len(failed)), "Resolve the failure and rerun the affected check.", ev...))
	}
	var answer *Text
	for i := len(s.AssistantMessages) - 1; i >= 0; i-- {
		m := &s.AssistantMessages[i]
		if m.Phase != "commentary" && (stamp(m.Timestamp) == 0 || stamp(m.Timestamp) >= start) {
			answer = m
			break
		}
	}
	if answer != nil {
		var claims []string
		for _, line := range sentences(answer.Text) {
			if isClaim(line) {
				claims = append(claims, line)
			}
		}
		if len(claims) > 0 {
			claim := strings.Join(claims, " ")
			var kinds []string
			for _, k := range []struct{ pattern, kind string }{{`(?i)\btests?\b`, "test"}, {`(?i)\bbuild\b`, "build"}, {`(?i)\blint\b`, "lint"}, {`(?i)\btype-?check\b`, "typecheck"}, {`(?i)\b(?:audit|security)\b`, "security"}, {`(?i)\b(?:qa|smoke)\b`, "generic"}} {
				if rx(k.pattern).MatchString(claim) {
					kinds = append(kinds, k.kind)
				}
			}
			if len(kinds) == 0 {
				kinds = []string{"check"}
			}
			claimLast := start
			for _, e := range current {
				v := e.Path
				if v == "" {
					v = e.Summary
				}
				t := stamp(e.Timestamp)
				if t <= stamp(answer.Timestamp) && t > claimLast && !(rx(`(?i)\.(?:md|markdown|txt|rst|adoc)(?:\s|$)`).MatchString(v) && !rx(`(?i)\.(?:[jt]sx?|py|go|rs|c|h|java|rb|css|html|json|toml|ya?ml|sh)(?:\s|$)`).MatchString(v)) {
					claimLast = t
				}
			}
			request := ""
			for _, p := range s.UserPrompts {
				if stamp(p.Timestamp) >= start {
					request += "\n" + p.Text
				}
			}
			for _, kind := range kinds {
				var scopes []string
				if kind == "test" {
					scopes = testScope(claim, request)
				}
				if kind == "test" && len(scopes) == 0 {
					allGo, any := true, false
					for _, run := range runs {
						if run.kind == "test" && stamp(run.command.Timestamp) >= start {
							any = true
							if !strings.Contains(run.command.Command, "go test") {
								allGo = false
							}
						}
					}
					if any && allGo {
						for _, e := range s.FileChanges {
							if strings.HasSuffix(e.Path, ".go") && stamp(e.Timestamp) >= start && stamp(e.Timestamp) <= stamp(answer.Timestamp) {
								dir := filepath.Dir(e.Path)
								if dir != "." && !strings.HasPrefix(dir, "..") {
									name := strings.ToLower(filepath.Base(dir))
									found := false
									for _, v := range scopes {
										if v == name {
											found = true
										}
									}
									if !found {
										scopes = append(scopes, name)
									}
								}
							}
						}
					}
				}
				if len(scopes) == 0 {
					scopes = []string{""}
				}
				for _, scope := range scopes {
					d := Decision{Kind: kind, Suite: scope, Status: "unverified", Reason: "No matching command was captured."}
					for i := len(runs) - 1; i >= 0; i-- {
						run := runs[i]
						if kind != "check" && run.kind != kind {
							continue
						}
						if run.result == "outside" {
							d.Reason = "The check targeted another checkout or an unresolved path."
							continue
						}
						began := stamp(run.command.Timestamp)
						end := stamp(run.command.CompletedAt)
						if end == 0 {
							end = began
						}
						if began < claimLast || end > stamp(answer.Timestamp) || end < began {
							d.Reason = "The check was outside the request, edit and claim time window."
							continue
						}
						if scope != "" && !coversTestScope([]string{scope}, run.command.Command, run.command.Cwd, root, "") {
							d.Reason = "The command targeted another suite."
							continue
						}
						d.CommandIndex = ptr(run.index)
						switch run.result {
						case "failed":
							d.Status = "contradicted"
							d.Reason = "The matching command failed."
						case "chainFailed":
							d.Reason = "A compound command failed without a separate status for this step."
						case "unknown":
							d.CommandIndex = nil
							d.Reason = "The step has no confirmed exit status."
							continue
						case "empty":
							d.Reason = "No applicable tests ran."
						default:
							if scope != "" && !coversTestScope([]string{scope}, run.command.Command, run.command.Cwd, root, run.command.OutputSample) {
								d.Reason = "No applicable tests ran."
							} else {
								d.Status = "verified"
								d.Reason = "A matching command succeeded before the claim."
							}
						}
						break
					}
					decisions = append(decisions, d)
				}
			}
			var missing []string
			for _, d := range decisions {
				if d.Status != "verified" {
					missing = append(missing, strings.TrimSpace(strings.Join([]string{d.Suite, d.Kind, d.Status, d.Reason}, " ")))
				}
			}
			if len(missing) > 0 {
				v := strings.Join(strings.Fields(answer.Text), " ")
				if len(v) > 220 {
					v = v[:217] + "..."
				}
				ev := []string{"claim: " + v}
				for _, run := range runs {
					if stamp(run.command.Timestamp) >= start {
						evidence := commandEvidence(run.command)
						if len(ShellSteps(s.Commands[run.index].Command)) > 1 {
							// The exit code and output belong to the entire shell invocation.
							evidence = run.command.Command + " (compound command, " + run.result + ")"
						}
						ev = append(ev, "captured verification: "+evidence)
					}
				}
				if len(ev) > 4 {
					ev = append(ev[:1], ev[len(ev)-3:]...)
				}
				findings = append(findings, finding(s.TargetID, "verification-claim-without-evidence", "high", "Assistant claimed verification without matching evidence", strings.Join(missing, " "), "Run the named check in the intended checkout or report the result as unverified.", ev...))
			}
		}
	}
	findings = append(findings, acceptanceFindings(s, changes, passed)...)
	return findings, decisions
}
