package review

import (
	"path/filepath"
	"strings"
)

type ScopedStep struct {
	Text, Cwd        string
	InTarget, Proven bool
}

func absAt(root, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(root, p)
}
func within(root, p string) bool {
	rel, e := filepath.Rel(root, p)
	return e == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}
func ScopedSteps(c Command, root string) []ScopedStep {
	root, _ = filepath.Abs(root)
	shell := strings.TrimSuffix(strings.TrimSpace(policyNoHeredoc(c.Command)), ";")
	shell = rx(`(^|&&|;|\n)\s*"(?:\$\(go env GOROOT\)|/[\w./-]+)/(?:bin/go)"\s+`).ReplaceAllString(shell, "$1 go ")
	parts := proofSteps(shell)
	eligible := provenSuffix(parts)
	proven := map[int]bool{}
	j := len(eligible) - 1
	for i := len(parts) - 1; i >= 0 && j >= 0; i-- {
		if strings.TrimSpace(parts[i].Text) != eligible[j] {
			break
		}
		proven[i] = true
		j--
	}
	cwd := absAt(root, c.Cwd)
	known := true
	out := make([]ScopedStep, 0, len(parts))
	operand := rx(`(?:^|\s)(?:--prefix(?:=|\s+)|-C\s+)?(?:\.\.?/|/)[^\s;&|]*`)
	for i, p := range parts {
		text := strings.TrimSpace(p.Text)
		cleaned := rx(`^\S+\s+`).ReplaceAllString(text, " ")
		cleaned = rx(`\s+\d*>>?\s*\S+`).ReplaceAllString(cleaned, " ")
		cleaned = strings.NewReplacer("\"", "", "'", "").Replace(cleaned)
		inside := true
		for _, v := range operand.FindAllString(cleaned, -1) {
			v = strings.TrimSpace(v)
			v = rx(`^(?:--prefix(?:=|\s+)|-C\s+)`).ReplaceAllString(v, "")
			if !within(root, absAt(cwd, v)) {
				inside = false
			}
		}
		out = append(out, ScopedStep{text, cwd, known && within(root, cwd) && inside, proven[i] && known})
		if rx(`^cd(?:\s|$)`).MatchString(text) {
			m := rx(`^cd\s+(?:--\s+)?(?:'([^'$` + "`" + `\\]+)'|"([^"$` + "`" + `\\]+)"|([^\s;$` + "`" + `\\]+))\s*$`).FindStringSubmatch(text)
			dest := ""
			if len(m) > 0 {
				for _, v := range m[1:] {
					if v != "" {
						dest = v
						break
					}
				}
			}
			if dest != "" && dest != "-" && !strings.HasPrefix(dest, "~") && (p.After == "&&" || p.After == ";" || p.After == "\n") && known {
				next := absAt(cwd, dest)
				if p.After != "&&" && (!within(root, cwd) || !within(root, next)) {
					known = false
				}
				cwd = next
			} else {
				known = false
			}
		}
	}
	return out
}
