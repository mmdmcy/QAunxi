package analyze

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"qaunxi/internal/trace"
)

// Report is the complete diagnostic result for a single trace.
type Report struct {
	SessionID       string         `json:"session_id"`
	Provider        string         `json:"provider"`
	Title           string         `json:"title"`
	SourcePath      string         `json:"source_path"`
	IsSubagent      bool           `json:"is_subagent"`
	Status          string         `json:"status,omitempty"`        // VALID | INVALID | INSUFFICIENT_DATA
	StatusReason    string         `json:"status_reason,omitempty"`
	Models          []string       `json:"models"`
	PrimaryModel    string         `json:"primary_model"`
	ModelSwitches   int            `json:"model_switches"`
	Metrics         Metrics        `json:"metrics"`
	Timeline        []ContextPoint `json:"timeline"`
	Compactions     []Compaction   `json:"compactions,omitempty"`
	HealthScore     int            `json:"health_score"`
	Grade           string         `json:"grade"`
	ScoreBreakdown  []ScoreItem    `json:"score_breakdown"`
	Failures        []Finding      `json:"failures"`
	Keepers         []Finding      `json:"keepers"`
	DuplicateFiles  []FileCount    `json:"duplicate_files,omitempty"`
	ChildIDs        []string       `json:"child_ids,omitempty"`
	RedactedSecrets int            `json:"redacted_secrets,omitempty"`
	ParseWarnings   int            `json:"parse_warnings,omitempty"`
}

// Metrics holds aggregated telemetry for a trace.
type Metrics struct {
	TotalSteps        int            `json:"total_steps"`
	UserTurns         int            `json:"user_turns"`
	AssistantSteps    int            `json:"assistant_steps"`
	ToolSteps         int            `json:"tool_steps"`
	TotalInputTokens           int64          `json:"total_input_tokens"`
	TotalCacheTokens           int64          `json:"total_cache_tokens"`
	TotalOutputTokens          int64          `json:"total_output_tokens"`
	CacheHitRatio              float64        `json:"cache_hit_ratio"`
	MaxContextTokens           int64          `json:"max_context_tokens"`
	AvgOutputTokens            int64          `json:"avg_output_tokens"`
	EstCostUSD                 float64        `json:"est_cost_usd,omitempty"`
	EstUncachedInputCostUSD    float64        `json:"est_uncached_input_cost_usd,omitempty"`
	EstCacheReadCostUSD        float64        `json:"est_cache_read_cost_usd,omitempty"`
	EstOutputCostUSD           float64        `json:"est_output_cost_usd,omitempty"`
	EstCacheSavedUSD           float64        `json:"est_cache_saved_usd,omitempty"`
	CacheMissSpikes            int            `json:"cache_miss_spikes,omitempty"`
	ModelSwitchUncachedTokens  int64          `json:"model_switch_uncached_tokens,omitempty"`
	IdleEvictionUncachedTokens int64          `json:"idle_eviction_uncached_tokens,omitempty"`
	LargestToolOutputChars     int            `json:"largest_tool_output_chars,omitempty"`
	BloatedToolOutputs         int            `json:"bloated_tool_outputs,omitempty"`
	CompactionCount            int            `json:"compaction_count"`
	ThinkingSteps           int            `json:"thinking_steps"`
	EmptyThinkSteps         int            `json:"empty_think_steps"`
	ThinkingCoverage        float64        `json:"thinking_coverage"`
	AvgThinkingChars        int            `json:"avg_thinking_chars"`
	AvgHiddenThinkingTokens int64          `json:"avg_hidden_thinking_tokens"`
	ShallowThinkingSteps    int            `json:"shallow_thinking_steps"`
	ToolCallCount     int            `json:"tool_call_count"`
	ToolErrorCount    int            `json:"tool_error_count"`
	DuplicateReads    int            `json:"duplicate_reads"`
	ReadCallCount     int            `json:"read_call_count"`
	EditCallCount     int            `json:"edit_call_count"`
	SubagentCalls     int            `json:"subagent_calls"`
	MaxSerialStreak   int            `json:"max_serial_streak"`
	ParallelTurns     int            `json:"parallel_turns"`
	FrustrationTurns  int            `json:"frustration_turns"`
	PraiseTurns       int            `json:"praise_turns"`
	MaxResponseChars  int            `json:"max_response_chars"`
	TopTools          []ToolStat     `json:"top_tools,omitempty"`
	ModelCounts       map[string]int `json:"model_counts,omitempty"`
}

