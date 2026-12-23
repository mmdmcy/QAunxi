package analyze

// DiffResult compares two analyzed traces side-by-side.
type DiffResult struct {
	SessionA         string       `json:"session_a"`
	SessionB         string       `json:"session_b"`
	ModelA           string       `json:"model_a"`
	ModelB           string       `json:"model_b"`
	ScoreA           int          `json:"score_a"`
	ScoreB           int          `json:"score_b"`
	ScoreDelta       int          `json:"score_delta"`
	MetricDeltas     []MetricDiff `json:"metric_deltas"`
	ResolvedFailures []string     `json:"resolved_failures"`
	NewFailures      []string     `json:"new_failures"`
	KeptFailures     []string     `json:"kept_failures"`
	PreservedKeepers []string     `json:"preserved_keepers"`
	LostKeepers      []string     `json:"lost_keepers"`
	NewKeepers       []string     `json:"new_keepers"`
}

// MetricDiff holds before/after numeric values for one metric.
type MetricDiff struct {
	Metric string  `json:"metric"`
	Before float64 `json:"before"`
	After  float64 `json:"after"`
	Delta  float64 `json:"delta"`
}

// Diff produces a behavioral delta from report A (baseline) to report B (candidate).
func Diff(a, b Report) DiffResult {
	d := DiffResult{
		SessionA:   a.SessionID,
		SessionB:   b.SessionID,
		ModelA:     a.PrimaryModel,
		ModelB:     b.PrimaryModel,
		ScoreA:     a.HealthScore,
		ScoreB:     b.HealthScore,
		ScoreDelta: b.HealthScore - a.HealthScore,
		MetricDeltas: []MetricDiff{
			{Metric: "health_score", Before: float64(a.HealthScore), After: float64(b.HealthScore), Delta: float64(b.HealthScore - a.HealthScore)},
			{Metric: "max_context_tokens", Before: float64(a.Metrics.MaxContextTokens), After: float64(b.Metrics.MaxContextTokens), Delta: float64(b.Metrics.MaxContextTokens - a.Metrics.MaxContextTokens)},
			{Metric: "compactions", Before: float64(a.Metrics.CompactionCount), After: float64(b.Metrics.CompactionCount), Delta: float64(b.Metrics.CompactionCount - a.Metrics.CompactionCount)},
			{Metric: "thinking_coverage_pct", Before: a.Metrics.ThinkingCoverage * 100, After: b.Metrics.ThinkingCoverage * 100, Delta: (b.Metrics.ThinkingCoverage - a.Metrics.ThinkingCoverage) * 100},
			{Metric: "cache_hit_pct", Before: a.Metrics.CacheHitRatio * 100, After: b.Metrics.CacheHitRatio * 100, Delta: (b.Metrics.CacheHitRatio - a.Metrics.CacheHitRatio) * 100},
			{Metric: "duplicate_reads", Before: float64(a.Metrics.DuplicateReads), After: float64(b.Metrics.DuplicateReads), Delta: float64(b.Metrics.DuplicateReads - a.Metrics.DuplicateReads)},
			{Metric: "tool_errors", Before: float64(a.Metrics.ToolErrorCount), After: float64(b.Metrics.ToolErrorCount), Delta: float64(b.Metrics.ToolErrorCount - a.Metrics.ToolErrorCount)},
			{Metric: "frustration_turns", Before: float64(a.Metrics.FrustrationTurns), After: float64(b.Metrics.FrustrationTurns), Delta: float64(b.Metrics.FrustrationTurns - a.Metrics.FrustrationTurns)},
		},
	}

	fa := idSet(a.Failures)
	fb := idSet(b.Failures)
	for id := range fa {
		if fb[id] {
			d.KeptFailures = append(d.KeptFailures, id)
		} else {
			d.ResolvedFailures = append(d.ResolvedFailures, id)
		}
	}
	for id := range fb {
		if !fa[id] {
			d.NewFailures = append(d.NewFailures, id)
		}
	}

	ka := idSet(a.Keepers)
	kb := idSet(b.Keepers)
	for id := range ka {
		if kb[id] {
			d.PreservedKeepers = append(d.PreservedKeepers, id)
		} else {
			d.LostKeepers = append(d.LostKeepers, id)
		}
	}
	for id := range kb {
		if !ka[id] {
			d.NewKeepers = append(d.NewKeepers, id)
		}
	}
	return d
}

func idSet(fs []Finding) map[string]bool {
	m := make(map[string]bool, len(fs))
	for _, f := range fs {
		m[f.ID] = true
	}
	return m
}
