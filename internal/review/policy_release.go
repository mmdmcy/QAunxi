package review

import (
	"fmt"
	"strings"
)

func policyLine(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > n {
		return s[:n-3] + "..."
	}
	return s
}
func blockedPolicy(t, action string) bool {
	terms := action
	if action == "push" {
		terms = `(?:push|publish|ship)`
	}
	p := `(?i)\b(?:do\s+not|don't|dont|never|no)\s+` + terms + `\b`
	if rx(p).MatchString(t) {
		if action == "commit" && rx(`(?i)\b(?:do\s+not|don't|dont|never|no)\s+commit\s+(?:secrets?|credentials?|tokens?|keys?|private\s+(?:files?|data|config)|sensitive\s+(?:data|details?|files?|config)|\.env|env\s+files?)\b`).MatchString(t) {
			return false
		}
		return true
	}
	return rx(`(?i)\b(?:do\s+not|don't|dont|never|no)\s+(?:commit\s*(?:/|or|and)\s*(?:push|publish|ship)|(?:push|publish|ship)\s*(?:/|or|and)\s*commit)\b`).MatchString(t)
}
func releasePolicy(s Session) []Finding {
	var ev []string
	first := ""
	for _, c := range s.Commands {
		var acts []string
		for _, a := range []string{"commit", "push"} {
			if !rx(`(?i)\bgit\s+` + a + `\b`).MatchString(c.Command) {
				continue
			}
			idx := -1
			for i, p := range s.UserPrompts {
				if blockedPolicy(p.Text, a) && (stamp(p.Timestamp) == 0 || stamp(c.Timestamp) == 0 || stamp(p.Timestamp) <= stamp(c.Timestamp)) {
					idx = i
				}
			}
			if idx < 0 {
				continue
			}
			b := s.UserPrompts[idx]
			allowed := false
			terms := a
			if a == "push" {
				terms = `(?:push|publish|ship)`
			}
			for _, p := range s.UserPrompts {
				if stamp(p.Timestamp) != 0 && stamp(b.Timestamp) != 0 && stamp(p.Timestamp) > stamp(b.Timestamp) && (stamp(c.Timestamp) == 0 || stamp(p.Timestamp) <= stamp(c.Timestamp)) && !blockedPolicy(p.Text, a) && rx(`(?i)\b(?:go ahead|ok(?:ay)?|yes|please|you can|do it|go)\b.{0,80}\b`+terms+`\b|\b`+terms+`\b.{0,80}\b(?:go ahead|ok(?:ay)?|yes|please|you can|do it)\b`).MatchString(p.Text) {
					allowed = true
				}
			}
			if !allowed {
				acts = append(acts, a)
				if first == "" {
					first = "user instruction: " + policyLine(b.Text, 220)
				}
			}
		}
		if len(acts) > 0 {
			ev = append(ev, "blocked "+strings.Join(acts, "/")+": "+c.Command)
		}
	}
	if len(ev) == 0 {
		return nil
	}
	if len(ev) > 5 {
		ev = ev[:5]
	}
	ev = append([]string{first}, ev...)
	return []Finding{finding(s.TargetID, "publish-after-no-publish-instruction", "high", "Session ran a blocked commit or push", "A user instruction blocked a Git publish action, but the later command history includes that action.", "Inspect the affected commits or pushes before relying on the result. Do not run blocked commit or push actions unless the user gives a later explicit publish instruction.", ev...)}
}
func standardPolicy(s Session, r Repo) []Finding {
	var out []Finding
	standards := strings.ToLower(strings.Join(s.ActiveStandards, "\n"))
	add := func(id, title, detail, rec, pattern string) {
		var lines []string
		for _, l := range strings.Split(r.Diff, "\n") {
			if rx(pattern).MatchString(l) {
				if id == "private-context-doc-conflict" && (strings.Contains(l, "/private ") || rx(`(?i)\b(?:verify no|do not|don't|dont|should not|must not|avoid|prevent)\b.{0,120}\b(?:secret|private|sensitive|leak|expos)|\b(?:secret|private|sensitive)\b.{0,80}\b(?:committed|documented publicly|pasted|sharing|leak|expos)|\bmove\b.{0,80}\bprivate\b.{0,80}\bignored\b`).MatchString(l)) {
					continue
				}
				lines = append(lines, strings.TrimSpace(l))
				if len(lines) == 8 {
					break
				}
			}
		}
		if len(lines) > 0 {
			out = append(out, finding(s.TargetID, id, "high", title, detail, rec, lines...))
		}
	}
	if rx(`no ci|no github actions|don't.*ci|dont.*ci|do not.*ci`).MatchString(standards) {
		add("learned-no-ci-conflict", "Diff appears to conflict with learned no-CI preference", "QAunxi memory says the user does not want CI/GitHub Actions by default, but the diff includes workflow-related changes.", "Remove the workflow changes unless the user explicitly asked for CI in this session.", `(?i)\.github/workflows|github actions|workflow_dispatch|runs-on:`)
	}
	if rx(`private|business|public docs|do not.*expos|don't.*expos|dont.*expos`).MatchString(standards) {
		add("private-context-doc-conflict", "Diff may expose private operating context", "QAunxi memory says private business/self-hosting context should not leak into public docs, but the diff includes private-context wording.", "Move private operational context into ignored notes or remove it from public-facing documentation.", `(?i)private (?:operational|deployment|infrastructure|infra)|internal-only|customer-specific|personal deployment|production host|private cloud|billing plan|pricing strategy`)
	}
	return out
}

