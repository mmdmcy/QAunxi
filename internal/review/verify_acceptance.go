package review

import (
	"fmt"
	"strings"
)

func acceptanceFindings(s Session, changes []Change, passed []Command) []Finding {
	if len(s.AssistantMessages) == 0 || len(s.UserPrompts) == 0 {
		return nil
	}
	reply := s.AssistantMessages[len(s.AssistantMessages)-1]
	request := s.UserPrompts[len(s.UserPrompts)-1]
	finished := rx(`(?i)\b(?:done|fixed|complete[d]?|implemented|verified|all (?:passed|set)|passed|ready|shipped|works)\b`)
	if reply.Phase == "commentary" || !finished.MatchString(reply.Text) {
		return nil
	}
	start, end := stamp(request.Timestamp), stamp(reply.Timestamp)
	if start == 0 || end == 0 || start > end {
		return nil
	}
	last := start
	var surfaces []string
	for _, e := range changes {
		t := stamp(e.Timestamp)
		if t >= start && t <= end {
			if t > last {
				last = t
			}
			surfaces = append(surfaces, e.Path+" "+e.Summary)
		}
	}
	changed := len(surfaces) > 0
	limited := rx(`(?i)\b(?:not (?:yet )?(?:done|complete|verified|tested|run)|unverified|blocked|unable to|could not|couldn't|pending|still open)\b`)
	var claims []string
	for _, line := range sentences(reply.Text) {
		if !limited.MatchString(line) && finished.MatchString(line) {
			claims = append(claims, line)
		}
	}
	if len(claims) == 0 {
		return nil
	}
	claim := strings.Join(claims, " ")
	task := request.Text
	broad := changed && (rx(`(?i)(?:^|[/_. -])(?:hooks?|workflows?|integration|migrations?)(?:[/_. -]|$)`).MatchString(strings.Join(surfaces, " ")) || rx(`(?i)\b(?:workflow|hook|integration|automation|deployment|migration|end.to.end)s?\b|\b(?:qa everything|all requirements|every single|all cases)\b`).MatchString(task))
	runtime := rx(`(?i)\b(?:end[- ]to[- ]end|e2e|integration|manual compaction|automatic compaction|real (?:session|client|device|browser|runtime)|live (?:test|check|probe))s?\b`)
	negative := rx(`(?i)\b(?:regression|negative (?:case|test)|failure (?:case|path)|edge case)s?\b`)
	independent := rx(`(?i)\b(?:independent(?:ly)? (?:review|audit|qa|agent)|second opinion|fresh (?:agent|reviewer))s?\b`)
	var runs []Command
	for _, c := range passed {
		t := stamp(c.Timestamp)
		finish := stamp(c.CompletedAt)
		if finish == 0 {
			finish = t
		}
		if t >= last && finish <= end {
			runs = append(runs, c)
		}
	}
	var gaps []string
	privacyTerm := rx(`(?i)\b(?:end[- ]to[- ]end|e2e)\s+(?:zero[- ](?:data[- ])?retention|zdr|encryption (?:terms|polic(?:y|ies)|requirements?))\b`)
	if (runtime.MatchString(privacyTerm.ReplaceAllString(claim, "")) || (changed && runtime.MatchString(privacyTerm.ReplaceAllString(task, ""))) || broad) && !hasExercise(runs, false) {
		gaps = append(gaps, "exercise the changed path through its real entry point")
	}
	if (negative.MatchString(claim) || (changed && negative.MatchString(task)) || broad) && !hasExercise(runs, true) {
		gaps = append(gaps, "run a negative or regression case that would catch the defect")
	}
	if independent.MatchString(claim) || (changed && independent.MatchString(task)) || broad {
		found := false
		for _, c := range s.ToolCalls {
			if c.Name == "independent_review_returned" && c.OK != nil && *c.OK && stamp(c.ReviewStartedAt) >= last && stamp(c.Timestamp) <= end {
				found = true
			}
		}
		if !found {
			gaps = append(gaps, "obtain and inspect an independent review of the final change where permitted")
		}
	}
	expected := rx(`(?m)^\s*(\d+)[.)]\s+`).FindAllStringSubmatch(task, -1)
	if changed && len(expected) > 1 {
		for _, m := range expected {
			found := false
			for _, line := range strings.Split(strings.ReplaceAll(reply.Text, "**", ""), "\n") {
				v := rx(`^(\d+)[.)]\s+(.+)`).FindStringSubmatch(strings.TrimSpace(line))
				if len(v) > 0 && v[1] == m[1] && len(strings.Fields(line)) > 2 {
					found = true
				}
			}
			if !found {
				gaps = append(gaps, "account for each numbered request with its result or blocker")
				break
			}
		}
	}
	if broad && len(expected) == 0 && !rx(`(?i)\b(?:tested|checked|verified|reproduced|failed|passed|ran|blocked|unverified|observed)\b`).MatchString(reply.Text) {
		gaps = append(gaps, "report the behavior checked and remaining limitations for each requested outcome")
	}
	if len(gaps) == 0 {
		return nil
	}
	return []Finding{finding(s.TargetID, "acceptance-evidence-gap", "medium", "Completion needs a coverage review", fmt.Sprintf("%d checks lack matching evidence in this turn.", len(gaps)), strings.Join(gaps, ". ")+". Compare the actual result with each request. Fix omissions, rerun affected checks and disclose anything still unverified. Respect permissions and requested format.", gaps...)}
}
func hasExercise(runs []Command, negative bool) bool {
	for _, c := range runs {
		out := strings.TrimSpace(c.OutputSample)
		if out == "" || rx(`(?i)(?:^|[\s/_.:-])(?:mock|fake|stub|dry-run|collect-only|list-tests|help)(?:[\s/_.:-]|$)`).MatchString(c.Command) || rx(`(?i)\b(?:0 tests? (?:ran|passed)|no tests? (?:found|ran)|skipped all)\b`).MatchString(out) {
			continue
		}
		var invoked []string
		for _, step := range successfulSteps(policyNoHeredoc(c.Command)) {
			if rx(`(?i)^(?:env\s+(?:-u\s+[\w-]+\s+)*)?(?:[\w-]+=\S+\s+)*(?:[\w./-]+/)?(?:node|python3?|npm|pnpm|bun|yarn|pytest|go|cargo|playwright|bash|sh|qaunxi|codex|curl|wget|\./[\w.-]+)\s`).MatchString(step) {
				invoked = append(invoked, step)
			}
		}
		if len(invoked) == 0 {
			continue
		}
		if !negative {
			if rx(`^python3? (?:\./)?verify\.py `).MatchString(c.Command) && rx(`(?i)\bisolated profile true\b`).MatchString(out) && rx(`(?i)\b(?:renderer|worker|page|POST|GET)\b`).MatchString(out) && scenarioPass(c.Command, out) {
				return true
			}
			for _, step := range invoked {
				if rx(`\b(?:curl|wget)\b`).MatchString(step) && rx(`HTTP/[\d.]+\s+2\d\d`).MatchString(out) {
					return true
				}
			}
			if !rx(`(?i)(?:^|[\s/_.:-])(?:e2e|integration|smoke|live|probe|playwright)(?:[\s/_.:-]|$)`).MatchString(strings.Join(invoked, " ")) {
				continue
			}
		}
		if negative {
			out = rx(`([a-z])([A-Z])`).ReplaceAllString(out, "${1} ${2}")
		}
		for _, line := range strings.Split(strings.ReplaceAll(out, "_", " "), "\n") {
			if rx(`(?i)(?:^\s*(?:---\s*)?(?:skip|fail|not ok)\b|\b(?:skipped|todo)\b)`).MatchString(line) {
				continue
			}
			if negative && rx(`(?i)(?:\b(?:ok|passed|pass)\b|✔|✓)`).MatchString(line) && rx(`(?i)\b(?:regression|negative|failure.path|rejects?|invalid|warns for|edge.case|fails.when|denies|refuses)\b|^\s*--- PASS: .*[/ ]failed\b`).MatchString(line) {
				return true
			}
			if !negative && rx(`(?i)\b(?:e2e|integration|smoke|probe|live|postCompact|userPromptSubmit|end.to.end)\b`).MatchString(line) && rx(`(?i)(?:\b(?:ok|passed|pass|succeeded|completed)\b|✔|✓)`).MatchString(line) && !rx(`(?i)\b(?:mock|unit)\b`).MatchString(line) {
				return true
			}
		}
	}
	return false
}
