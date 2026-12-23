package review

import "strings"

// FilterProfile applies the same module selection to local review findings.
func FilterProfile(findings []Finding, profile string, s Session, r Repo) []Finding {
	modules := map[string]bool{"core": true, "memory": true}
	switch profile {
	case "deep":
		return findings
	case "quick":
		modules["privacy"] = true
	case "release":
		modules["privacy"] = true
		modules["release"] = true
	case "web":
		modules["web"] = true
		modules["product"] = true
	case "document":
		modules["documents"] = true
		modules["privacy"] = true
	default:
		var parts []string
		for _, v := range s.UserPrompts[max(0, len(s.UserPrompts)-8):] {
			parts = append(parts, v.Text)
		}
		for _, v := range s.AssistantMessages[max(0, len(s.AssistantMessages)-4):] {
			parts = append(parts, v.Text)
		}
		for _, v := range s.Commands[max(0, len(s.Commands)-20):] {
			parts = append(parts, v.Command)
		}
		diff := r.Diff
		if len(diff) > 12000 {
			diff = diff[:12000]
		}
		parts = append(parts, r.Status, diff)
		text := strings.ToLower(strings.Join(parts, "\n"))
		if rx(`\b(ui|ux|frontend|browser|web app|website|mobile|iphone|responsive|scroll|button|menu|navigation|layout|css|tsx?|jsx?|vue|svelte|astro|next)\b`).MatchString(text) {
			modules["web"] = true
			modules["product"] = true
		}
		if strings.TrimSpace(r.Status) != "" || strings.TrimSpace(r.Diff) != "" {
			modules["code"] = true
		}
		if rx(`\b(private|secret|sensitive|personal|pii|credential|token|\.env|gitignored|ignored|leak|redact)\b`).MatchString(text) {
			modules["privacy"] = true
		}
		if rx(`\b(commit|push|publish|release|deploy|ship|launch|open source|github|public repo|no leaks?|before pushing?)\b`).MatchString(text) {
			modules["privacy"] = true
			modules["release"] = true
		}
		if rx(`\b(product|audience|customer|journey|copy|landing|pricing|onboarding|professional|long[- ]term|architecture|maintainable)\b`).MatchString(text) {
			modules["product"] = true
		}
	}
	special := map[string]string{}
	for _, v := range strings.Fields(`codex-session-not-found acceptance-evidence-gap missing-verification post-edit-verification-missing failed-verification verification-claim-without-evidence risky-command visual-change-not-looked-at live-claim-without-check pushed-claim-but-ahead absence-claim-without-search numbers-without-source stopped-after-tool-error repeated-correction ship-past-failed-check untried-command-for-user publish-after-no-publish-instruction conflict-marker`) {
		special[v] = "core"
	}
	for _, v := range strings.Fields(`secret-like-session-signal secret-in-diff private-file-in-changes home-path-in-diff`) {
		special[v] = "privacy"
	}
	special["local-context-public-surface"] = "release"
	special["learned-no-ci-conflict"] = "memory"
	special["private-context-doc-conflict"] = "memory"
	var out []Finding
	for _, f := range findings {
		idx := strings.LastIndex(f.ID, ":")
		suffix := f.ID
		if idx >= 0 {
			suffix = f.ID[idx+1:]
		}
		module, ok := special[suffix]
		if !ok {
			switch f.Category {
			case "llm":
				out = append(out, f)
				continue
			case "system":
				module = "core"
			case "content":
				if modules["product"] || modules["web"] {
					out = append(out, f)
				}
				continue
			case "flow", "visual", "responsive", "accessibility", "performance", "runtime", "network":
				module = "web"
			case "code":
				module = "code"
			case "document":
				module = "documents"
			default:
				module = "core"
			}
		}
		if modules[module] {
			out = append(out, f)
		}
	}
	return out
}
