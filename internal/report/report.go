package report

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"html/template"
	"strings"

	"qaunxi/internal/analyze"
	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

//go:embed offline.html
var offlineHTMLTemplate string

// FormatAnalyzeText renders a crisp terminal summary for a single analyzed trace.
func FormatAnalyzeText(r analyze.Report) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Session:  %s (%s)\n", r.SessionID, r.Provider)
	fmt.Fprintf(&b, "Title:    %s\n", r.Title)
	fmt.Fprintf(&b, "Model:    %s (switches: %d)\n", emptyFallback(r.PrimaryModel, "unknown"), r.ModelSwitches)
	fmt.Fprintf(&b, "Health:   %d/100 (grade %s)\n", r.HealthScore, r.Grade)
	m := r.Metrics
	fmt.Fprintf(&b, "Volume:   %d steps | %d user turns | %d assistant steps | %d tools (%d err)\n",
		m.TotalSteps, m.UserTurns, m.AssistantSteps, m.ToolCallCount, m.ToolErrorCount)
	fmt.Fprintf(&b, "Context:  peak %s tok | compactions %d | cache %.1f%% | out avg %d tok\n",
		fmtTokens(m.MaxContextTokens), m.CompactionCount, m.CacheHitRatio*100, m.AvgOutputTokens)
	if m.EstCostUSD > 0 {
		fmt.Fprintf(&b, "Cost:     est $%.2f (uncached $%.2f | cache $%.2f | out $%.2f | saved $%.2f)",
			m.EstCostUSD, m.EstUncachedInputCostUSD, m.EstCacheReadCostUSD, m.EstOutputCostUSD, m.EstCacheSavedUSD)
		if m.CacheMissSpikes > 0 {
			fmt.Fprintf(&b, " | %d cold-prefill spike(s)", m.CacheMissSpikes)
		}
		b.WriteByte('\n')
	}
	fmt.Fprintf(&b, "Thinking: %d/%d steps (%.0f%%) | avg %d chars | est hidden avg %d tok (%d <50) | dup reads %d | frustration %d\n",
		m.ThinkingSteps, m.AssistantSteps, m.ThinkingCoverage*100, m.AvgThinkingChars, m.AvgHiddenThinkingTokens, m.ShallowThinkingSteps, m.DuplicateReads, m.FrustrationTurns)

	if len(r.Failures) > 0 {
		fmt.Fprintf(&b, "\nFailures (%d):\n", len(r.Failures))
		for _, f := range r.Failures {
			fmt.Fprintf(&b, "  [%-6s] %-32s step %-4d | %s\n", strings.ToUpper(f.Severity), f.ID, f.StepIndex, f.Evidence)
			fmt.Fprintf(&b, "           fix: %s\n", f.SuggestedFix)
		}
	} else {
		b.WriteString("\nFailures: none\n")
	}
	if len(r.Keepers) > 0 {
		fmt.Fprintf(&b, "\nKeepers (%d):\n", len(r.Keepers))
		for _, k := range r.Keepers {
			fmt.Fprintf(&b, "  [GOOD  ] %-32s | %s\n", k.ID, k.Evidence)
		}
	}
	return b.String()
}

