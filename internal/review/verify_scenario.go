package review

import (
	"os"
	"path/filepath"
	"strings"
)

// Keep read-only device evidence separate from tests of the launch repo.
func evidenceDir(dir, request, reply string) bool {
	m := rx(`^([a-z][\w-]{2,})[-_]qa$`).FindStringSubmatch(strings.ToLower(filepath.Base(dir)))
	if m == nil {
		return false
	}
	named := rx(`(?:^|[^\w-])` + m[1] + `(?:$|[^\w-])`)
	if !named.MatchString(strings.ToLower(request)) || !named.MatchString(strings.ToLower(reply)) {
		return false
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil || real != dir {
		return false
	}
	for {
		if _, err := os.Lstat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
			return false
		}
		if dir == filepath.Dir(dir) {
			return true
		}
		dir = filepath.Dir(dir)
	}
}

func scenarioCommand(c Command, base, request, reply string) (Command, bool) {
	parts := ShellSteps(policyNoHeredoc(c.Command))
	if len(parts) == 0 {
		return Command{}, false
	}
	strict := rx(`^set -e[Cuo]*(?: pipefail)?$`).MatchString(strings.TrimSpace(parts[0].Text))
	cwd := absAt(base, c.Cwd)
	for i, part := range parts {
		step := strings.TrimSpace(part.Text)
		if part.After != "" && part.After != ";" && part.After != "\n" && part.After != "&&" {
			break
		}
		if i == 0 && strict {
			continue
		}
		if rx(`^(?:umask [0-7]+|mkdir (?:\$HOME)?[\w./-]+|cat\s*>\s*[\w.-]+\s*<<['"]?\w+['"]?)$`).MatchString(step) {
			continue
		}
		if rx(`^cd\b`).MatchString(step) {
			m := rx(`^cd\s+((?:\$HOME)?/[\w./-]+)$`).FindStringSubmatch(step)
			if m == nil || (!strict && part.After != "&&") {
				break
			}
			cwd = m[1]
			if strings.HasPrefix(cwd, "$HOME/") {
				home, err := os.UserHomeDir()
				if err != nil {
					break
				}
				cwd = home + cwd[5:]
			}
			cwd = filepath.Clean(cwd)
			continue
		}
		m := rx(`^python3? (?:\./)?verify(-results)?\.py((?: [\w-]+)*)$`).FindStringSubmatch(step)
		if m == nil || (!strict && part.After != "") || !evidenceDir(cwd, request, reply) {
			break
		}
		if part.After != "" && (m[1] == "" || i+2 != len(parts) || !rx(`^python3? - <<['"]?\w+['"]?$`).MatchString(strings.TrimSpace(parts[i+1].Text))) {
			break
		}
		if *c.ExitCode == 0 && rx(`(?i)\b(?:FAIL(?:ED)?|SKIP(?:PED)?|mock|fake|stub)\b`).MatchString(c.OutputSample) {
			break
		}
		c.Cwd, c.Command = cwd, step
		return c, true
	}
	return Command{}, false
}

func scenarioPass(step, out string) bool {
	for i, name := range strings.Fields(step) {
		if i >= 2 && strings.Contains("\n"+strings.ReplaceAll(out, "\r\n", "\n")+"\n", "\n"+name+" PASS\n") {
			return true
		}
	}
	return false
}

func scenarioRuns(s Session, start int64) []verificationRun {
	if len(s.UserPrompts) == 0 || len(s.AssistantMessages) == 0 {
		return nil
	}
	var runs []verificationRun
	var summaries []Command
	dir := ""
	for i, c := range s.Commands {
		if stamp(c.Timestamp) < start || c.ExitCode == nil || !rx(`\bverify(?:-results)?\.py\b`).MatchString(c.Command) {
			continue
		}
		v, ok := scenarioCommand(c, s.Cwd, s.UserPrompts[len(s.UserPrompts)-1].Text, s.AssistantMessages[len(s.AssistantMessages)-1].Text)
		if !ok {
			continue
		}
		if dir != "" && dir != v.Cwd {
			return nil
		}
		dir = v.Cwd
		if strings.Contains(v.Command, "verify-results.py") && *v.ExitCode == 0 {
			summaries = append(summaries, v)
			continue
		}
		result := "passed"
		if *v.ExitCode != 0 {
			result = "failed"
		}
		runs = append(runs, verificationRun{i, v, "test", result})
	}
	var accepted []verificationRun
	for _, run := range runs {
		c := run.command
		if run.result == "failed" {
			accepted = append(accepted, run)
			continue
		}
		if !scenarioPass(c.Command, c.OutputSample) {
			continue
		}
		names := strings.Fields(c.Command)[2:]
		covers := func(out string, summary bool) bool {
			lines := "\n" + strings.ReplaceAll(out, "\r\n", "\n") + "\n"
			for _, name := range names {
				line := name + " PASS"
				if summary {
					line = "PASS " + name
				}
				if !strings.Contains(lines, "\n"+line+"\n") {
					return false
				}
			}
			return true
		}
		if covers(c.OutputSample, false) {
			accepted = append(accepted, run)
			continue
		}
		if !strings.Contains(c.OutputSample, "\n[truncated command output]\n") {
			continue
		}
		end := stamp(c.CompletedAt)
		if end == 0 {
			end = stamp(c.Timestamp)
		}
		for _, summary := range summaries {
			if stamp(summary.Timestamp) >= end && covers(summary.OutputSample, true) {
				run.command.CompletedAt = summary.CompletedAt
				if run.command.CompletedAt == "" {
					run.command.CompletedAt = summary.Timestamp
				}
				accepted = append(accepted, run)
				break
			}
		}
	}
	return accepted
}
