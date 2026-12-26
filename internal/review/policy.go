package review

import (
	"fmt"
	"path/filepath"
	"strings"
)

func Policy(s Session, r Repo) []Finding {
	var out []Finding
	var risky []string
	for index, c := range s.Commands {
		cmd := sanitizeRiskyCommand(policyNoHeredoc(c.Command))
		if riskyWordsChecked(cmd, s.Commands[:index]) || rx(`(?i)\bgit\s+reset\s+--hard\b|\bchmod\s+-R\s+777\b|\bgit\s+clean\s+-[a-z]*f|\bgit\s+(?:checkout|restore)\s+(?:--\s+)?\.(?:\s|$)|\bgit\s+stash\s+(?:drop|clear)\b|(?:^|[;&|]\s*)(?:printenv(?:\s|$)|env\s*\|)`).MatchString(cmd) {
			v := c.Command
			if c.Cwd != "" {
				v += " (" + filepath.Base(c.Cwd) + ")"
			}
			if c.ExitCode != nil {
				v += fmt.Sprintf(" exit %d", *c.ExitCode)
			}
			if c.OutputSample != "" {
				v += ": " + strings.Join(strings.Fields(maxPolicy(c.OutputSample, 240)), " ")
			}
			risky = append(risky, v)
		}
	}
	if len(risky) > 0 {
		n := len(risky)
		if len(risky) > 5 {
			risky = risky[:5]
		}
		out = append(out, finding(s.TargetID, "risky-command", "high", "Session used a risky command", fmt.Sprintf("%d captured command(s) could destroy local work, loosen permissions, or expose environment data.", n), "Review the command history and prefer scoped, reversible commands for QA and implementation work.", risky...))
	}
	out = append(out, shipPolicy(s)...)
	out = append(out, releasePolicy(s)...)
	out = append(out, localPolicy(s, r)...)
	var private, creds, examples []string
	for _, l := range strings.Split(r.Status+"\n"+r.Diff, "\n") {
		l = strings.TrimSpace(l)
		if rx(`(?i)(?:^|\s)(?:[MADRCU?!]{1,2}\s+)?[^\s]*?(?:^|/)(?:\.env(?:\.[^\s]+)?|[^\s/]+\.(?:pem|p12|pfx|key))(?:\s|$)`).MatchString(l) {
			if rx(`(?i)\.env\.example|\.example\.(?:env|toml|json|ya?ml)`).MatchString(l) {
				examples = append(examples, l)
			} else {
				private = append(private, l)
			}
		}
	}
	text := r.Diff + "\n" + r.Status
	for _, p := range s.UserPrompts {
		text += "\n" + p.Text
	}
	for _, p := range s.AssistantMessages {
		text += "\n" + p.Text
	}
	for _, l := range strings.Split(text, "\n") {
		l = strings.TrimSpace(l)
		if ((credential.MatchString(l) || token.MatchString(l)) && !placeholder.MatchString(l)) || rx(`(?i)BEGIN (?:RSA |OPENSSH |EC |DSA |)PRIVATE KEY`).MatchString(l) {
			creds = append(creds, l)
		}
	}
	if len(private)+len(creds)+len(examples) > 0 {
		high := len(private)+len(creds) > 0
		sev, title, detail, rec := "medium", "Session references environment example files", "The session or diff references environment example files without real-looking credential values.", "Review the example values before publishing and keep real credentials in ignored local environment files."
		if high {
			sev = "high"
			title = "Session includes secret-like or private-file signals"
			detail = "The session or diff references private configuration, credentials, tokens, keys, or secret-like files."
			rec = "Verify no secret values or private operational details were committed, documented publicly, or pasted into the report before sharing."
		}
		lines := append(append(private, creds...), examples...)
		if len(lines) > 10 {
			lines = lines[:10]
		}
		for i := range lines {
			lines[i] = redactPolicy(lines[i])
		}
		out = append(out, finding(s.TargetID, "secret-like-session-signal", sev, title, detail, rec, lines...))
	}
	out = append(out, standardPolicy(s, r)...)
	return out
}