// ToolStat counts calls per tool name.
type ToolStat struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// FileCount counts redundant reads of the same file.
type FileCount struct {
	Path  string `json:"path"`
	Reads int    `json:"reads"`
}

// ContextPoint captures per-step telemetry for timeline visualization.
type ContextPoint struct {
	StepIndex     int    `json:"step_index"`
	Source        string `json:"source"`
	ContextTokens        int64  `json:"context_tokens"`
	OutputTokens         int64  `json:"output_tokens"`
	HiddenThinkingTokens int64  `json:"hidden_thinking_tokens"`
	ThinkingChars        int    `json:"thinking_chars"`
	ToolCount     int    `json:"tool_count"`
	IsError       bool   `json:"is_error,omitempty"`
	IsCompaction  bool   `json:"is_compaction,omitempty"`
	IsFrustration bool   `json:"is_frustration,omitempty"`
	IsPraise      bool   `json:"is_praise,omitempty"`
	ZeroThink     bool   `json:"zero_think,omitempty"`
}

// Compaction marks an explicit checkpoint or an inferred context window drop exceeding 35% between planner steps.
type Compaction struct {
	StepIndex int    `json:"step_index"`
	Before    int64  `json:"before_tokens"`
	After     int64  `json:"after_tokens"`
	DropPct   int    `json:"drop_pct"`
	Kind      string `json:"kind,omitempty"` // explicit | inferred
}

// Finding describes one detected failure or good pattern ("keeper").
type Finding struct {
	ID           string  `json:"id"`
	Kind         string  `json:"kind"`     // failure | keeper
	Severity     string  `json:"severity"` // high | medium | low | good
	Title        string  `json:"title"`
	StepIndex    int     `json:"step_index"`
	Evidence     string  `json:"evidence"`
	Mechanism    string  `json:"mechanism"`
	SuggestedFix string  `json:"suggested_fix"`
	MetricValue  float64 `json:"metric_value,omitempty"`
	StateKey     string  `json:"-"`
}

// ScoreItem records one transparent term of the Health Score formula.
type ScoreItem struct {
	Rule  string `json:"rule"`
	Delta int    `json:"delta"`
	Note  string `json:"note"`
}

