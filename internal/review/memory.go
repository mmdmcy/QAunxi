package review

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// Standards reads active, usable standards from the global and per-repository stores.
func Standards(state, cwd string) ([]string, error) {
	cwd, err := filepath.Abs(cwd)
	if err != nil {
		return nil, err
	}
	key := strings.Trim(rx(`[^A-Za-z0-9._-]+`).ReplaceAllString(filepath.Base(cwd), "-"), "-")
	if key == "" {
		key = "item"
	}
	hash := sha256.Sum256([]byte(cwd))
	key += "-" + hex.EncodeToString(hash[:])[:12]
	var result []string
	for _, path := range []string{filepath.Join(state, "memory", "global.json"), filepath.Join(state, "memory", "repos", key+".json")} {
		raw, e := os.ReadFile(path)
		if e != nil {
			continue
		}
		var store struct {
			Version int `json:"version"`
			Entries []struct {
				ID         *string  `json:"id"`
				Kind       string   `json:"kind"`
				Scope      string   `json:"scope"`
				Status     string   `json:"status"`
				Text       *string  `json:"text"`
				Confidence *float64 `json:"confidence"`
				Tags       []any    `json:"tags"`
				Evidence   []any    `json:"evidence"`
				Hits       *float64 `json:"hits"`
				CreatedAt  *string  `json:"createdAt"`
				UpdatedAt  *string  `json:"updatedAt"`
			} `json:"entries"`
		}
		if json.Unmarshal(raw, &store) != nil || store.Version != 1 {
			continue
		}
		for _, v := range store.Entries {
			if v.ID == nil || v.Text == nil || v.Confidence == nil || v.Hits == nil || v.CreatedAt == nil || v.UpdatedAt == nil || v.Tags == nil || v.Evidence == nil || v.Status != "active" || (v.Kind != "user-standard" && v.Kind != "agent-habit") || (v.Scope != "global" && v.Scope != "repo") {
				continue
			}
			var evidence []string
			for _, e := range v.Evidence {
				if t, ok := e.(string); ok {
					evidence = append(evidence, t)
				}
			}
			if usableStandard(*v.Text, strings.Join(evidence, "\n")) {
				result = append(result, *v.Text)
				if len(result) == 40 {
					return result, nil
				}
			}
		}
	}
	return result, nil
}

