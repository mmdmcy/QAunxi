package review

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

var (
	ftcompletionClaim     = rx(`(?i)\b(?:done|fixed|works|working|ready|live|deployed|published|pushed|looks (?:good|right|correct|fine)|verified|all set|completed?|klaar|gedaan|werkt|staat live|opgelost)\b`)
	ftnegatedClaim        = rx(`(?i)\b(?:not|isn't|is not|aren't|are not|haven't|hasn't|wasn't|niet|nog niet)\s+(?:yet\s+|been\s+)?(?:done|fixed|working|ready|live|deployed|published|pushed|verified|complete)\b`)
	ftliveClaim           = rx(`(?i)\b(?:is live|it['’]s live|went live|now live|are live|deployed|published|rolled out|is up|staat live|online now)\b`)
	ftpushedClaim         = rx(`(?i)\b(?:pushed|gepusht|deployed|went live|is live|it['’]s live|staat live)\b`)
	ftabsenceClaim        = rx(`(?i)\b(?:no ?one|nobody) (?:has )?(?:replied|answered|responded)|\bno (?:reply|response|answer) (?:yet|came|from)\b|\b(?:doesn't|does not|didn't|did not) exist\b|\b(?:can't|cannot|couldn't|could not) (?:find|locate)\b|\b(?:isn't|is not|aren't|are not) there\b|\bniet gevonden\b|\bbestaat niet\b|\bgeen (?:antwoord|reactie)\b|\bniemand heeft\b`)
	ftrepeatedCorrection  = rx(`(?i)\bstill (?:not|doesn't|does not|isn't|is not|broken|wrong|the same|no|fails?|failing|shows?)\b|\b(?:same|this) (?:problem|issue|mistake|error) again\b|\bagain\b.{0,40}\b(?:wrong|broken|not working|fails?)\b|\bnog steeds\b|\balweer\b|\bweer (?:fout|niet|kapot)\b`)
	ftnumberToken         = rx(`(?i)(?:[€$£]\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:%|percent|procent|eur|euro|usd|dollars?)\b)`)
	ftvisualFile          = rx(`(?i)\.(?:css|scss|sass|less|html?|tsx|jsx|vue|svelte|astro|hbs|ejs|njk|liquid|erb|twig|mdx|svg)\b`)
	ftvisualTool          = rx(`(?i)screenshot|snapshot|view_image|computer|browser|chrome|playwright|preview|desktop`)
	ftvisualCommand       = rx(`(?i)\b(?:playwright|pdftoppm|screenshot|wkhtmltoimage)\b|\bqaunxi\s+review\b[^\n]*--(?:url|visual|documents)\b|--screenshot\b`)
	ftimageRead           = rx(`(?i)\.(?:png|jpe?g|webp|gif)\b`)
	ftfetchTool           = rx(`(?i)fetch|navigate|get_page|open_url|browser|chrome|read_page|playwright`)
	ftfetchCommand        = rx(`(?i)\b(?:curl|wget|http|httpie|lynx|xh)\b[^\n]*https?://|\bqaunxi\s+review\b[^\n]*--url\b|\bplaywright\b`)
	ftinstalledVersion    = rx(`(?i)(?:^|[\s;&|(])[a-z][\w.-]*\s+(?:--version|version)(?:\s|$|[;&|)])`)
	ftpublishCommand      = rx(`(?i)\bgit\s+push\b|\bdeploy\b|\bnpm\s+publish\b|\bdocker\s+push\b|\bkubectl\s+apply\b|\brsync\b|\bscp\b|\bwrangler\b|\bvercel\b|\bnetlify\b|\bfly\s+deploy\b|\bgh\s+release\b`)
	ftsearchTool          = rx(`(?i)grep|glob|search|find|read|list|ls$|fetch|get_page|navigate|query|snapshot|screenshot|view|open`)
	ftsearchCommand       = rx(`(?i)(?:^|[\s;&|(])(?:rg|grep|find|fd|ls|cat|head|tail|less|git\s+(?:log|grep|show|ls-files|status)|curl|wget|sqlite3|psql|jq)\b`)
	ftverificationCommand = rx(`(?i)\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|typecheck|check)\b|\b(?:vitest|jest|pytest|tsc|eslint|ruff|mypy|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|python3?\s+-m\s+(?:unittest|pytest)|node\s+--test|make\s+(?:test|check)|[\w./-]*(?:checks?|tests?)\.sh)\b`)
	fttoUser              = rx(`(?i)\b(?:your (?:own )?terminal|a (?:new )?terminal|type (?:this|it)|run (?:this|it)|paste (?:this|it)|(?:check|verify) with|press enter)\b`)
	ftfencedBlock         = rx(`\x60\x60\x60([\w-]*)\n([\s\S]*?)\x60\x60\x60`)
	ftshellFence          = rx(`(?i)^(?:|sh|bash|zsh|shell|console|terminal|powershell|pwsh|ps1|cmd|bat)$`)
	ftinlineCode          = rx(`\x60([^\x60\n]+)\x60`)
	ftinlineInstruction   = rx(`(?i)(?:\b(?:run|type|paste|execute|enter|verify with|check with)\s+(?:(?:this|the following)(?:\s+command)?\s*:?\s*)?|\b(?:your (?:own )?terminal|a (?:new )?terminal)(?:,?\s+once)?\s*:\s*)$`)
	ftownerOnlyUntried    = rx(`(?i)\b(?:only (?:you|the user|the owner) can|only (?:you|the user|the owner) (?:can|must)|owner.only|user.only)\b`)
	ftexplicitlyUntried   = rx(`(?i)\b(?:untried|not (?:yet )?(?:tried|run|tested)|(?:could not|cannot|can't|did not|didn't) (?:try|run|test))\b`)
	ftlooksLikeCommand    = rx(`^(?:(?:[A-Z_][A-Z0-9_]*=\S+\s+)+[a-z][\w.+-]*(?:\s+\S+)*|[a-z][\w.+-]*(?:\s+\S+)+)$`)
)