// Analyze runs metrics extraction, all failure/keeper detectors, and transparent scoring.
func Analyze(tr *trace.Trace) Report {
	r := Report{
		SessionID:       tr.ID,
		Provider:        tr.Provider,
		Title:           tr.Title,
		SourcePath:      tr.SourcePath,
		IsSubagent:      tr.IsSubagent,
		Models:          append([]string(nil), tr.Models...),
		ModelSwitches:   len(tr.ModelSwitches),
		ChildIDs:        append([]string(nil), tr.ChildIDs...),
		RedactedSecrets: tr.RedactedSecrets,
		ParseWarnings:   tr.ParseWarnings,
	}
	m := &r.Metrics
	m.TotalSteps = len(tr.Steps)
	m.ModelCounts = map[string]int{}

	toolCounts := map[string]int{}
	readsSinceEdit := map[string]int{}
	maxSigReads := map[string]int{}
	var thinkSum int64
	var hiddenThinkSum int64
	var prevCtx int64
	var prevAsstModel string
	var prevAsstTS time.Time
	seenFirstAsst := false
	serialStreak := 0
	seenAssistant := false

	for _, st := range tr.Steps {
		pt := ContextPoint{
			StepIndex:     st.Index,
			Source:        st.Source,
			ContextTokens: st.ContextTokens,
			OutputTokens:  st.OutputTokens,
			ThinkingChars: st.ThinkingChars,
			ToolCount:     len(st.ToolCalls),
			IsError:       st.IsError,
		}

		switch st.Source {
		case "user":
			m.UserTurns++
			if seenAssistant && isFrustration(st.Text) {
				m.FrustrationTurns++
				pt.IsFrustration = true
			} else if isPraise(st.Text) {
				m.PraiseTurns++
				pt.IsPraise = true
			}
		case "checkpoint":
			pt.IsCompaction = true
			dropPct := 0
			if prevCtx > 0 && st.ContextTokens > 0 && st.ContextTokens < prevCtx {
				dropPct = int(math.Round((1 - float64(st.ContextTokens)/float64(prevCtx)) * 100))
			}
			r.Compactions = append(r.Compactions, Compaction{
				StepIndex: st.Index, Before: prevCtx, After: st.ContextTokens, DropPct: dropPct, Kind: "explicit",
			})
			clear(readsSinceEdit)
		case "tool":
			m.ToolSteps++
			if st.IsError {
				m.ToolErrorCount++
			}
			sz := st.RawChars
			if sz == 0 {
				sz = st.TextChars
			}
			if sz > m.LargestToolOutputChars {
				m.LargestToolOutputChars = sz
			}
			if sz >= 24000 {
				m.BloatedToolOutputs++
			}
		case "assistant":
			seenAssistant = true
			m.AssistantSteps++
			if st.Model != "" {
				m.ModelCounts[st.Model]++
			}
			m.TotalInputTokens += st.InputTokens
			m.TotalCacheTokens += st.CacheReadTokens
			m.TotalOutputTokens += st.OutputTokens
			if st.InputTokens+st.CacheReadTokens+st.OutputTokens > 0 {
				ci, ccr, co, noCache, known := EstimateStepCost(st.Model, st.InputTokens, st.CacheReadTokens, st.OutputTokens)
				if known {
					stepTotal := ci + ccr + co
					m.EstUncachedInputCostUSD += ci
					m.EstCacheReadCostUSD += ccr
					m.EstOutputCostUSD += co
					m.EstCostUSD += stepTotal
					if noCache > stepTotal {
						m.EstCacheSavedUSD += noCache - stepTotal
					}
				}
				if seenFirstAsst {
					if st.Model != "" && prevAsstModel != "" && st.Model != prevAsstModel {
						m.ModelSwitchUncachedTokens += st.InputTokens
					} else if !st.Timestamp.IsZero() && !prevAsstTS.IsZero() && st.Timestamp.Sub(prevAsstTS) > 5*time.Minute && st.InputTokens >= 30000 {
						m.IdleEvictionUncachedTokens += st.InputTokens
					}
					if st.InputTokens >= 50000 && st.ContextTokens > 0 && float64(st.InputTokens) > 0.25*float64(st.ContextTokens) {
						m.CacheMissSpikes++
					}
				}
				seenFirstAsst = true
				prevAsstModel = st.Model
				prevAsstTS = st.Timestamp
			}
			if st.ContextTokens > m.MaxContextTokens {
				m.MaxContextTokens = st.ContextTokens
			}
			if prevCtx >= 50000 && st.ContextTokens > 0 && float64(st.ContextTokens) < float64(prevCtx)*0.65 {
				dropPct := int(math.Round((1 - float64(st.ContextTokens)/float64(prevCtx)) * 100))
				r.Compactions = append(r.Compactions, Compaction{
					StepIndex: st.Index, Before: prevCtx, After: st.ContextTokens, DropPct: dropPct, Kind: "inferred",
				})
				pt.IsCompaction = true
				clear(readsSinceEdit)
			}
			if st.ContextTokens > 0 {
				prevCtx = st.ContextTokens
			}
			if st.ThinkingChars > 0 {
				m.ThinkingSteps++
				thinkSum += int64(st.ThinkingChars)
			} else {
				m.EmptyThinkSteps++
				pt.ZeroThink = true
			}
			hiddenTok := estimateHiddenThinkingTokens(st)
			pt.HiddenThinkingTokens = hiddenTok
			hiddenThinkSum += hiddenTok
			if st.OutputTokens > 0 && hiddenTok < 50 {
				m.ShallowThinkingSteps++
			}
			if st.TextChars > m.MaxResponseChars {
				m.MaxResponseChars = st.TextChars
			}
			nTools := len(st.ToolCalls)
			m.ToolCallCount += nTools
			if nTools == 1 {
				serialStreak++
				if serialStreak > m.MaxSerialStreak {
					m.MaxSerialStreak = serialStreak
				}
			} else {
				if nTools >= 2 {
					m.ParallelTurns++
				}
				serialStreak = 0
			}
			for _, tc := range st.ToolCalls {
				toolCounts[tc.Name]++
				if isSubagentTool(tc.Name) {
					m.SubagentCalls++
				}
				if isEditTool(tc.Name) {
					m.EditCallCount++
					if tc.Path != "" {
						prefix := tc.Path + "|"
						delete(readsSinceEdit, tc.Path)
						for k := range readsSinceEdit {
							if strings.HasPrefix(k, prefix) {
								delete(readsSinceEdit, k)
							}
						}
					}
				} else if isReadTool(tc.Name) {
					m.ReadCallCount++
					if tc.Path != "" && !isVolatileReadPath(tc.Path) {
						sig := readSignature(tc)
						readsSinceEdit[sig]++
						if readsSinceEdit[sig] > maxSigReads[sig] {
							maxSigReads[sig] = readsSinceEdit[sig]
						}
						if readsSinceEdit[sig] > 1 {
							m.DuplicateReads++
						}
					}
				}
			}
		}

		if st.Source == "assistant" || st.Source == "user" || st.IsError || pt.IsCompaction {
			r.Timeline = append(r.Timeline, pt)
		}
	}

	m.CompactionCount = len(r.Compactions)
	if m.AssistantSteps > 0 {
		m.AvgOutputTokens = m.TotalOutputTokens / int64(m.AssistantSteps)
		m.ThinkingCoverage = float64(m.ThinkingSteps) / float64(m.AssistantSteps)
		m.AvgThinkingChars = int(thinkSum / int64(m.AssistantSteps))
		m.AvgHiddenThinkingTokens = hiddenThinkSum / int64(m.AssistantSteps)
	}
	denom := m.TotalInputTokens + m.TotalCacheTokens
	if denom > 0 {
		m.CacheHitRatio = float64(m.TotalCacheTokens) / float64(denom)
	}

	// Primary model = orchestrator(planner+executor) for multi-switch Orchestrator runs, else highest step count.
	if label := orchestratorLabel(r.Models, m.ModelCounts, r.ModelSwitches); label != "" {
		r.PrimaryModel = label
	} else {
		maxMC := -1
		for mod, c := range m.ModelCounts {
			if c > maxMC || (c == maxMC && mod < r.PrimaryModel) {
				maxMC = c
				r.PrimaryModel = mod
			}
		}
	}

	for name, cnt := range toolCounts {
		m.TopTools = append(m.TopTools, ToolStat{Name: name, Count: cnt})
	}
	sort.Slice(m.TopTools, func(i, j int) bool {
		if m.TopTools[i].Count == m.TopTools[j].Count {
			return m.TopTools[i].Name < m.TopTools[j].Name
		}
		return m.TopTools[i].Count > m.TopTools[j].Count
	})
	if len(m.TopTools) > 10 {
		m.TopTools = m.TopTools[:10]
	}

	// Only surface files that actually had repeated identical slices within one edit/compaction epoch.
	dupByPath := map[string]int{}
	for sig, cnt := range maxSigReads {
		if cnt >= 2 {
			p := sig
			if i := strings.IndexByte(sig, '|'); i >= 0 {
				p = sig[:i]
			}
			dupByPath[p] += cnt
		}
	}
	for p, cnt := range dupByPath {
		r.DuplicateFiles = append(r.DuplicateFiles, FileCount{Path: p, Reads: cnt})
	}
	sort.Slice(r.DuplicateFiles, func(i, j int) bool {
		if r.DuplicateFiles[i].Reads == r.DuplicateFiles[j].Reads {
			return r.DuplicateFiles[i].Path < r.DuplicateFiles[j].Path
		}
		return r.DuplicateFiles[i].Reads > r.DuplicateFiles[j].Reads
	})

	if len(tr.Steps) == 0 {
		if tr.ParseWarnings > 0 {
			r.Status = "INVALID"
			r.StatusReason = fmt.Sprintf("no usable steps parsed (%d parse warning(s))", tr.ParseWarnings)
		} else {
			r.Status = "INSUFFICIENT_DATA"
			r.StatusReason = "transcript contains no steps"
		}
		r.HealthScore = 0
		r.Grade = "—"
		r.ScoreBreakdown = []ScoreItem{{Rule: r.Status, Delta: 0, Note: r.StatusReason}}
		return r
	}
	r.Status = "VALID"
	r.Failures, r.Keepers = runDetectors(tr, &r)
	r.HealthScore, r.Grade, r.ScoreBreakdown = computeScore(&r)
	return r
}