func usableStandard(text, evidence string) bool {
	t := strings.Join(strings.Fields(text), " ")
	if len(t) < 12 || len(t) > 200 || strings.HasPrefix(t, "...") || strings.HasSuffix(t, "...") || strings.ContainsAny(t, "?…") {
		return false
	}
	if rx(`(?i)# agents\.md instructions|<environment_context>|<permissions instructions>|<skills_instructions>|<plugins_instructions>|<apps_instructions>|<recommended_plugins>|<workspace_roots>|<skill>|<available_skills>|<multi_agent_mode>|<system-reminder>|<command-name>|<local-command-stdout>|<task-notification>|base directory for this skill|you are codex, an agent based on|you are claude code`).MatchString(text + "\n" + evidence) {
		return false
	}
	if rx(`(?i)\b(?:fianc[eé]e?|go(?:ing)? on dates?|take (?:her|him) out|sex(?:ual)?|grand(?:ma|pa|mother|father)|hours? of sleep|go(?:ing)? to bed|big meal|diet(?:ing)?|weight loss|(?:my|see a|visit a|go to the) doctor|therap(?:y|ist)|depress(?:ed|ion)|panic attack|mental health|medication|pregnan(?:t|cy)|illness|pray(?:er|ing)?|faith|jesus|allah|religio(?:n|us)|i'm feeling|im feeling|i'm struggling|im struggling|struggling with life|crying|heartbroken|sacrific(?:e|ing) too much|commut(?:e|ing))\b`).MatchString(t) {
		return false
	}
	if rx(`(?i)\b(?:girlfriend|boyfriend|girl friend|boy friend|my (?:wife|husband|partner|spouse|ex|mom|mum|mother|dad|father|parents|son|daughter|kids|children|family|brother|sister|friends?|grandma|grandpa)|dating|romance|romantic|marriage|married|honeymoon|bedtime|insomnia|meals?|calories|diet|gym|workout|my health|therapy|therapist|depression|anxiety|hospital|bible|church|mosque|synagogue|prayer|religion|i feel|my life|lonely|public transport|commute|commuting|by (?:train|bus|tram)|my (?:salary|rent|debt|mortgage|bank account|savings))\b`).MatchString(t) {
		return false
	}
	if rx(`(?:^|[\s'"(])(?:/home/|/Users/|[A-Za-z]:\\Users\\)|\b[\w.+-]+@[\w-]+\.[\w.-]+\b`).MatchString(t) || rx(`(?i)(?:^|[\s(,])(?:i|me|my|mine|i'm|im|i've|i'd|myself|dont|doesnt|didnt|cant|wont|isnt|arent|u|ur|plz|pls|lol|idk|tbh|whoa|wanna|gonna|gotta|kinda|yknow|smth|rly|cuz|bc|btw|imo)(?:[\s,.!;:)]|$)`).MatchString(t) || rx(`^[a-z]`).MatchString(t) {
		return false
	}
	body := t
	if i := strings.Index(t, ":"); i > 0 && i <= 40 {
		body = strings.TrimSpace(t[i+1:])
	}
	if len(strings.Fields(body)) == 0 {
		return false
	}
	first := strings.ToLower(strings.Fields(body)[0])
	first = rx(`[^a-z']`).ReplaceAllString(first, "")
	lead := strings.ToLower(strings.Fields(t)[0])
	lead = rx(`[^a-z']`).ReplaceAllString(lead, "")
	openers := " add after apply ask avoid base before check commit compare confirm distinguish do don't dont ensure explain fix flag follow for give hold if in include judge keep label leave let look make measure move name never no only open prefer push put read recompute record remove render report require respect review run say show state stop test treat try use verify watch when write always bind close copy describe document expose limit link mark match pin prove restart roll set share sign split store sync update wait trace decide search retry "
	if !strings.Contains(openers, " "+first+" ") && !strings.Contains(openers, " "+lead+" ") && !rx(`(?i)\b(?:must|must not|should|should not|never|always|is never|are never|belongs? in|stays?)\b`).MatchString(body) {
		return false
	}
	for _, ip := range rx(`\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b`).FindAllString(t, -1) {
		if ip != "127.0.0.1" && ip != "0.0.0.0" {
			return false
		}
	}
	if !strings.Contains(openers, " "+first+" ") && !strings.Contains(openers, " "+lead+" ") && rx(`(?i)^(?:yeah|yes|ok|okay|so|and|but|also|well|please|just|i|you|we|maybe|what|why|how|can|could|would|is|are|it|this|that|they|there)\b`).MatchString(body) {
		return false
	}
	return engineeringStandard.MatchString(t)
}

var engineeringStandard = rx(`(?i)\b(?:qa|test(?:s|ed|ing)?|verif(?:y|ied|ication)|check(?:s|ed)?|build|lint|typecheck|compile|smoke|commit(?:s|ted)?|push(?:ed|es)?|branch|merge|pull request|pr|repo(?:s|sitory|sitories)?|git|gitignore|ci|workflow|deploy(?:s|ed|ment)?|release|publish(?:ed)?|ship|code|script|command|cli|api|config(?:uration)?|secrets?|credentials?|tokens?|keys?|password|private|public|privacy|personal data|leaks?|docs?|documentation|readme|agents\.md|files?|folders?|backups?|ui|ux|frontend|mobile|phone|desktop|layout|screenshots?|pages?|pdfs?|documents?|deliverables?|reports?|numbers?|figures?|charts?|data|sources?|evidence|claims?|product|customers?|audience|users?|copy|links?|buttons?|menus?|scroll(?:ing)?|navigation|viewports?|design|accessib(?:le|ility)|contrast|colou?rs?|fonts?|servers?|services?|proxy|proxies|tunnels?|remote|auth(?:entication|orization)?|dashboards?|gui|transcripts?|sessions?|agents?|memory|standards?|architecture|maintainab(?:le|ility)|dependenc(?:y|ies)|licen[cs]es?|install(?:s|ed)?|updates?|versions?|database|migrations?|logs?|errors?|bugs?|fix(?:es|ed)?|regressions?|edge cases?|render(?:s|ed)?|whitespace|captions?|appendi(?:x|ces)|tables?|images?|lists?|outputs?|inputs?|forms?|browser|site|website|app|tools?|changes?|edits?|diffs?|state|run(?:s)?|exposure|firewall|external|internal|client|recipient|email|message|drafts?|modules?|objects?|classes?|functions?|methods?|abstractions?|interfaces?|types?|packages?|libraries|library|programs?|systems?|facts?|assumptions?|measure(?:d|ments?)?|parts?|layers?|environments?|access|accounts?|profiles?|devices?|requests?|mistakes?|steps?|corrections?)\b`)