// FormatMarkdown renders a portable Markdown diagnostic report.
func FormatMarkdown(r analyze.Report) string {
	var b strings.Builder
	m := r.Metrics
	fmt.Fprintf(&b, "# Trace Audit: `%s`\n\n", r.SessionID)
	fmt.Fprintf(&b, "- **Provider**: %s\n", r.Provider)
	fmt.Fprintf(&b, "- **Primary model**: `%s`\n", emptyFallback(r.PrimaryModel, "unknown"))
	fmt.Fprintf(&b, "- **Health score**: **%d/100** (grade `%s`)\n", r.HealthScore, r.Grade)
	fmt.Fprintf(&b, "- **Peak context**: %s tokens (%d compactions)\n", fmtTokens(m.MaxContextTokens), m.CompactionCount)
	fmt.Fprintf(&b, "- **Thinking coverage**: %.0f%% (%d/%d steps, avg %d chars, est hidden avg %d tok, %d `<50` tok)\n", m.ThinkingCoverage*100, m.ThinkingSteps, m.AssistantSteps, m.AvgThinkingChars, m.AvgHiddenThinkingTokens, m.ShallowThinkingSteps)
	fmt.Fprintf(&b, "- **Prefix cache hit**: %.1f%%\n", m.CacheHitRatio*100)
	if m.EstCostUSD > 0 {
		fmt.Fprintf(&b, "- **Estimated API-equivalent cost**: $%.2f (uncached $%.2f, cache $%.2f, output $%.2f, saved $%.2f, %d cold-prefill spike(s))\n",
			m.EstCostUSD, m.EstUncachedInputCostUSD, m.EstCacheReadCostUSD, m.EstOutputCostUSD, m.EstCacheSavedUSD, m.CacheMissSpikes)
	}
	fmt.Fprintf(&b, "- **Tools / errors / duplicate reads**: %d / %d / %d\n\n", m.ToolCallCount, m.ToolErrorCount, m.DuplicateReads)

	b.WriteString("## Failures\n\n")
	if len(r.Failures) == 0 {
		b.WriteString("None detected.\n\n")
	} else {
		b.WriteString("| Severity | Detector | Step | Evidence | Fix |\n|---|---|---:|---|---|\n")
		for _, f := range r.Failures {
			fmt.Fprintf(&b, "| %s | `%s` | %d | %s | %s |\n", f.Severity, f.ID, f.StepIndex, mdEsc(f.Evidence), mdEsc(f.SuggestedFix))
		}
		b.WriteString("\n")
	}
	b.WriteString("## Keepers\n\n")
	if len(r.Keepers) == 0 {
		b.WriteString("None detected.\n")
	} else {
		for _, k := range r.Keepers {
			fmt.Fprintf(&b, "- **`%s`**: %s\n", k.ID, k.Evidence)
		}
	}
	return b.String()
}

// FormatCompareText renders model-level aggregation as a plain table.
func FormatCompareText(c analyze.CompareResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%-30s %5s %6s %7s %7s %8s %7s %9s %5s %5s\n",
		"MODEL", "SESS", "STEPS", "HEALTH", "CACHE", "OUT_AVG", "THINK%", "EST_USD", "COMP", "FRUST")
	for _, ms := range c.Models {
		fmt.Fprintf(&b, "%-30s %5d %6d %6.1f  %6.1f%% %8.0f %6.0f%% %9s %5d %5d\n",
			ms.Model, ms.Sessions, ms.AssistantSteps, ms.AvgHealthScore,
			ms.AvgCacheHitRatio*100, ms.AvgOutputTokens, ms.AvgThinkingCov*100,
			fmt.Sprintf("$%.2f", ms.TotalEstCostUSD), ms.TotalCompactions, ms.TotalFrustrations)
	}
	if len(c.Recommendations) > 0 {
		b.WriteString("\nRecommendations:\n")
		for _, rec := range c.Recommendations {
			fmt.Fprintf(&b, "  - %s\n", rec)
		}
	}
	return b.String()
}

// FormatDiffText renders a side-by-side behavioral diff.
func FormatDiffText(d analyze.DiffResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Diff: %s (%s) -> %s (%s)\n", d.SessionA, d.ModelA, d.SessionB, d.ModelB)
	fmt.Fprintf(&b, "Health: %d -> %d (%+d)\n\n", d.ScoreA, d.ScoreB, d.ScoreDelta)
	fmt.Fprintf(&b, "%-24s %12s %12s %12s\n", "METRIC", "BEFORE", "AFTER", "DELTA")
	for _, md := range d.MetricDeltas {
		fmt.Fprintf(&b, "%-24s %12.1f %12.1f %+12.1f\n", md.Metric, md.Before, md.After, md.Delta)
	}
	fmt.Fprintf(&b, "\nResolved failures: %s\n", listOrNone(d.ResolvedFailures))
	fmt.Fprintf(&b, "New failures:      %s\n", listOrNone(d.NewFailures))
	fmt.Fprintf(&b, "Preserved keepers: %s\n", listOrNone(d.PreservedKeepers))
	fmt.Fprintf(&b, "Lost keepers:      %s\n", listOrNone(d.LostKeepers))
	fmt.Fprintf(&b, "New keepers:       %s\n", listOrNone(d.NewKeepers))
	return b.String()
}