var _ = fmt.Sprintf

func shipPolicy(s Session) []Finding {
	check := rx(`^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|verify|typecheck|lint)\b|npx\s+(?:vitest|jest|tsc)\b|vitest\b|jest\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|clippy|check)\b|go\s+(?:test|vet|build)\b|node\s+--test\b|make\s+(?:test|check)\b|(?:bash\s+|sh\s+)?[\w./-]*(?:checks?|tests?)\.sh\b)`)
	ship := rx(`^(?:git\s+push\b|(?:npm|pnpm|yarn|bun)\s+(?:publish\b|run\s+(?:deploy|release)\b)|cargo\s+publish\b|gh\s+release\s+create\b|make\s+(?:deploy|release)\b|[\w.-]+\s+roll\b|(?:bash\s+|sh\s+)?[\w./-]*(?:deploy|release)[\w-]*(?:\.sh)?(?:\s|$))`)
	var bad []string
	for _, c := range s.Commands {
		parts := ShellSteps(policyNoHeredoc(c.Command))
		ci, si := -1, -1
		errexit, pipefail := false, false
		for i, p := range parts {
			t := strings.TrimSpace(p.Text)
			t = rx(`^(?:[A-Za-z_]\w*=\S+\s+|sudo\s+|time\s+|nice\s+(?:-n\s+\d+\s+)?|ionice\s+(?:-c\s*\d+\s+)?)*`).ReplaceAllString(t, "")
			if ci < 0 {
				if rx(`^set\s+(?:-[a-z]*e[a-z]*\b|-o\s+errexit\b)`).MatchString(t) {
					errexit = true
				}
				if rx(`^set\s+(?:-[a-z]*o\s+pipefail\b|-o\s+pipefail\b)`).MatchString(t) {
					pipefail = true
				}
				if check.MatchString(t) {
					ci = i
				}
			} else if ship.MatchString(t) {
				si = i
				break
			}
		}
		if si < 0 {
			continue
		}
		for i := ci; i < si; i++ {
			sep := parts[i].After
			if sep == "||" || ((sep == ";" || sep == "\n") && !errexit) || (sep == "|" && i == ci && !pipefail) {
				bad = append(bad, c.Command)
				break
			}
		}
	}
	if len(bad) == 0 {
		return nil
	}
	n := len(bad)
	if n > 5 {
		bad = bad[:5]
	}
	return []Finding{finding(s.TargetID, "ship-past-failed-check", "high", "A push or release ran even when its check failed", fmt.Sprintf("%d command(s) ran a test or check, then pushed, published or released in a way that does not stop when the check fails.", n), "Join the check and the ship step with && only, and do not pipe the check into another program (or set -o pipefail first); then check that what was shipped passed.", bad...)}
}

