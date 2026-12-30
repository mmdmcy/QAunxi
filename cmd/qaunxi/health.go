package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"qaunxi/internal/analyze"
	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

const (
	healthSchemaVersion = "qaunxi.health.v1"
	maxHealthFileBytes  = 30 * 1024 * 1024
	minAssistantSteps   = 3
	stopBlockThreshold  = 3
	lowHealthThreshold  = 50
)

// HealthReport is the structured output of `qaunxi trace health`.
type HealthReport struct {
	SchemaVersion   string          `json:"schema_version"`
	Version         string          `json:"version"`
	Healthy         bool            `json:"healthy"`
	Detail          string          `json:"detail"`
	SessionsChecked int             `json:"sessions_checked"`
	Findings        []HealthFinding `json:"findings"`
}

// HealthFinding describes one high-signal drift finding for health checks.
type HealthFinding struct {
	Code     string `json:"code"`
	Severity string `json:"severity"`
	Subject  string `json:"subject"`
	Title    string `json:"title"`
	Detail   string `json:"detail"`
	Fix      string `json:"fix"`
}

type healthSession struct {
	rep        analyze.Report
	stopBlocks int
}

func cmdTraceHealth(args []string, stateDir string) int {
	fs := flag.NewFlagSet("trace health", flag.ContinueOnError)
	since := fs.String("since", "24h", "only analyze sessions modified within this duration")
	limit := fs.Int("limit", 25, "max recent candidate transcripts to scan")
	prov := fs.String("provider", "all", "provider filter")
	dir := fs.String("dir", "", "explicit transcript directory")
	storePath := fs.String("store", defaultPlaybookPath(stateDir), "playbook json path")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	dur, err := time.ParseDuration(*since)
	if err != nil || dur <= 0 {
		fmt.Fprintf(os.Stderr, "qaunxi trace health: invalid --since duration %q\n", *since)
		return 2
	}
	if *format != "text" && *format != "json" {
		fmt.Fprintf(os.Stderr, "qaunxi trace health: invalid --format %q (expected text or json)\n", *format)
		return 2
	}
	store, err := playbook.Load(*storePath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace health:", err)
		return 2
	}
	list, err := trace.Discover(trace.DiscoverOptions{Provider: *prov, Dir: *dir, Limit: *limit})
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace health:", err)
		return 2
	}

	cutoff := time.Now().Add(-dur)
	// Health never emits transcript text, so skip secret-redaction regex passes.
	opts := trace.ParseOptions{}
	var sessions []healthSession
	for _, s := range list {
		if s.ModTime.Before(cutoff) {
			break
		}
		if s.SizeBytes > maxHealthFileBytes {
			continue
		}
		tr, perr := trace.ParseFile(s.Path, s.Provider, opts)
		if perr != nil {
			continue
		}
		rep := analyze.Analyze(tr)
		if rep.IsSubagent || rep.Metrics.AssistantSteps < minAssistantSteps {
			continue
		}
		sessions = append(sessions, healthSession{
			rep:        rep,
			stopBlocks: countStopGateBlocks(tr),
		})
	}

	hr := evaluateHealth(sessions, store, *since, version)
	if *format == "json" {
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		if err := enc.Encode(hr); err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace health:", err)
			return 2
		}
		return 0
	}
	fmt.Print(formatHealthText(hr))
	return 0
}

