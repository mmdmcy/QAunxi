package review

import (
	"fmt"
	"path/filepath"
	"strings"
)

var credential = rx(`\b(?:[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Z0-9_]*|[a-z0-9_-]*(?:api[_-]?key|token|secret|password|private[_-]?key)[a-z0-9_-]*|[a-z][A-Za-z0-9]*(?:ApiKey|Token|Secret|Password|PrivateKey)[A-Za-z0-9]*)\s*=\s*["']?[^\s"',}]{6,}`)
var token = rx(`(?i)\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|bearer\s+[A-Za-z0-9._~-]{12,})\b`)
var placeholder = rx(`(?i)\[redacted\]|<redacted>|redacted|placeholder|example|fixture|dummy|fake|test|your[_-]|xxx|\$\{[A-Z0-9_]+(?::-)?\}|(?:^|_)from_[a-z0-9_]+_account\b|\b(?:sk|pk|rk)_(?:live|test)_\*|\b(?:whsec|price)_\*|\bexpect\(|\.?toContain\(`)
var privateName = rx(`(?i)^(?:\.env(?:\..+)?|.+\.(?:pem|p12|pfx|key))$`)
var exampleName = rx(`(?i)^(?:\.env\.(?:example|sample|template|dist)|.+\.example\.(?:env|toml|json|ya?ml))$`)
var homePath = rx(`(?:/home/|/Users/|[A-Za-z]:\\\\?Users\\\\?)([A-Za-z0-9._-]+)`)
var genericHome = rx(`(?i)^(?:user|username|me|you|your[-_]?name|name|example|runner|ubuntu|admin|root|test|dev|app|node|shared|public|default)$`)

func redactPolicy(s string) string {
	for _, p := range []string{`\b(sk-)[A-Za-z0-9_-]{8,}`, `\b(ghp_|github_pat_)[A-Za-z0-9_]{8,}`, `\b(xox[baprs]-)[A-Za-z0-9-]{8,}`, `(?i)\b(bearer\s+)[A-Za-z0-9._~-]{8,}`, `(?i)\b([A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Z0-9_]*\s*=\s*)["']?[^\s"',}]+`} {
		s = rx(p).ReplaceAllString(s, `${1}[redacted]`)
	}
	return s
}
func maxPolicy(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
func RepoChecks(r Repo) []Finding {
	var added, secrets, files, conflicts, homes []string
	for _, l := range strings.Split(r.Diff, "\n") {
		if strings.HasPrefix(l, "+") && !strings.HasPrefix(l, "+++") {
			added = append(added, l[1:])
		}
	}
	for _, l := range added {
		if strings.Contains(l, "BEGIN PRIVATE KEY") || rx(`BEGIN (?:RSA |OPENSSH |EC |DSA )PRIVATE KEY`).MatchString(l) || ((credential.MatchString(l) || token.MatchString(l)) && !placeholder.MatchString(l)) {
			secrets = append(secrets, maxPolicy(redactPolicy(strings.TrimSpace(l)), 200))
		}
		if rx(`^(?:<{7}|>{7})(?:\s|$)|^={7}$`).MatchString(l) {
			conflicts = append(conflicts, l)
		}
		for _, m := range homePath.FindAllStringSubmatch(l, -1) {
			if !genericHome.MatchString(m[1]) {
				homes = append(homes, maxPolicy(strings.TrimSpace(l), 200))
				break
			}
		}
	}
	for _, l := range strings.Split(r.Status, "\n") {
		if len(l) < 3 {
			continue
		}
		p := strings.TrimSpace(l[3:])
		parts := strings.Split(p, " -> ")
		p = strings.Trim(parts[len(parts)-1], `"`)
		name := filepath.Base(p)
		if privateName.MatchString(name) && !exampleName.MatchString(name) {
			files = append(files, strings.TrimSpace(l))
		}
	}
	var out []Finding
	add := func(id, sev, title, detail, rec string, lines []string) {
		if len(lines) == 0 {
			return
		}
		if len(lines) > 5 {
			lines = lines[:5]
		}
		out = append(out, finding(r.TargetID, id, sev, title, detail, rec, lines...))
	}
	add("secret-in-diff", "critical", "A secret-like value is in the changes", fmt.Sprintf("%d added line(s) hold a key, token, password or private key.", len(secrets)), "Take the value out of the change, keep it in an ignored local file or a secret store, and rotate it if it was ever committed or pushed.", secrets)
	add("private-file-in-changes", "high", "A private file is among the changes", fmt.Sprintf("%d changed or new file(s) are environment or key files (.env, .pem, .key, .p12).", len(files)), "Add the file to .gitignore and keep it out of the commit; commit an example file with placeholder values instead.", files)
	add("conflict-marker", "high", "Merge conflict markers are left in the changes", fmt.Sprintf("%d added line(s) are conflict markers (<<<<<<<, =======, >>>>>>>).", len(conflicts)), "Resolve each conflict, remove the markers, and run the tests again.", conflicts)
	add("home-path-in-diff", "medium", "A personal home folder path is in the changes", fmt.Sprintf("%d added line(s) hold a path under someone's home folder, which names the person and their machine.", len(homes)), "Use a path relative to the project, an environment variable or ~, or a neutral example such as /home/user.", homes)
	return out
}