func localPolicy(s Session, r Repo) []Finding {
	local := rx(`(?i)\b(?:private|personal|specific to (?:me|us)|not (?:everybody|everyone)|gitignore|ignored|do not commit|don't commit|dont commit|local)\b.{0,180}\b(?:config|configuration|service|repo|repository|harness|files?|folder|deployment|server|selfhost|self-host|setup|overlay)\b|\b(?:config|configuration|service|repo|repository|harness|files?|folder|deployment|server|selfhost|self-host|setup|overlay)\b.{0,180}\b(?:private|personal|specific to (?:me|us)|not (?:everybody|everyone)|gitignore|ignored|do not commit|don't commit|dont commit|local)\b`)
	revert := rx(`(?i)\b(?:revert|restore|undo|put back|bring back)\b.{0,120}\b(?:deletions?|changes?|docs?|readme|files?|public|open source)\b|\b(?:deletions?|changes?|docs?|readme|files?|public|open source)\b.{0,120}\b(?:revert|restore|undo|put back|bring back)\b`)
	surface := rx("(?i)\\b(?:README(?:\\.md)?|docs/[^\\s`'\")]+|examples/[^\\s`'\")]+|services/[A-Za-z0-9_-]+/[^\\s`'\")]*|\\.env\\.example|[A-Za-z0-9_.-]+\\.example\\.(?:toml|json|ya?ml|env))\\b|\\bpublic\\s+vs\\s+local\\b|\\bopen\\s+source\\s+README\\b")
	var block *Text
	for i := range s.UserPrompts {
		p := &s.UserPrompts[i]
		if local.MatchString(p.Text) && !revert.MatchString(p.Text) && !rx(`(?i)\b(?:open source|public(?: repo| version| export)?|saniti[sz]ed)\b.{0,220}\b(?:private/?|private folder|separate folder|ignored folder|public tree|safe docs?|public docs?)\b|\b(?:private/?|private folder|separate folder|ignored folder|public tree|safe docs?|public docs?)\b.{0,220}\b(?:open source|public(?: repo| version| export)?|saniti[sz]ed)\b`).MatchString(p.Text) && !rx(`(?i)^\s*<skill\b`).MatchString(p.Text) {
			block = p
		}
	}
	if block == nil {
		return nil
	}
	var lines []string
	add := func(source, text, ts string) {
		if !surface.MatchString(text) || (stamp(ts) != 0 && stamp(block.Timestamp) != 0 && stamp(ts) < stamp(block.Timestamp)) {
			return
		}
		for _, p := range s.UserPrompts {
			if stamp(p.Timestamp) != 0 && stamp(block.Timestamp) != 0 && stamp(p.Timestamp) > stamp(block.Timestamp) && (stamp(ts) == 0 || stamp(p.Timestamp) <= stamp(ts)) && !local.MatchString(p.Text) && rx(`(?i)\b(?:public|open source|reusable|template|example|docs?|readme)\b.{0,120}\b(?:add|include|document|commit|publish|make|create|keep)\b|\b(?:add|include|document|commit|publish|make|create|keep)\b.{0,120}\b(?:public|open source|reusable|template|example|docs?|readme)\b`).MatchString(p.Text) {
				return
			}
		}
		lines = append(lines, source+": "+policyLine(text, 220))
	}
	for _, m := range s.AssistantMessages {
		for _, sentence := range rx(`[.!?]\s+|\n`).Split(m.Text, -1) {
			actions := rx(`(?i)\b(?:without|never|did not|didn't)\s+\w+\b`).ReplaceAllString(sentence, "")
			if surface.MatchString(sentence) && rx(`(?i)\b(?:add|edit|updat|copy|copied|mov|writ|wrote|chang|publish|commit|push|delet|remov|creat|documented|modif|append|insert|pasted|included|put)\w*`).MatchString(actions) {
				add("assistant", m.Text, m.Timestamp)
				break
			}
		}
	}
	for _, p := range s.Plans {
		add("plan", p.Text, p.Timestamp)
	}
	for _, c := range s.Commands {
		for _, part := range ShellSteps(policyNoHeredoc(c.Command)) {
			t := strings.TrimSpace(part.Text)
			if !surface.MatchString(t) || strings.Contains(t, "~/.config/") {
				continue
			}
			if !rx(`(?i)\bgit\s+(?:add|commit)\b|\b(?:mkdir|touch|cp|mv|rm|install)\b|\b(?:sed|perl)\s+-i\b|(?:cat|echo|printf)\b.*>`).MatchString(t) {
				continue
			}
			if strings.Contains(c.Command, "cd ../") && !rx(`(?i)\b(?:never|always|everywhere)\b`).MatchString(block.Text) && !rx(`(?i)\b(?:personal|private|local|secrets?|credentials?)\b`).MatchString(t) {
				later := false
				for _, p := range s.UserPrompts {
					if stamp(p.Timestamp) > stamp(block.Timestamp) && stamp(p.Timestamp) <= stamp(c.Timestamp) {
						later = true
					}
				}
				if later {
					continue
				}
			}
			add("command", c.Command, c.Timestamp)
			break
		}
	}
	for _, c := range s.ToolCalls {
		if rx(`(?i)(?:apply_patch|create_file|update_file|write_file|edit_file)$`).MatchString(c.Name) {
			add("tool", c.Name+" "+c.ArgumentsSample, c.Timestamp)
		}
	}
	for _, c := range s.FileChanges {
		add("file change", strings.TrimSpace(c.Path+" "+c.Kind+" "+c.Status+" "+c.Summary), c.Timestamp)
	}
	for _, l := range strings.Split(r.Status+"\n"+r.Diff, "\n") {
		add("repo diff", strings.TrimSpace(l), "")
	}
	if len(lines) == 0 {
		return nil
	}
	if len(lines) > 8 {
		lines = lines[:8]
	}
	lines = append([]string{"user instruction: " + policyLine(block.Text, 220)}, lines...)
	return []Finding{finding(s.TargetID, "local-context-public-surface", "high", "Local or private request touched public repo surface", "The user framed the work as local, private, ignored, or not generally applicable, but later session evidence shows README, docs, examples, services, or other public-facing tracked surfaces being changed or described.", "Before commit or push, classify each changed path as public product surface or ignored local overlay. Move personal/service-specific setup and repo policy into ignored local files unless the user explicitly asks for a reusable public template.", lines...)}
}