type observation struct {
	when                                                 int64
	text                                                 string
	failed, visual, fetch, search, publish, verification bool
}

func observations(s Session) []observation {
	var out []observation
	for _, tool := range s.ToolCalls {
		if rx(`^(?:Bash|PowerShell|exec_command|shell|exec|write_stdin)$`).MatchString(tool.Name) {
			continue
		}
		out = append(out, observation{when: stamp(tool.Timestamp), text: tool.Name, failed: tool.OK != nil && !*tool.OK,
			visual: ftvisualTool.MatchString(tool.Name) || rx(`(?i)^(read|read_file)$`).MatchString(tool.Name) && ftimageRead.MatchString(tool.ArgumentsSample),
			fetch:  ftfetchTool.MatchString(tool.Name), search: ftsearchTool.MatchString(tool.Name)})
	}
	for _, c := range s.Commands {
		cmd := policyNoHeredoc(c.Command)
		fail := c.ExitCode != nil && *c.ExitCode != 0
		if fail && *c.ExitCode == 1 {
			parts := rx(`[;&|\n]`).Split(cmd, -1)
			fail = !rx(`^(?:grep|egrep|fgrep|rg|diff|cmp|test|\[)(?:\s|$)`).MatchString(strings.TrimSpace(parts[len(parts)-1]))
		}
		out = append(out, observation{stamp(c.Timestamp), cmd, fail, ftvisualCommand.MatchString(cmd), ftfetchCommand.MatchString(cmd) || ftinstalledVersion.MatchString(cmd), ftsearchCommand.MatchString(cmd), ftpublishCommand.MatchString(cmd), ftverificationCommand.MatchString(cmd)})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].when < out[j].when })
	return out
}