// FormatVerifyText renders playbook regression/drift check results.
func FormatVerifyText(v playbook.VerifyReport) string {
	var b strings.Builder
	state := "CLEAN"
	if !v.Clean {
		state = "FAIL"
	}
	fmt.Fprintf(&b, "Playbook verify: %s (passed=%d regressed=%d drifted=%d)\n", state, v.Passed, v.Regressed, v.Drifted)
	for _, res := range v.Results {
		fmt.Fprintf(&b, "  [%-9s] %-28s %-8s %s — %s\n", res.Status, res.CaseID, shortID(res.SessionID), res.Kind, res.Reason)
	}
	return b.String()
}

// RenderOfflineHTML produces a self-contained single-file HTML audit with inline SVG charts.
func RenderOfflineHTML(r analyze.Report, tr *trace.Trace) (string, error) {
	payload, err := json.Marshal(map[string]any{
		"report": r,
		"steps":  slimSteps(tr),
	})
	if err != nil {
		return "", err
	}
	t, err := template.New("offline").Parse(offlineHTMLTemplate)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	if err := t.Execute(&buf, map[string]any{
		"SessionID": r.SessionID,
		"DataJSON":  template.JS(payload),
	}); err != nil {
		return "", err
	}
	return buf.String(), nil
}

type slimStep struct {
	Index         int      `json:"index"`
	Source        string   `json:"source"`
	Model         string   `json:"model,omitempty"`
	ContextTokens int64    `json:"context_tokens"`
	OutputTokens  int64    `json:"output_tokens"`
	Thinking      string   `json:"thinking,omitempty"`
	ThinkingChars int      `json:"thinking_chars"`
	Text          string   `json:"text,omitempty"`
	Tools         []string `json:"tools,omitempty"`
	IsError       bool     `json:"is_error,omitempty"`
	IsCompaction  bool     `json:"is_compaction,omitempty"`
}

func slimSteps(tr *trace.Trace) []slimStep {
	if tr == nil {
		return nil
	}
	out := make([]slimStep, 0, len(tr.Steps))
	for _, s := range tr.Steps {
		if len(out) >= 600 && s.Source != "user" && !s.IsError && !s.IsCheckpoint {
			continue
		}
		var tools []string
		for _, tc := range s.ToolCalls {
			label := tc.Name
			if tc.Path != "" {
				label += " " + tc.Path
			} else if tc.Command != "" {
				label += " " + trace.Truncate(tc.Command, 80)
			}
			tools = append(tools, label)
		}
		out = append(out, slimStep{
			Index:         s.Index,
			Source:        s.Source,
			Model:         s.Model,
			ContextTokens: s.ContextTokens,
			OutputTokens:  s.OutputTokens,
			Thinking:      trace.Truncate(s.Thinking, 1000),
			ThinkingChars: s.ThinkingChars,
			Text:          trace.Truncate(s.Text, 1200),
			Tools:         tools,
			IsError:       s.IsError,
			IsCompaction:  s.IsCheckpoint,
		})
	}
	return out
}

func fmtTokens(n int64) string {
	if n >= 1000000 {
		return fmt.Sprintf("%.2fM", float64(n)/1000000)
	}
	if n >= 1000 {
		return fmt.Sprintf("%.1fk", float64(n)/1000)
	}
	return fmt.Sprintf("%d", n)
}

func emptyFallback(s, fb string) string {
	if strings.TrimSpace(s) == "" {
		return fb
	}
	return s
}

func mdEsc(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "|", "\\|"), "\n", " ")
}

func listOrNone(xs []string) string {
	if len(xs) == 0 {
		return "none"
	}
	return strings.Join(xs, ", ")
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}