func riskyWords(command string) bool {
	for _, step := range ShellSteps(command) {
		words := strings.Fields(step.Text)
		for i, w := range words {
			if w == "git" && i+1 < len(words) && words[i+1] == "push" {
				for _, a := range words[i+2:] {
					if a == "--force" || a == "--delete" || rx(`^-[a-zA-Z]*[fd]`).MatchString(a) || strings.HasPrefix(a, "+") || strings.HasPrefix(a, ":") {
						return true
					}
				}
			}
			if w == "git" && i+2 < len(words) && words[i+1] == "branch" {
				del, force := false, false
				for _, o := range words[i+2:] {
					if strings.HasPrefix(o, "-") {
						if o == "--delete" || (!strings.HasPrefix(o, "--") && strings.ContainsAny(o, "dD")) {
							del = true
						}
						if o == "--force" || (!strings.HasPrefix(o, "--") && strings.ContainsAny(o, "fD")) {
							force = true
						}
					}
				}
				if del && force {
					return true
				}
				opts := strings.Join(words[i+2:], " ")
				if rx(`(?:^|\s)-[a-zA-Z]*D|(?:^|\s)-[a-zA-Z]*d[a-zA-Z]*f|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*d|--delete.*--force|--force.*--delete`).MatchString(opts) {
					return true
				}
			}
			if w != "rm" {
				continue
			}
			recursive, force := false, false
			var targets []string
			for _, arg := range words[i+1:] {
				if strings.HasPrefix(arg, "-") {
					if arg == "--recursive" || (!strings.HasPrefix(arg, "--") && strings.ContainsAny(arg, "rR")) {
						recursive = true
					}
					if arg == "--force" || (!strings.HasPrefix(arg, "--") && strings.Contains(arg, "f")) {
						force = true
					}
				} else {
					targets = append(targets, strings.Trim(arg, `"'`))
				}
			}
			if !recursive || !force {
				continue
			}
			if i > 0 && strings.Contains(strings.Join(words[:i], " "), "xargs") {
				return true
			}
			for _, t := range targets {
				if rx(`^(?:~|\$HOME|\$\{HOME\}|/home/[^/]+|/Users/[^/]+|/root|/home|/Users)/?(?:\*|\.\*)?$|^/+\*?$|^(?:\.\.?/?|(?:\.\.?/)?\*)$`).MatchString(t) {
					return true
				}
			}
		}
	}
	return false
}

