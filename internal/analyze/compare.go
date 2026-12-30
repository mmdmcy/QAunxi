package analyze

import (
	"fmt"
	"sort"
)

// ModelSummary aggregates metrics across all sessions sharing a primary model/effort ID.
type ModelSummary struct {
	Model                string  `json:"model"`
	Sessions             int     `json:"sessions"`
	AssistantSteps       int     `json:"assistant_steps"`
	AvgHealthScore       float64 `json:"avg_health_score"`
	AvgCacheHitRatio     float64 `json:"avg_cache_hit_ratio"`
	AvgOutputTokens      float64 `json:"avg_output_tokens"`
	AvgThinkingChars        float64 `json:"avg_thinking_chars"`
	AvgThinkingCov          float64 `json:"avg_thinking_coverage"`
	AvgHiddenThinkingTokens float64 `json:"avg_hidden_thinking_tokens,omitempty"`
	TotalCompactions        int     `json:"total_compactions"`
	TotalFrustrations    int     `json:"total_frustrations"`
	TotalToolErrors      int     `json:"total_tool_errors"`
	TotalDuplicateRead   int     `json:"total_duplicate_reads"`
	TotalEstCostUSD      float64 `json:"total_est_cost_usd,omitempty"`
	AvgCostPerSessionUSD float64 `json:"avg_cost_per_session_usd,omitempty"`
	TotalCacheMissSpikes int     `json:"total_cache_miss_spikes,omitempty"`
}

// CompareResult summarizes model-level performance plus data-driven routing guidance.
type CompareResult struct {
	Models          []ModelSummary `json:"models"`
	Recommendations []string       `json:"recommendations"`
}

// Compare aggregates analyzed reports grouped by primary model ID.
func Compare(reports []Report) CompareResult {
	type acc struct {
		sessions  int
		steps     int
		scoreSum  float64
		cacheIn   int64
		cacheRead int64
		outTok    int64
		thinkSum       float64
		thinkCov       float64
		hiddenThinkSum float64
		compact        int
		frust     int
		errs      int
		dups      int
		costUSD   float64
		spikes    int
		codex     bool
	}
	groups := map[string]*acc{}
	for _, r := range reports {
		if r.Status != "" && r.Status != "VALID" {
			continue
		}
		mod := r.PrimaryModel
		if mod == "" {
			mod = "unknown"
		}
		a := groups[mod]
		if a == nil {
			a = &acc{}
			groups[mod] = a
		}
		a.codex = a.codex || r.Provider == "codex"
		a.sessions++
		a.steps += r.Metrics.AssistantSteps
		a.scoreSum += float64(r.HealthScore)
		a.cacheIn += r.Metrics.TotalInputTokens
		a.cacheRead += r.Metrics.TotalCacheTokens
		a.outTok += r.Metrics.TotalOutputTokens
		a.thinkSum += float64(r.Metrics.AvgThinkingChars * r.Metrics.AssistantSteps)
		a.thinkCov += r.Metrics.ThinkingCoverage * float64(r.Metrics.AssistantSteps)
		a.hiddenThinkSum += float64(r.Metrics.AvgHiddenThinkingTokens * int64(r.Metrics.AssistantSteps))
		a.compact += r.Metrics.CompactionCount
		a.frust += r.Metrics.FrustrationTurns
		a.errs += r.Metrics.ToolErrorCount
		a.dups += r.Metrics.DuplicateReads
		a.costUSD += r.Metrics.EstCostUSD
		a.spikes += r.Metrics.CacheMissSpikes
	}

	var out CompareResult
	for mod, a := range groups {
		ms := ModelSummary{
			Model:                mod,
			Sessions:             a.sessions,
			AssistantSteps:       a.steps,
			AvgHealthScore:       a.scoreSum / float64(max(1, a.sessions)),
			AvgOutputTokens:      float64(a.outTok) / float64(max(1, a.steps)),
			AvgThinkingChars:        a.thinkSum / float64(max(1, a.steps)),
			AvgThinkingCov:          a.thinkCov / float64(max(1, a.steps)),
			AvgHiddenThinkingTokens: a.hiddenThinkSum / float64(max(1, a.steps)),
			TotalCompactions:        a.compact,
			TotalFrustrations:    a.frust,
			TotalToolErrors:      a.errs,
			TotalDuplicateRead:   a.dups,
			TotalEstCostUSD:      a.costUSD,
			AvgCostPerSessionUSD: a.costUSD / float64(max(1, a.sessions)),
			TotalCacheMissSpikes: a.spikes,
		}
		if a.cacheIn+a.cacheRead > 0 {
			ms.AvgCacheHitRatio = float64(a.cacheRead) / float64(a.cacheIn+a.cacheRead)
		}
		out.Models = append(out.Models, ms)
	}
	sort.Slice(out.Models, func(i, j int) bool {
		if out.Models[i].AssistantSteps == out.Models[j].AssistantSteps {
			return out.Models[i].Model < out.Models[j].Model
		}
		return out.Models[i].AssistantSteps > out.Models[j].AssistantSteps
	})

	for _, ms := range out.Models {
		if ms.TotalCompactions > 0 {
			out.Recommendations = append(out.Recommendations, fmt.Sprintf("%s recorded %d compaction event(s); consider splitting work at natural topic shifts (advisory) and keeping hard constraints in files/checks.", ms.Model, ms.TotalCompactions))
		}
		if !groups[ms.Model].codex && !isHighEffortModel(ms.Model) && ms.AvgHiddenThinkingTokens < 50 && ms.AssistantSteps >= 20 && ms.AvgThinkingCov < 0.65 {
			out.Recommendations = append(out.Recommendations, fmt.Sprintf("%s thought on only %.0f%% of steps; raise thinking effort to high/xhigh for complex work.", ms.Model, ms.AvgThinkingCov*100))
		}
		if ms.TotalDuplicateRead >= 10 {
			out.Recommendations = append(out.Recommendations, fmt.Sprintf("%s had %d redundant file reads; delegate bounded reads or use a higher-discipline executor model.", ms.Model, ms.TotalDuplicateRead))
		}
		if ms.AvgCostPerSessionUSD >= 5.0 {
			out.Recommendations = append(out.Recommendations, fmt.Sprintf("%s averaged $%.2f/session API-equivalent ($%.2f total); isolating heavy reads in subagents helps keep context leaner (180k/200k thresholds are advisory).", ms.Model, ms.AvgCostPerSessionUSD, ms.TotalEstCostUSD))
		}
		if ms.TotalCacheMissSpikes >= 5 {
			out.Recommendations = append(out.Recommendations, fmt.Sprintf("%s hit %d cold-prefill cache-miss spike(s); avoid idle resumes past 200k and minimize mid-session model switches.", ms.Model, ms.TotalCacheMissSpikes))
		}
	}
	return out
}
