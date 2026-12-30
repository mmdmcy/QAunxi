package playbook

import (
	"fmt"
	"strconv"
	"strings"

	"qaunxi/internal/analyze"
)

// CheckResult reports how one pinned case evaluated against one session.
type CheckResult struct {
	CaseID    string `json:"case_id"`
	Kind      string `json:"kind"`
	Title     string `json:"title"`
	SessionID string `json:"session_id"`
	Status    string `json:"status"` // PASS | REGRESSED | DRIFTED
	Reason    string `json:"reason"`
}

// VerifyReport aggregates all playbook evaluations.
type VerifyReport struct {
	Passed         int           `json:"passed"`
	Regressed      int           `json:"regressed"`
	Drifted        int           `json:"drifted"`
	Invalid        int           `json:"invalid,omitempty"`
	EvaluatedCases int           `json:"evaluated_cases"`
	Clean          bool          `json:"clean"`
	Results        []CheckResult `json:"results"`
}

// Verify checks every pinned failure and keeper against the provided analyzed reports.
func Verify(store Store, reports []analyze.Report) VerifyReport {
	vr := VerifyReport{Clean: true}
	for _, rep := range reports {
		if rep.Status == "INVALID" || rep.Status == "INSUFFICIENT_DATA" {
			reason := rep.StatusReason
			if reason == "" {
				reason = "trace has no usable steps to verify"
			}
			for _, c := range store.Cases {
				vr.Invalid++
				vr.Clean = false
				vr.Results = append(vr.Results, CheckResult{
					CaseID:    c.ID,
					Kind:      c.Kind,
					Title:     c.Title,
					SessionID: rep.SessionID,
					Status:    rep.Status,
					Reason:    reason,
				})
			}
			if len(store.Cases) == 0 {
				vr.Invalid++
				vr.Clean = false
			}
			continue
		}
		fset := map[string]analyze.Finding{}
		for _, f := range rep.Failures {
			fset[f.ID] = f
		}
		kset := map[string]analyze.Finding{}
		for _, k := range rep.Keepers {
			kset[k.ID] = k
		}
		for _, c := range store.Cases {
			res := CheckResult{
				CaseID:    c.ID,
				Kind:      c.Kind,
				Title:     c.Title,
				SessionID: rep.SessionID,
				Status:    "PASS",
				Reason:    "clean",
			}
			if c.Kind == "failure" {
				if c.DetectorID != "" {
					if f, hit := fset[c.DetectorID]; hit {
						res.Status = "REGRESSED"
						res.Reason = f.Evidence
					}
				}
				if res.Status == "PASS" && c.MetricRule != "" {
					ok, note := evalMetricRule(c.MetricRule, rep.Metrics)
					if !ok {
						res.Status = "REGRESSED"
						res.Reason = note
					}
				}
			} else {
				// keeper
				if c.DetectorID != "" {
					if _, hit := kset[c.DetectorID]; !hit {
						res.Status = "DRIFTED"
						res.Reason = fmt.Sprintf("keeper detector %q did not trigger on this session", c.DetectorID)
					}
				}
				if res.Status == "PASS" && c.MetricRule != "" {
					ok, note := evalMetricRule(c.MetricRule, rep.Metrics)
					if !ok {
						res.Status = "DRIFTED"
						res.Reason = note
					}
				}
			}
			vr.EvaluatedCases++
			switch res.Status {
			case "PASS":
				vr.Passed++
			case "REGRESSED":
				vr.Regressed++
				vr.Clean = false
			case "DRIFTED":
				vr.Drifted++
				vr.Clean = false
			}
			vr.Results = append(vr.Results, res)
		}
	}
	return vr
}

func evalMetricRule(rule string, m analyze.Metrics) (bool, string) {
	rule = strings.TrimSpace(rule)
	var op string
	for _, cand := range []string{"<=", ">=", "==", "<", ">"} {
		if strings.Contains(rule, cand) {
			op = cand
			break
		}
	}
	if op == "" {
		return false, fmt.Sprintf("invalid metric rule %q (use <=, >=, <, >, or ==)", rule)
	}
	parts := strings.SplitN(rule, op, 2)
	name := strings.TrimSpace(parts[0])
	target, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err != nil {
		return false, fmt.Sprintf("invalid threshold in rule %q", rule)
	}
	val, ok := metricValue(name, m)
	if !ok {
		return false, fmt.Sprintf("unknown metric %q", name)
	}
	pass := false
	switch op {
	case "<=":
		pass = val <= target
	case ">=":
		pass = val >= target
	case "<":
		pass = val < target
	case ">":
		pass = val > target
	case "==":
		pass = val == target
	}
	if pass {
		return true, fmt.Sprintf("%s=%.2f satisfies %s", name, val, rule)
	}
	return false, fmt.Sprintf("%s=%.2f violated %s", name, val, rule)
}

func metricValue(name string, m analyze.Metrics) (float64, bool) {
	switch name {
	case "max_context_tokens":
		return float64(m.MaxContextTokens), true
	case "compaction_count":
		return float64(m.CompactionCount), true
	case "thinking_coverage":
		return m.ThinkingCoverage, true
	case "cache_hit_ratio":
		return m.CacheHitRatio, true
	case "duplicate_reads":
		return float64(m.DuplicateReads), true
	case "tool_error_count":
		return float64(m.ToolErrorCount), true
	case "frustration_turns":
		return float64(m.FrustrationTurns), true
	case "total_steps":
		return float64(m.TotalSteps), true
	case "user_turns":
		return float64(m.UserTurns), true
	case "avg_output_tokens":
		return float64(m.AvgOutputTokens), true
	case "avg_thinking_chars":
		return float64(m.AvgThinkingChars), true
	case "avg_hidden_thinking_tokens":
		return float64(m.AvgHiddenThinkingTokens), true
	default:
		return 0, false
	}
}