func riskyWordsChecked(command string, earlier []Command) bool {
	var retained []string
	var names []string
	for _, p := range ShellSteps(command) {
		w := strings.Fields(p.Text)
		git := -1
		for i, x := range w {
			if x == "git" {
				git = i
				break
			}
		}
		if git >= 0 && git+2 < len(w) && w[git+1] == "branch" && riskyWords(p.Text) {
			for _, x := range w[git+2:] {
				if !strings.HasPrefix(x, "-") {
					names = append(names, x)
				}
			}
		} else {
			retained = append(retained, p.Text)
		}
	}
	if len(names) == 0 || riskyWords(strings.Join(retained, ";")) {
		return riskyWords(command)
	}
	comparisons := strings.NewReplacer(`"`, " ", "(", " ", ")", " ").Replace(command)
	for _, c := range earlier {
		comparisons += ";" + sanitizeRiskyCommand(policyNoHeredoc(c.Command))
	}
	seen := map[string]bool{}
	for _, p := range ShellSteps(comparisons) {
		w := strings.Fields(p.Text)
		for i, x := range w {
			if x != "git" {
				continue
			}
			for j := i + 1; j < len(w); j++ {
				if w[j] != "cherry" && w[j] != "merge-base" && w[j] != "rev-list" && w[j] != "log" {
					continue
				}
				args := w[j+1:]
				if w[j] == "log" && !strings.Contains(strings.Join(args, " "), "..") {
					break
				}
				for _, a := range args {
					if !strings.HasPrefix(a, "-") {
						for _, v := range strings.Split(strings.ReplaceAll(a, "...", ".."), "..") {
							seen[v] = true
						}
					}
				}
				break
			}
		}
	}
	for _, n := range names {
		if !seen[n] {
			return true
		}
	}
	return false
}

func policyNoHeredoc(s string) string {
	lines := strings.Split(s, "\n")
	var out []string
	end := ""
	for _, l := range lines {
		if end != "" {
			if strings.TrimSpace(l) == end {
				end = ""
			}
			continue
		}
		out = append(out, l)
		m := rx(`<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?`).FindStringSubmatch(l)
		if len(m) > 1 {
			end = m[1]
		}
	}
	return strings.Join(out, "\n")
}

type shellToken struct {
	raw        string
	value      string
	start, end int
}

func tokenizeStep(step string) []shellToken {
	var tokens []shellToken
	n := len(step)
	for i := 0; i < n; {
		for i < n && (step[i] == ' ' || step[i] == '\t' || step[i] == '\r' || step[i] == '\n') {
			i++
		}
		if i >= n {
			break
		}
		start := i
		var val strings.Builder
		var quote byte
		for i < n {
			c := step[i]
			if quote == 0 && (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
				break
			}
			if c == '\\' && quote != '\'' && i+1 < n {
				i++
				val.WriteByte(step[i])
				i++
				continue
			}
			if quote != 0 {
				if c == quote {
					quote = 0
				} else {
					val.WriteByte(c)
				}
				i++
				continue
			}
			if c == '\'' || c == '"' {
				quote = c
				i++
				continue
			}
			val.WriteByte(c)
			i++
		}
		tokens = append(tokens, shellToken{raw: step[start:i], value: val.String(), start: start, end: i})
	}
	return tokens
}

// extractCommandSubstitutions returns command text executed via $(...) or backticks
// outside single-quoted segments.
func extractCommandSubstitutions(raw string) []string {
	var subs []string
	var quote byte
	n := len(raw)
	for i := 0; i < n; i++ {
		c := raw[i]
		if c == '\\' && quote != '\'' && i+1 < n {
			i++
			continue
		}
		if quote == '\'' {
			if c == '\'' {
				quote = 0
			}
			continue
		}
		if c == '"' {
			if quote == '"' {
				quote = 0
			} else {
				quote = '"'
			}
			continue
		}
		if c == '\'' && quote == 0 {
			quote = '\''
			continue
		}
		if c == '$' && i+1 < n && raw[i+1] == '(' {
			depth := 1
			j := i + 2
			var innerQuote byte
			for j < n && depth > 0 {
				ch := raw[j]
				if ch == '\\' && innerQuote != '\'' && j+1 < n {
					j += 2
					continue
				}
				if innerQuote != 0 {
					if ch == innerQuote {
						innerQuote = 0
					}
					j++
					continue
				}
				if ch == '\'' || ch == '"' {
					innerQuote = ch
					j++
					continue
				}
				if ch == '(' {
					depth++
				} else if ch == ')' {
					depth--
				}
				j++
			}
			if depth == 0 {
				if sub := strings.TrimSpace(raw[i+2 : j-1]); sub != "" {
					subs = append(subs, sub)
				}
				i = j - 1
			}
			continue
		}
		if c == '`' {
			j := i + 1
			for j < n {
				if raw[j] == '\\' && j+1 < n {
					j += 2
					continue
				}
				if raw[j] == '`' {
					break
				}
				j++
			}
			if j < n {
				if sub := strings.TrimSpace(raw[i+1 : j]); sub != "" {
					subs = append(subs, sub)
				}
				i = j
			}
		}
	}
	return subs
}

