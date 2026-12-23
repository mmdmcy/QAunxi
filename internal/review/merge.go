package review

import (
	"path/filepath"
	"strings"
)

// Use recorded commands only. Branch names alone cannot establish that two
// paths belonged to the same checkout, and the worktree may already be gone.
func mergeTarget(s Session, start int64, current []Change) (string, Change, bool) {
	type merge struct{ root, branch, when string }
	type addition struct {
		root, branch, tree string
		at                 int64
	}
	var merges []merge
	var adds []addition
	rejected := false
	for _, c := range s.Commands {
		if stamp(c.Timestamp) < start || !strings.Contains(c.Command, "git") {
			continue
		}
		when := c.CompletedAt
		if when == "" {
			when = c.Timestamp
		}
		for _, step := range ScopedSteps(c, s.Cwd) {
			m := rx(`^git\s+(?:-C\s+([\w./-]+)\s+)?(?:merge\s+--ff-only\s+([\w./-]+)|worktree\s+add\s+-b\s+([\w./-]+)\s+([\w./-]+)(?:\s+HEAD)?)\s*$`).FindStringSubmatch(step.Text)
			if m == nil {
				continue
			}
			if !step.Proven || c.ExitCode == nil || *c.ExitCode != 0 || stamp(when) == 0 || stamp(when) < stamp(c.Timestamp) {
				rejected = rejected || m[2] != ""
				continue
			}
			root := absAt(step.Cwd, m[1])
			if m[2] != "" {
				merges = append(merges, merge{root, m[2], when})
			} else {
				adds = append(adds, addition{root, m[3], absAt(root, m[4]), stamp(when)})
			}
		}
	}
	if rejected || len(merges) != 1 {
		return s.Cwd, Change{}, rejected || len(merges) > 0
	}
	dest := merges[0]
	fallback := func() (string, Change, bool) { return s.Cwd, Change{}, true }
	if dest.root == filepath.Clean(s.Cwd) {
		return fallback()
	}
	var trees []string
	for _, a := range adds {
		if a.root == dest.root && a.branch == dest.branch && a.at < stamp(dest.when) {
			trees = append(trees, a.tree)
		}
	}
	folder := strings.ToLower(filepath.Base(dest.root))
	mentions := func(text string) bool {
		for _, word := range rx(`[a-z][a-z0-9_-]{2,}`).FindAllString(strings.ToLower(text), -1) {
			if word == folder {
				return true
			}
		}
		return false
	}
	var names string
	for _, p := range s.UserPrompts[max(0, len(s.UserPrompts)-2):] {
		names += " " + p.Text
	}
	named := mentions(names)
	for _, suite := range testScope("", names) {
		if suite == folder {
			named = false
		}
	}
	if !named && !(len(trees) == 1 && len(s.AssistantMessages) > 0 && mentions(s.AssistantMessages[len(s.AssistantMessages)-1].Text)) {
		return fallback()
	}
	allowed := func(path string) bool {
		file := absAt(s.Cwd, path)
		return within(dest.root, file) || len(trees) == 1 && within(trees[0], file)
	}
	for _, e := range current {
		if e.Path != "" {
			if !allowed(e.Path) {
				return fallback()
			}
			continue
		}
		paths := rx(`(?:\*\*\* (?:Add|Update|Delete) File: |"path"\s*:\s*")([^"\r\n]+)`).FindAllStringSubmatch(e.Summary, -1)
		if len(paths) == 0 {
			return fallback()
		}
		for _, p := range paths {
			if !allowed(p[1]) {
				return fallback()
			}
		}
	}
	return dest.root, Change{Timestamp: dest.when, Summary: "git merge --ff-only " + dest.branch}, true
}