const maxContextLengthPenalty = 15

func isContextLengthRule(id string) bool {
	return id == "context-rot-threshold" || id == "compaction-amnesia" || id == "session-topic-overload"
}

func computeScore(r *Report) (int, string, []ScoreItem) {
	score := 100
	items := []ScoreItem{{Rule: "base", Delta: 100, Note: "starting score"}}
	add := func(rule string, delta int, note string) {
		if delta == 0 {
			return
		}
		score += delta
		items = append(items, ScoreItem{Rule: rule, Delta: delta, Note: note})
	}
	ctxPenaltyUsed := 0
	for _, f := range r.Failures {
		var pen int
		switch f.Severity {
		case "high":
			pen = 15
		case "medium":
			pen = 8
		default:
			pen = 4
		}
		if isContextLengthRule(f.ID) {
			remaining := maxContextLengthPenalty - ctxPenaltyUsed
			if remaining <= 0 {
				items = append(items, ScoreItem{Rule: f.ID, Delta: 0, Note: f.Title + " (covered by context/length cap)"})
				continue
			}
			if pen > remaining {
				add(f.ID, -remaining, f.Title+" (capped with context/length group)")
				ctxPenaltyUsed += remaining
				continue
			}
			ctxPenaltyUsed += pen
		}
		add(f.ID, -pen, f.Title)
	}
	for _, k := range r.Keepers {
		add(k.ID, +3, k.Title)
	}
	if score < 0 {
		score = 0
	}
	if score > 100 {
		score = 100
	}
	grade := "F"
	switch {
	case score >= 90:
		grade = "A"
	case score >= 80:
		grade = "B"
	case score >= 68:
		grade = "C"
	case score >= 52:
		grade = "D"
	}
	return score, grade, items
}