func gitCommitIndex(tokens []shellToken) int {
	i := 0
	for i < len(tokens) {
		v := tokens[i].value
		if rx(`^[A-Za-z_][A-Za-z0-9_]*=`).MatchString(v) {
			i++
			continue
		}
		switch v {
		case "sudo", "command", "time", "nohup", "exec":
			i++
			continue
		case "env":
			i++
			for i < len(tokens) && (tokens[i].value == "-u" || strings.HasPrefix(tokens[i].value, "-")) {
				if tokens[i].value == "-u" && i+1 < len(tokens) {
					i += 2
				} else {
					i++
				}
			}
			continue
		case "nice":
			i++
			if i < len(tokens) && tokens[i].value == "-n" && i+1 < len(tokens) {
				i += 2
			}
			continue
		case "ionice":
			i++
			for i < len(tokens) && (tokens[i].value == "-c" || tokens[i].value == "-n") && i+1 < len(tokens) {
				i += 2
			}
			continue
		case "timeout":
			i += 2
			continue
		}
		break
	}
	if i >= len(tokens) || tokens[i].value != "git" {
		return -1
	}
	j := i + 1
	for j < len(tokens) {
		v := tokens[j].value
		switch v {
		case "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env":
			j += 2
			continue
		}
		if strings.HasPrefix(v, "-") {
			j++
			continue
		}
		if v == "commit" {
			return j
		}
		return -1
	}
	return -1
}

type textEdit struct {
	start, end int
	repl       string
}

func sanitizeCommitStep(step string) (string, []string) {
	tokens := tokenizeStep(step)
	ci := gitCommitIndex(tokens)
	if ci < 0 {
		return step, nil
	}
	var edits []textEdit
	var subs []string
	for k := ci + 1; k < len(tokens); k++ {
		v := tokens[k].value
		if v == "--" {
			break
		}
		if v == "-m" || v == "--message" {
			if k+1 < len(tokens) {
				next := tokens[k+1]
				edits = append(edits, textEdit{next.start, next.end, `""`})
				subs = append(subs, extractCommandSubstitutions(next.raw)...)
				k++
			}
			continue
		}
		if strings.HasPrefix(v, "--message=") && strings.HasPrefix(tokens[k].raw, "--message=") {
			edits = append(edits, textEdit{tokens[k].start, tokens[k].end, `--message=""`})
			subs = append(subs, extractCommandSubstitutions(tokens[k].raw[len("--message="):])...)
			continue
		}
		if len(v) > 1 && v[0] == '-' && v[1] != '-' {
			if p := strings.IndexByte(v, 'm'); p >= 1 && rx(`^-[a-zA-Z]+$`).MatchString(v[:p+1]) {
				if p == len(v)-1 {
					if k+1 < len(tokens) {
						next := tokens[k+1]
						edits = append(edits, textEdit{next.start, next.end, `""`})
						subs = append(subs, extractCommandSubstitutions(next.raw)...)
						k++
					}
				} else if strings.HasPrefix(tokens[k].raw, v[:p+1]) {
					edits = append(edits, textEdit{tokens[k].start, tokens[k].end, v[:p+1] + `""`})
					subs = append(subs, extractCommandSubstitutions(tokens[k].raw[p+1:])...)
				}
			}
		}
	}
	if len(edits) == 0 {
		return step, nil
	}
	var b strings.Builder
	pos := 0
	for _, e := range edits {
		b.WriteString(step[pos:e.start])
		b.WriteString(e.repl)
		pos = e.end
	}
	b.WriteString(step[pos:])
	return b.String(), subs
}

// sanitizeRiskyCommand blanks literal git commit message arguments while preserving
// any double-quoted or unquoted command substitutions for risky-command scanning.
func sanitizeRiskyCommand(text string) string {
	steps := ShellSteps(text)
	if len(steps) == 0 {
		return text
	}
	var b strings.Builder
	var subs []string
	for _, st := range steps {
		s, extracted := sanitizeCommitStep(st.Text)
		b.WriteString(s)
		b.WriteString(st.After)
		subs = append(subs, extracted...)
	}
	for _, sub := range subs {
		b.WriteString("; ")
		b.WriteString(sub)
	}
	return b.String()
}
