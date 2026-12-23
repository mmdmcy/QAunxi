package review

import "strings"

type Step struct{ Text, After string }

// ShellSteps splits shell lists without treating quoted operators as separators.
func ShellSteps(command string) []Step {
	var parts []Step
	var b strings.Builder
	var quote byte
	for i := 0; i < len(command); i++ {
		c := command[i]
		if c == '\\' && quote != '\'' && i+1 < len(command) {
			i++
			if command[i] != '\n' {
				b.WriteByte(c)
				b.WriteByte(command[i])
			}
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			b.WriteByte(c)
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			b.WriteByte(c)
			continue
		}
		if c == '#' && (b.Len() == 0 || strings.HasSuffix(b.String(), " ") || strings.HasSuffix(b.String(), "\t")) {
			n := strings.IndexByte(command[i:], '\n')
			if n < 0 {
				break
			}
			i += n - 1
			continue
		}
		if c == '\n' && strings.TrimSpace(b.String()) == "" {
			continue
		}
		if i+1 < len(command) && (command[i:i+2] == "&&" || command[i:i+2] == "||" || command[i:i+2] == "|&") {
			sep := command[i : i+2]
			if sep == "|&" {
				sep = "|"
			}
			parts = append(parts, Step{b.String(), sep})
			b.Reset()
			i++
			continue
		}
		bg := c == '&' && !strings.HasSuffix(b.String(), ">") && !strings.HasSuffix(b.String(), "<") && (i+1 == len(command) || command[i+1] != '>')
		if c == ';' || c == '\n' || c == '|' || bg {
			parts = append(parts, Step{b.String(), string(c)})
			b.Reset()
			continue
		}
		b.WriteByte(c)
	}
	if strings.TrimSpace(b.String()) != "" {
		parts = append(parts, Step{b.String(), ""})
	} else if len(parts) > 0 && (parts[len(parts)-1].After == ";" || parts[len(parts)-1].After == "\n") {
		parts[len(parts)-1].After = ""
	}
	return parts
}

// proofSteps drops a log-reading suffix only when the shell returns the
// status captured immediately after the preceding list. Keep its operators
// and working-directory changes for the normal proof and scope checks.
func proofSteps(command string) []Step {
	parts := ShellSteps(strings.TrimSuffix(strings.TrimSpace(command), ";"))
	end := len(parts) - 1
	if end < 2 || parts[end].After != "" {
		return parts
	}
	last := strings.TrimSpace(parts[end].Text)
	seq := func(i int) bool { return parts[i].After == ";" || parts[i].After == "\n" }
	for i := end - 1; i > 0 && seq(i); i-- {
		text := strings.TrimSpace(parts[i].Text)
		if rx(`^(?:tail|head|cat)\s+[-a-zA-Z0-9_./ ]+$`).MatchString(text) {
			continue
		}
		m := rx(`^([a-z][a-zA-Z0-9_]*)=\$\?$`).FindStringSubmatch(text)
		if len(m) == 2 && seq(i-1) && (last == `exit "$`+m[1]+`"` || last == `exit $`+m[1]) {
			parts[i-1].After = ""
			return parts[:i]
		}
		break
	}
	return parts
}

func successfulSteps(command string) []string {
	return provenSuffix(proofSteps(command))
}

func provenSuffix(parts []Step) []string {
	if len(parts) == 0 {
		return nil
	}
	pipefail := rx(`^set -[eu]*o pipefail$`).MatchString(strings.TrimSpace(parts[0].Text)) && (parts[0].After == ";" || parts[0].After == "\n" || parts[0].After == "&&")
	for _, p := range parts[1:] {
		if (p.After != "&&" && p.After != "|" && p.After != "") || rx(`^(?:!|set|eval|source|\.|if|while|until|for|case|then|else)\s`).MatchString(strings.TrimSpace(p.Text)) || rx(`\bpipefail\b`).MatchString(p.Text) {
			pipefail = false
		}
	}
	var out []string
	for i := len(parts) - 1; i >= 0; i-- {
		p := parts[i]
		if p.After == "||" {
			if len(out) > 0 {
				out = out[1:]
			}
			break
		}
		if p.After != "" && p.After != "&&" && !(pipefail && p.After == "|") {
			break
		}
		s := strings.TrimSpace(p.Text)
		if rx(`^(?:!|if|while|until|for|case|then|else)\s|(?:^|\s)&(?:\s|$)`).MatchString(s) {
			break
		}
		if s != "" {
			out = append([]string{s}, out...)
		}
	}
	return out
}
