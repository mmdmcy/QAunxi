package trace

import (
	"regexp"
	"strings"
)

var (
	rxEnvSecret = regexp.MustCompile(`(?i)\b(OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|API_KEY|PASSWORD|PASSWD|PASS|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|CSRF_TOKEN|TOKEN|SECRET|PRIVATE_KEY)\s*([=:])\s*([^\s"',;}\]]+)`)
	rxBearer    = regexp.MustCompile(`\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}`)
	rxOpenAIKey = regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{12,}`)
	rxGoogleKey = regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{30,}`)
	rxGitHubKey = regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}`)
)

// Redact replaces common secret patterns in s and returns the sanitized string plus replacement count.
func Redact(s string, opts ParseOptions) (string, int) {
	if s == "" {
		return s, 0
	}
	count := 0
	if opts.RedactSecrets {
		s = rxEnvSecret.ReplaceAllStringFunc(s, func(m string) string {
			sub := rxEnvSecret.FindStringSubmatch(m)
			if len(sub) < 4 {
				return m
			}
			val := sub[3]
			if strings.HasPrefix(val, "$") || strings.EqualFold(val, "[redacted]") || strings.EqualFold(val, "redacted") {
				return m
			}
			count++
			return sub[1] + sub[2] + "[redacted]"
		})
		s = rxBearer.ReplaceAllStringFunc(s, func(m string) string {
			count++
			return "Bearer [redacted]"
		})
		for _, rx := range []*regexp.Regexp{rxOpenAIKey, rxGoogleKey, rxGitHubKey} {
			s = rx.ReplaceAllStringFunc(s, func(m string) string {
				count++
				return "[redacted-key]"
			})
		}
	}
	if opts.RedactPaths && opts.HomeDir != "" {
		if strings.Contains(s, opts.HomeDir) {
			s = strings.ReplaceAll(s, opts.HomeDir, "~")
		}
		if slash := strings.ReplaceAll(opts.HomeDir, `\`, `/`); slash != opts.HomeDir && strings.Contains(s, slash) {
			s = strings.ReplaceAll(s, slash, "~")
		}
	}
	return s, count
}

// Truncate keeps text bounded for UI/report display while preserving head and tail.
func Truncate(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	if max < 80 {
		return s[:max]
	}
	half := (max - 32) / 2
	return s[:half] + "\n...[truncated]...\n" + s[len(s)-half:]
}