func evaluateHealth(sessions []healthSession, store playbook.Store, sinceLabel, ver string) HealthReport {
	findings := []HealthFinding{}

	var compacted []string
	var newestCompacted string
	var stopBlocked []string
	var newestStopBlocked string
	var lowHealth []string
	var newestLowHealth string

	reports := make([]analyze.Report, 0, len(sessions))
	for _, hs := range sessions {
		rep := hs.rep
		reports = append(reports, rep)
		sid := shortSessionID(rep.SessionID)

		if rep.Metrics.CompactionCount > 0 {
			if newestCompacted == "" {
				newestCompacted = sid
			}
			compacted = append(compacted, fmt.Sprintf("%s (%dx)", sid, rep.Metrics.CompactionCount))
		}
		if hs.stopBlocks >= stopBlockThreshold {
			if newestStopBlocked == "" {
				newestStopBlocked = sid
			}
			stopBlocked = append(stopBlocked, fmt.Sprintf("%s (%d blocks)", sid, hs.stopBlocks))
		}
		if rep.HealthScore < lowHealthThreshold {
			if newestLowHealth == "" {
				newestLowHealth = sid
			}
			lowHealth = append(lowHealth, fmt.Sprintf("%s (score %d)", sid, rep.HealthScore))
		}
	}

	if len(compacted) > 0 {
		findings = append(findings, HealthFinding{
			Code:     "compaction-amnesia",
			Severity: "warn",
			Subject:  newestCompacted,
			Title:    fmt.Sprintf("QAunxi: %d session(s) hit context compaction in last %s", len(compacted), sinceLabel),
			Detail:   strings.Join(compacted, ", "),
			Fix:      "qaunxi trace analyze " + newestCompacted,
		})
	}
	if len(stopBlocked) > 0 {
		findings = append(findings, HealthFinding{
			Code:     "repeated-stop-blocks",
			Severity: "warn",
			Subject:  newestStopBlocked,
			Title:    fmt.Sprintf("QAunxi: %d session(s) hit >=%d Stop-gate blocks in last %s", len(stopBlocked), stopBlockThreshold, sinceLabel),
			Detail:   strings.Join(stopBlocked, ", "),
			Fix:      "qaunxi trace analyze " + newestStopBlocked,
		})
	}
	if len(lowHealth) >= 2 {
		findings = append(findings, HealthFinding{
			Code:     "low-health-cluster",
			Severity: "warn",
			Subject:  newestLowHealth,
			Title:    fmt.Sprintf("QAunxi: %d sessions scored below %d in last %s", len(lowHealth), lowHealthThreshold, sinceLabel),
			Detail:   strings.Join(lowHealth, ", "),
			Fix:      "qaunxi trace analyze " + newestLowHealth,
		})
	}

	filtered := filterHealthPlaybook(store)
	if len(filtered.Cases) > 0 && len(reports) > 0 {
		vr := playbook.Verify(filtered, reports)
		hits := map[string][]string{}
		seen := map[string]map[string]bool{}
		for _, res := range vr.Results {
			if res.Status != "REGRESSED" {
				continue
			}
			if seen[res.CaseID] == nil {
				seen[res.CaseID] = map[string]bool{}
			}
			if seen[res.CaseID][res.SessionID] {
				continue
			}
			seen[res.CaseID][res.SessionID] = true
			hits[res.CaseID] = append(hits[res.CaseID], shortSessionID(res.SessionID))
		}
		for _, c := range filtered.Cases {
			ids := hits[c.ID]
			if len(ids) < playbookAlertThreshold(c) {
				continue
			}
			detail := strings.Join(ids, ", ")
			if c.Title != "" && c.Title != c.ID {
				detail = fmt.Sprintf("%s (%s)", c.Title, detail)
			}
			findings = append(findings, HealthFinding{
				Code:     "playbook-regression",
				Severity: "warn",
				Subject:  c.ID,
				Title:    fmt.Sprintf("QAunxi: playbook case %s regressed in %d session(s)", c.ID, len(ids)),
				Detail:   detail,
				Fix:      "qaunxi trace verify --provider all --limit 10",
			})
		}
	}

	return HealthReport{
		SchemaVersion:   healthSchemaVersion,
		Version:         ver,
		Healthy:         true,
		Detail:          fmt.Sprintf("%d interactive session(s) in last %s, %d finding(s)", len(sessions), sinceLabel, len(findings)),
		SessionsChecked: len(sessions),
		Findings:        findings,
	}
}

func filterHealthPlaybook(store playbook.Store) playbook.Store {
	out := playbook.Store{Version: store.Version}
	for _, c := range store.Cases {
		if c.Kind != "failure" {
			continue
		}
		if isExcludedHealthCase(c) {
			continue
		}
		out.Cases = append(out.Cases, c)
	}
	return out
}

func isExcludedHealthCase(c playbook.Case) bool {
	if c.ID == "stay-under-200k" || c.ID == "no-cache-spikes" {
		return true
	}
	return strings.Contains(c.MetricRule, "max_context_tokens")
}

func playbookAlertThreshold(c playbook.Case) int {
	if c.ID == "no-compaction" || c.ID == "negative-constraint-violation" || c.DetectorID == "negative-constraint-violation" {
		return 1
	}
	return 2
}

func countStopGateBlocks(tr *trace.Trace) int {
	count := 0
	for _, s := range tr.Steps {
		if isStopGateBlockStep(s) {
			count++
		}
	}
	return count
}

func isStopGateBlockStep(s trace.Step) bool {
	if s.Source != "system" {
		return false
	}
	trimmed := strings.TrimSpace(s.Text)
	if strings.HasPrefix(trimmed, `<hook_prompt hook_run_id="stop:`) {
		return strings.Contains(trimmed, ">QAunxi reviewed this session before the stop")
	}
	// Exclude inter-agent message relays and background task notifications that may quote hook text.
	if strings.Contains(trimmed, "[Message] timestamp=") {
		return false
	}
	if strings.Contains(trimmed, `Task id "`) && strings.Contains(trimmed, "finished with result:") {
		return false
	}
	body := trimmed
	if strings.HasPrefix(body, "<SYSTEM_MESSAGE>") {
		body = strings.TrimSpace(strings.TrimPrefix(body, "<SYSTEM_MESSAGE>"))
	}
	body = strings.TrimSpace(strings.TrimSuffix(body, "</SYSTEM_MESSAGE>"))
	return strings.HasPrefix(body, "Stop hook blocked termination: qaunxi Stop gate:") ||
		strings.HasPrefix(body, "qaunxi Stop gate:")
}

func shortSessionID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func formatHealthText(hr HealthReport) string {
	var b strings.Builder
	fmt.Fprintf(&b, "qaunxi trace health: %s\n", hr.Detail)
	for _, f := range hr.Findings {
		fmt.Fprintf(&b, "  [%s] %s (%s): %s\n", strings.ToUpper(f.Severity), f.Code, f.Subject, f.Title)
		if f.Detail != "" {
			fmt.Fprintf(&b, "         %s\n", f.Detail)
		}
		if f.Fix != "" {
			fmt.Fprintf(&b, "         fix: %s\n", f.Fix)
		}
	}
	return b.String()
}