func estimateHiddenThinkingTokens(st trace.Step) int64 {
	visBytes := st.TextChars
	if len(st.ToolCalls) > 0 {
		if b, err := json.Marshal(st.ToolCalls); err == nil {
			visBytes += len(b)
		}
	}
	estVisTok := int64(math.Round(float64(visBytes) / 3.8))
	hiddenTok := st.OutputTokens - estVisTok
	if hiddenTok < 0 {
		return 0
	}
	return hiddenTok
}

func orchestratorLabel(models []string, modelCounts map[string]int, modelSwitches int) string {
	if modelSwitches < 2 {
		return ""
	}
	counts := map[string]int{}
	for _, mod := range models {
		if mod != "" {
			counts[mod] = modelCounts[mod]
		}
	}
	for mod, c := range modelCounts {
		if mod != "" {
			counts[mod] = c
		}
	}
	var planner, executor string
	plannerCount, executorCount := -1, -1
	for mod, c := range counts {
		low := strings.ToLower(mod)
		if strings.Contains(low, "neon-high") || strings.Contains(low, "neon-xhigh") || strings.Contains(low, "carbon") {
			if c > plannerCount || (c == plannerCount && mod < planner) {
				plannerCount = c
				planner = mod
			}
		}
		if strings.Contains(low, "helium") || strings.Contains(low, "hydrogen") {
			if c > executorCount || (c == executorCount && mod < executor) {
				executorCount = c
				executor = mod
			}
		}
	}
	if planner != "" && executor != "" {
		return "orchestrator(" + planner + "+" + executor + ")"
	}
	return ""
}

func isReadTool(name string) bool {
	n := strings.ToLower(name)
	return n == "read_file" || n == "read" || n == "view_file" || n == "open_file"
}

func isEditTool(name string) bool {
	n := strings.ToLower(name)
	return n == "edit_file" || n == "write_file" || n == "write" || n == "edit" || n == "apply_patch" || n == "replace_file_content"
}

func isSubagentTool(name string) bool {
	n := strings.ToLower(name)
	return strings.Contains(n, "subagent") || n == "task" || n == "run_workflow"
}

func isShellTool(name string) bool {
	n := strings.ToLower(name)
	return n == "run_command" || n == "bash" || n == "shell" || n == "shell_command" || n == "exec_command"
}

func isVolatileReadPath(p string) bool {
	low := normalizeSlashLower(p)
	if low == "" {
		return false
	}
	if strings.HasSuffix(low, ".log") || strings.HasSuffix(low, "/stdout") || strings.HasSuffix(low, "/stderr") {
		return true
	}
	return strings.Contains(low, "/.system_generated/tasks/")
}

func readSignature(tc trace.ToolCall) string {
	// Include pagination/range args so sequential chunk reads aren't miscounted as duplicates.
	var parts []string
	for _, k := range []string{"StartLine", "EndLine", "ByteOffset", "VideoOptions", "AudioOptions", "DocumentOptions", "SpreadsheetOptions"} {
		if v := tc.Args[k]; v != "" {
			parts = append(parts, k+"="+v)
		}
	}
	if len(parts) == 0 {
		return tc.Path
	}
	return tc.Path + "|" + strings.Join(parts, ",")
}