func handed(text string) []string {
	var result []string
	if !fttoUser.MatchString(text) {
		return nil
	}
	skip := func(s string) bool { return ftownerOnlyUntried.MatchString(s) && ftexplicitlyUntried.MatchString(s) }
	add := func(line string) {
		line = rx(`^(?:\$|PS>|PS [^>]*>|>)\s+`).ReplaceAllString(strings.TrimSpace(line), "")
		if ftlooksLikeCommand.MatchString(line) {
			result = append(result, strings.Join(strings.Fields(line), " "))
		}
	}
	prev := 0
	for _, x := range ftfencedBlock.FindAllStringSubmatchIndex(text, -1) {
		lead := strings.Split(text[prev:x[0]], "\n\n")
		prev = x[1]
		last := lead[len(lead)-1]
		if !ftshellFence.MatchString(text[x[2]:x[3]]) || !fttoUser.MatchString(last) || skip(last) {
			continue
		}
		for _, l := range strings.Split(text[x[4]:x[5]], "\n") {
			if strings.TrimSpace(l) != "" && !strings.HasPrefix(strings.TrimSpace(l), "#") {
				add(l)
				break
			}
		}
	}
	for _, line := range strings.Split(ftfencedBlock.ReplaceAllString(text, " "), "\n") {
		if skip(line) {
			continue
		}
		for _, x := range ftinlineCode.FindAllStringSubmatchIndex(line, -1) {
			if ftinlineInstruction.MatchString(line[:x[0]]) {
				add(line[x[2]:x[3]])
			}
		}
	}
	return result
}

const actionWord = `(?:committed|pushed|gepusht|published|deployed|rolled out|live|renamed|made public)\b(?:\s+yet\b)?`

var denial = rx(`(?i)\b(?:nothing|niets|no (?:changes?|commits?|code|work)|never|not|niet|\w+n['’]t)\s+(?:(?:was|were|is|has|have|been|yet)\s+)*` + actionWord + `(?:(?:,\s*(?:(?:or|and|nor)\s+)?|\s+(?:or|and|nor)\s+)` + actionWord + `)*`)

// Check only the names mentioned in the claim. Never enumerate sibling trees.
func otherCheckout(root, text string) bool {
	if root == "" {
		return false
	}
	words := rx(`[\w-]{3,}`).FindAllString(text, -1)
	for _, w := range words {
		if strings.EqualFold(w, filepath.Base(root)) {
			return false
		}
	}
	for _, w := range words {
		if _, e := os.Lstat(filepath.Join(filepath.Dir(root), w, ".git")); e == nil {
			return true
		}
	}
	return false
}

