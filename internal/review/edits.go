package review

import (
	"path/filepath"
	"strings"
)

// Use the same step directories for write attribution and verification.
func edits(s Session, r Repo) []Change {
	changed := map[string]bool{}
	for _, line := range strings.Split(r.Status, "\n") {
		if len(line) > 3 {
			parts := strings.Split(line[3:], " -> ")
			changed[strings.Trim(parts[len(parts)-1], "\" ")] = true
		}
	}
	for _, m := range rx("(?m)^diff --git a/(.+?) b/(.+)$").FindAllStringSubmatch(r.Diff, -1) {
		changed[m[1]] = true
		changed[m[2]] = true
	}
	relevant := func(cwd, name string) bool {
		if name == "" || len(changed) == 0 {
			return true
		}
		if !filepath.IsAbs(name) {
			name = filepath.Join(cwd, name)
		}
		root, _ := filepath.Abs(s.Cwd)
		name, _ = filepath.Abs(name)
		rel, err := filepath.Rel(root, name)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return false
		}
		return len(changed) == 0 || changed[filepath.ToSlash(rel)]
	}
	result := append([]Change{}, s.FileChanges...)
	for _, t := range s.ToolCalls {
		if t.OK != nil && !*t.OK || !rx(`(?i)(^|\.)(apply_patch|create_file|update_file|delete_file|write_file|edit_file)$`).MatchString(t.Name) {
			continue
		}
		matches := rx(`(?:\*\*\* (?:Add|Update|Delete) File: |"path"\s*:\s*")([^"\r\n]+)`).FindAllStringSubmatch(t.ArgumentsSample, -1)
		valid := len(matches) == 0
		for _, m := range matches {
			if relevant(s.Cwd, m[1]) {
				valid = true
			}
		}
		if valid {
			result = append(result, Change{Timestamp: t.Timestamp, Summary: t.Name + " " + t.ArgumentsSample})
		}
	}
	for _, c := range s.Commands {
		if !rx(`\b(?:cat|tee|cp|mv|rm|sed|perl|npm|pnpm|yarn|bun)\b`).MatchString(c.Command) {
			continue
		}
		for _, step := range ScopedSteps(c, s.Cwd) {
			if !step.InTarget {
				continue
			}
			cmd := strings.TrimSpace(step.Text)
			name := ""
			switch {
			case rx(`^(npm|pnpm|yarn|bun)\s+(install|add|remove|update)\b`).MatchString(cmd):
			case rx(`(?i)\b(?:(?:sed|perl)\s+-i\b|(?:cp|mv)\s|rm\s+-\S*[rf])`).MatchString(cmd):
				if strings.Contains(c.Command, "/tmp/") && !strings.HasPrefix(cmd, "sed ") && !strings.HasPrefix(cmd, "perl ") {
					continue
				}
				args := strings.Fields(cmd)
				name = strings.Trim(args[len(args)-1], "\"'")
			default:
				m := rx(`^(?:cat\b[^|;]*>>?|tee\s+(?:-a\s+)?)\s*["']?([^\s&"';<>]+)`).FindStringSubmatch(cmd)
				if m == nil {
					continue
				}
				name = m[1]
				if filepath.IsAbs(name) {
					root, _ := filepath.Abs(s.Cwd)
					if !within(root, name) {
						continue
					}
				}
			}
			if relevant(step.Cwd, name) {
				result = append(result, Change{Timestamp: c.Timestamp, Summary: cmd})
			}
		}
	}
	return result
}
