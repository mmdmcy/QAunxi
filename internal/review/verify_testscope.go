package review

import (
	"path/filepath"
	"strconv"
	"strings"
)

var genericScopes = func() map[string]bool {
	m := map[string]bool{}
	for _, s := range strings.Fields(`all unit integration the these those automated existing new meaningful successful passing other both required targeted related relevant project available changed added extra individual single each every execute ran this that to regression running focused smoke negative failed my some local actual package additional full selected go rerun run passed and with for of no any npm node python cargo on entire end-to-end e2e following only more build lint typecheck check positive first final previous current independent manual real controlled`) {
		m[s] = true
	}
	return m
}()

func testScope(claim, request string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(s string) {
		s = strings.ToLower(s)
		if !genericScopes[s] && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	for _, s := range []string{claim, request} {
		for _, m := range rx(`(?i)\b([a-z][\w-]*)\s+and\s+([a-z][\w-]*)\s+tests?\b`).FindAllStringSubmatch(s, -1) {
			if !genericScopes[strings.ToLower(m[1])] && !genericScopes[strings.ToLower(m[2])] {
				add(m[1])
			}
		}
		for _, m := range rx(`(?i)\b([a-z][a-z0-9_-]*)\s+tests?\b`).FindAllStringSubmatch(s, -1) {
			add(m[1])
		}
	}
	return out
}
func unittestSuites(s string) (used, empty bool) {
	// Each unittest summary owns its skip count. One invocation may run
	// multiple suites, including an empty one before or after a usable one.
	summaries := rx(`(?m)^Ran (\d+) tests? in [\d.]+s\s+OK(?: \(skipped=(\d+)(?:, [^)\r\n]+)?\)| \(expected failures=\d+\))?\r?$`).FindAllStringSubmatch(s, -1)
	for _, m := range summaries {
		ran, err := strconv.Atoi(m[1])
		skipped, _ := strconv.Atoi(m[2])
		if err == nil && ran > skipped {
			used = true
		} else {
			empty = true
		}
	}
	return
}

func emptyTestRun(s string) bool {
	if used, empty := unittestSuites(s); used || empty {
		return !used
	}
	if rx(`(?im)^\s*(?:#|ℹ)?\s*(?:tests|pass)\s+0\b`).MatchString(s) {
		return true
	}
	empty := rx(`(?i)\[no test files\]|\[no tests to run\]`)
	if !empty.MatchString(s) && !rx(`(?i)(?:^|[^\w.])(?:0 tests?|no tests? (?:found|ran|collected)|0 passed|skipped all)\b`).MatchString(s) {
		return false
	}
	for _, line := range strings.Split(s, "\n") {
		if !empty.MatchString(line) && rx(`(?i)^(?:ok\s+\S+|--- PASS:)|\b[1-9]\d*\s+(?:tests?\s+)?passed\b`).MatchString(line) {
			return false
		}
	}
	return true
}
func scopeMatch(value, name string) bool {
	for _, part := range rx(`[\\/.]+`).Split(strings.ToLower(value), -1) {
		if part == name {
			return true
		}
		for _, p := range rx(`[_-]`).Split(part, -1) {
			if p == name {
				return true
			}
		}
	}
	return false
}
func coversTestScope(scope []string, step, cwd, root, output string) bool {
	if emptyTestRun(output) {
		return false
	}
	if len(scope) == 0 {
		return true
	}
	// Only the script or discovery directory identifies the suite. Other
	// arguments can be unrelated data passed through to the test process.
	py := rx(`^python3?\s+(?:-[IB]+\s+)*(?:((?:[\w./-]+/)?test_[\w-]+\.py)|-m\s+unittest\s+discover\s+-s\s+([\w./-]+))(?:\s+-[qv]+)*$`).FindStringSubmatch(step)
	if py != nil {
		target := absAt(cwd, py[1]+py[2])
		rel, err := filepath.Rel(root, target)
		if err != nil || !within(root, target) {
			return false
		}
		for _, name := range scope {
			if !scopeMatch(rel, name) {
				return false
			}
		}
		return true
	}
	var loc []string
	broad := false
	goMatch := rx(`\bgo\s+test\b([^\n;&|]*)`).FindStringSubmatch(step)
	isGo := len(goMatch) > 0
	args := ""
	if isGo {
		args = goMatch[1]
	} else {
		m := rx(`(?i)\b(?:jest|vitest|pytest|mocha|playwright\s+test|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test)(?:\s|$)([^\n;&|]*)`).FindStringSubmatch(step)
		if len(m) == 0 {
			return false
		}
		args = m[1]
	}
	var selected []string
	for _, arg := range strings.Fields(args) {
		arg = strings.Trim(arg, `"'`)
		if isGo {
			if strings.HasPrefix(arg, "./") || arg == "." {
				selected = append(selected, arg)
			}
		} else if !strings.HasPrefix(arg, "-") {
			selected = append(selected, arg)
		}
	}
	if len(selected) == 0 {
		selected = []string{"."}
		if !isGo && filepath.Clean(cwd) == filepath.Clean(root) {
			broad = true
		}
	}
	for _, arg := range selected {
		base := absAt(cwd, strings.TrimSuffix(arg, "/..."))
		if isGo && strings.HasSuffix(arg, "/...") && filepath.Clean(base) == filepath.Clean(root) {
			broad = true
		} else {
			r, _ := filepath.Rel(root, base)
			loc = append(loc, r)
		}
	}
	for _, name := range scope {
		matched := broad
		for _, p := range loc {
			matched = matched || scopeMatch(p, name)
		}
		if !matched {
			return false
		}
		filter := rx(`\s(?:-run|--test-name-pattern|-k|--grep)(?:=|\s+)(\S+)`).FindStringSubmatch(step)
		if len(filter) > 0 && !strings.Contains(strings.ToLower(filter[1]), name) {
			return false
		}
		if isGo {
			packages := 0
			app := 0
			passed := false
			for _, line := range strings.Split(output, "\n") {
				if rx(`^(?:ok|\?)\s+`).MatchString(line) {
					packages++
					fields := strings.Fields(line)
					if len(fields) > 1 && scopeMatch(fields[1], name) {
						app++
						if strings.HasPrefix(line, "ok ") && !rx(`(?i)\[no test files\]|\[no tests to run\]`).MatchString(line) {
							passed = true
						}
					}
				}
			}
			if app > 0 && !passed {
				return false
			}
			if app == 0 && packages > 0 && !rx(`(?i)\[truncated|chars truncated|tokens truncated`).MatchString(output) {
				return false
			}
		}
	}
	return true
}