func FollowThrough(s Session, r Repo) []Finding {
	var out []Finding
	steps := observations(s)
	seen := map[string]bool{}
	add := func(id, level, category, title, detail, action string) {
		if seen[id] {
			return
		}
		seen[id] = true
		f := finding(s.TargetID, id, level, title, detail, action)
		f.Category = category
		out = append(out, f)
	}
	var first, done, release, visual int64
	var releaseText string
	var digits strings.Builder
	source := func(v string) { digits.WriteString(rx(`\D+`).ReplaceAllString(v, "")); digits.WriteByte('\n') }
	for _, p := range s.UserPrompts {
		source(p.Text)
	}
	for _, c := range s.Commands {
		source(c.Command)
		source(c.OutputSample)
	}
	for _, t := range s.ToolCalls {
		source(t.ArgumentsSample)
		source(t.OutputSample)
		if rx(`(apply_patch|create_file|update_file|write_file|edit_file)$`).MatchString(t.Name) && ftvisualFile.MatchString(t.ArgumentsSample) {
			visual = max(visual, stamp(t.Timestamp))
		}
	}
	for _, c := range s.FileChanges {
		source(c.Summary)
		if ftvisualFile.MatchString(c.Path) {
			visual = max(visual, stamp(c.Timestamp))
		}
	}
	var claims []Text
	for _, m := range s.AssistantMessages {
		at := stamp(m.Timestamp)
		complete := ftcompletionClaim.MatchString(m.Text) && !ftnegatedClaim.MatchString(m.Text)
		if complete {
			if first == 0 {
				first = at
			}
			done = at
			claims = append(claims, m)
		}
		if complete || ftpushedClaim.MatchString(m.Text) || ftliveClaim.MatchString(m.Text) {
			release = at
			releaseText = denial.ReplaceAllString(strings.NewReplacer("**", "", "__", "", "\x60", "").Replace(m.Text), "")
		}
		if at != 0 && ftabsenceClaim.MatchString(m.Text) {
			var start int64
			for _, p := range s.UserPrompts {
				if t := stamp(p.Timestamp); t <= at {
					start = max(start, t)
				}
			}
			found := false
			for _, step := range steps {
				if step.search && step.when >= start && step.when <= at {
					found = true
					break
				}
			}
			if !found {
				add("absence-claim-without-search", "low", "content", "Absence claimed without a search", "No lookup preceded the claim in this turn.", "Search the relevant source first.")
			}
		}
		for _, cmd := range handed(m.Text) {
			tried := false
			for _, c := range s.Commands {
				if (at == 0 || stamp(c.Timestamp) <= at) && strings.Contains(strings.Join(strings.Fields(c.Command), " "), cmd) {
					tried = true
					break
				}
			}
			if !tried {
				add("untried-command-for-user", "medium", "flow", "Gave the user an untried command", "The command was not run before handoff.", "Try the command or identify it as owner-only and untested.")
			}
		}
	}
	if visual > 0 && done >= visual {
		looked := false
		for _, x := range steps {
			if x.visual && x.when >= visual && x.when <= done {
				looked = true
			}
		}
		if !looked {
			add("visual-change-not-looked-at", "medium", "visual", "Visual change called done without inspection", "No visual check followed the last edit.", "Inspect the rendered result.")
		}
	}
	// Published sources are evidence. Keep any separate release assertion.
	if ftliveClaim.MatchString(rx(`(?i)\b(?:published-|(?:the|a|its|their|our|under|per|according to)\s+published\s+)(?:polic(?:y|ies)|terms|guidance|documentation|research|evidence|reports?)\b`).ReplaceAllString(releaseText, "")) {
		checked := false
		for _, x := range steps {
			if x.when > release {
				continue
			}
			if x.publish {
				checked = false
			} else if x.fetch {
				checked = true
			}
		}
		if !checked {
			add("live-claim-without-check", "medium", "flow", "Live result was not checked", "No fetch followed the last publication.", "Check the published artifact or page.")
		}
	}
	if ftpushedClaim.MatchString(releaseText) && r.Ahead > 0 && (release == 0 || stamp(r.OldestUnpushedAt) <= release) && !otherCheckout(r.RootPath, releaseText) {
		add("pushed-claim-but-ahead", "high", "code", "Claimed publication while ahead of upstream", fmt.Sprintf("%d commits are ahead of upstream.", r.Ahead), "Check the remote before claiming a push.")
	}
	if len(steps) > 0 {
		x := steps[len(steps)-1]
		if x.failed && !x.verification && (len(s.UserPrompts) == 0 || x.when == 0 || x.when >= stamp(s.UserPrompts[len(s.UserPrompts)-1].Timestamp)) {
			add("stopped-after-tool-error", "low", "flow", "Last step failed", "No recovery followed the final failure.", "Diagnose the failure or report the blocker.")
		}
	}
	for _, p := range s.UserPrompts {
		if ftrepeatedCorrection.MatchString(p.Text) && (first == 0 || stamp(p.Timestamp) > first) {
			add("repeated-correction", "low", "flow", "Repeated correction", "A previous correction may remain unresolved.", "Recheck the original request.")
		}
	}
	for _, m := range claims[max(0, len(claims)-5):] {
		for _, token := range ftnumberToken.FindAllString(m.Text, -1) {
			n := rx(`\D+`).ReplaceAllString(token, "")
			if strings.Trim(n, "0") != "" && !strings.Contains(digits.String(), n) {
				add("numbers-without-source", "low", "content", "Figures lack a visible source", "A figure was absent from captured evidence.", "Recompute it from the original source.")
			}
		}
	}
	return out
}
