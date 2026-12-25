package hook

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"qaunxi/internal/analyze"
	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

// AntigravityInput models the stdin JSON payload from Antigravity hooks.json events.
type AntigravityInput struct {
	HookEventName      string `json:"hookEventName"`
	ConversationID     string `json:"conversationId"`
	RootConversationID string `json:"rootConversationId"`
	TranscriptPath     string `json:"transcriptPath"`
	ModelName          string `json:"modelName"`
	TerminationReason  string `json:"terminationReason"`
	FullyIdle          *bool  `json:"fullyIdle"`
	ContinuationActive bool   `json:"continuationActive"`
}

// GenericStopInput models Claude Code / Codex hook stdin JSON payloads.
type GenericStopInput struct {
	HookEventName  string `json:"hook_event_name"`
	SessionID      string `json:"session_id"`
	TranscriptPath string `json:"transcript_path"`
	StopHookActive bool   `json:"stop_hook_active"`
	Model          string `json:"model"`
}

// DefaultStateDir returns the directory used to store one-shot hook warning markers.
func DefaultStateDir() string {
	if d := os.Getenv("QAUNXI_HOOK_STATE"); d != "" {
		return d
	}
	if stateDir := os.Getenv("QAUNXI_STATE_DIR"); stateDir != "" {
		return filepath.Join(stateDir, "hook-state")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(os.TempDir(), "qaunxi-hooks")
	}
	return filepath.Join(home, ".qaunxi", "hook-state")
}

// HandleAntigravity evaluates SessionStart or Stop payloads and always returns valid fail-open JSON.
func HandleAntigravity(stdin io.Reader, storePath, stateDir string) ([]byte, error) {
	var in AntigravityInput
	if err := json.NewDecoder(stdin).Decode(&in); err != nil {
		return []byte(`{}`), nil
	}
	if in.HookEventName == "" {
		in.HookEventName = os.Getenv("QAUNXI_HOOK_EVENT")
	}
	if stateDir == "" {
		stateDir = DefaultStateDir()
	}
	switch in.HookEventName {
	case "SessionStart":
		return handleAGYSessionStart(in)
	case "Stop":
		return handleAGYStop(in, storePath, stateDir)
	default:
		return []byte(`{}`), nil
	}
}

func handleAGYSessionStart(in AntigravityInput) ([]byte, error) {
	low := strings.ToLower(strings.TrimSpace(in.ModelName))
	if strings.HasSuffix(low, "-medium") || strings.HasSuffix(low, "-low") {
		msg := fmt.Sprintf("qaunxi: session started on %s. Switch to Orchestrator or High/xhigh effort for multi-step work to prevent zero-thinking failures.", in.ModelName)
		return json.Marshal(map[string]any{
			"injectSteps": []map[string]any{
				{"systemMessage": map[string]string{"systemMessage": msg}},
			},
		})
	}
	return []byte(`{}`), nil
}

func handleAGYStop(in AntigravityInput, storePath, stateDir string) ([]byte, error) {
	allow := []byte(`{"decision":"allow"}`)
	if in.ContinuationActive {
		return allow, nil
	}
	if in.FullyIdle != nil && !*in.FullyIdle {
		return allow, nil
	}
	if in.TerminationReason != "" && in.TerminationReason != "NO_TOOL_CALL" {
		return allow, nil
	}
	// Skip subagent stops so only the top-level conversation gets Stop nudges.
	if in.RootConversationID != "" && in.ConversationID != "" && in.ConversationID != in.RootConversationID {
		return allow, nil
	}
	path := expandTilde(in.TranscriptPath)
	if path == "" {
		return allow, nil
	}
	if _, err := os.Stat(path); err != nil {
		return allow, nil
	}
	tr, err := trace.ParseFile(path, "antigravity", trace.DefaultParseOptions())
	if err != nil {
		return allow, nil
	}
	rep := analyze.Analyze(tr)
	store, _ := playbook.Load(storePath)
	vr := playbook.Verify(store, []analyze.Report{rep})

	sessKey := sanitizeKey(in.ConversationID)
	if sessKey == "" {
		sessKey = sanitizeKey(rep.SessionID)
	}

	// Blocking regressions: verification-theater, negative-constraint-violation, unbacked-command-handoff, undocumented-behavior-change.
	blockSet := map[string]bool{
		"verification-theater":          true,
		"negative-constraint-violation": true,
		"unbacked-command-handoff":      true,
		"undocumented-behavior-change":  true,
	}
	pinnedFailDet := map[string]bool{}
	for _, c := range store.Cases {
		if c.Kind == "failure" && blockSet[c.DetectorID] {
			pinnedFailDet[c.DetectorID] = true
		}
	}
	var reasons []string
	var triggeredKeys []string
	for _, f := range analyze.DetectActiveStopViolations(tr) {
		if !blockSet[f.ID] {
			continue
		}
		if !pinnedFailDet[f.ID] && f.Severity != "high" {
			continue
		}
		key := fmt.Sprintf("%s__%s__step%d", sessKey, f.ID, f.StepIndex)
		if hasMarker(stateDir, key) {
			continue
		}
		reasons = append(reasons, fmt.Sprintf("%s (step %d): %s — fix: %s", f.ID, f.StepIndex, f.Evidence, f.SuggestedFix))
		triggeredKeys = append(triggeredKeys, key)
	}
	if len(reasons) > 0 {
		for _, k := range triggeredKeys {
			writeMarker(stateDir, k)
		}
		return json.Marshal(map[string]string{
			"decision": "continue",
			"reason":   "qaunxi Stop gate: " + strings.Join(reasons, " | "),
		})
	}

	// Stepped context-rot guard: 180k, 260k, and 340k tokens (or compaction below 180k).
	type ctxThreshold struct {
		tokens int64
		key    string
		label  string
	}
	thresholds := []ctxThreshold{
		{340000, "context-guard-340k", "340k"},
		{260000, "context-guard-260k", "260k"},
		{180000, "context-guard-180k", "180k"},
	}
	var crossed []ctxThreshold
	for _, th := range thresholds {
		if rep.Metrics.MaxContextTokens >= th.tokens {
			crossed = append(crossed, th)
		}
	}
	if len(crossed) > 0 {
		highest := crossed[0]
		key := sessKey + "__" + highest.key
		if !hasMarker(stateDir, key) && !alreadyAdvisedFreshSession(tr) {
			for _, th := range crossed {
				writeMarker(stateDir, sessKey+"__"+th.key)
			}
			kTok := float64(rep.Metrics.MaxContextTokens) / 1000.0
			msg := fmt.Sprintf("qaunxi context guard: session reached %.1fk tokens (%d compaction(s), >%s rot zone%s). Wrap up now, record unfinished items in your open items/changelog, and give one paste-ready restart sentence for a fresh session.", kTok, rep.Metrics.CompactionCount, highest.label, formatCostTelemetry(rep.Metrics))
			if !vr.Clean {
				msg += fmt.Sprintf(" (playbook: %d regressed, %d drifted)", vr.Regressed, vr.Drifted)
			}
			return json.Marshal(map[string]string{
				"decision": "continue",
				"reason":   msg,
			})
		}
	} else if rep.Metrics.CompactionCount > 0 {
		key := sessKey + "__context-guard-180k"
		if !hasMarker(stateDir, key) && !alreadyAdvisedFreshSession(tr) {
			writeMarker(stateDir, key)
			kTok := float64(rep.Metrics.MaxContextTokens) / 1000.0
			msg := fmt.Sprintf("qaunxi context guard: session reached %.1fk tokens (%d compaction(s), >180k rot zone%s). Wrap up now, record unfinished items in your open items/changelog, and give one paste-ready restart sentence for a fresh session.", kTok, rep.Metrics.CompactionCount, formatCostTelemetry(rep.Metrics))
			if !vr.Clean {
				msg += fmt.Sprintf(" (playbook: %d regressed, %d drifted)", vr.Regressed, vr.Drifted)
			}
			return json.Marshal(map[string]string{
				"decision": "continue",
				"reason":   msg,
			})
		}
	} else if rep.Metrics.EstCostUSD >= 5.0 || (rep.Metrics.CacheMissSpikes >= 3 && (rep.Metrics.ModelSwitchUncachedTokens+rep.Metrics.IdleEvictionUncachedTokens) >= 300000) {
		key := sessKey + "__cache-cost-guard"
		if !hasMarker(stateDir, key) && !alreadyAdvisedFreshSession(tr) {
			writeMarker(stateDir, key)
			msg := fmt.Sprintf("qaunxi cost guard: session burned est $%.2f (cache %.1f%%, %d cold-prefill spike(s)). Wrap up cleanly or start a fresh session to avoid repeated uncached prefills.", rep.Metrics.EstCostUSD, rep.Metrics.CacheHitRatio*100, rep.Metrics.CacheMissSpikes)
			return json.Marshal(map[string]string{
				"decision": "continue",
				"reason":   msg,
			})
		}
	}

	return allow, nil
}

func formatCostTelemetry(m analyze.Metrics) string {
	var parts []string
	if m.EstCostUSD > 0 {
		parts = append(parts, fmt.Sprintf("est $%.2f", m.EstCostUSD))
	}
	if m.TotalInputTokens+m.TotalCacheTokens > 0 {
		parts = append(parts, fmt.Sprintf("cache %.1f%%", m.CacheHitRatio*100))
	}
	if m.CacheMissSpikes > 0 {
		parts = append(parts, fmt.Sprintf("%d cold-prefill spike(s)", m.CacheMissSpikes))
	}
	if len(parts) == 0 {
		return ""
	}
	return ", " + strings.Join(parts, ", ")
}

// HandleGeneric handles Claude Code and Codex SessionStart/Stop hook payloads.
func HandleGeneric(provider string, stdin io.Reader, storePath, stateDir string) ([]byte, error) {
	var in GenericStopInput
	if err := json.NewDecoder(stdin).Decode(&in); err != nil {
		return []byte(`{}`), nil
	}
	if stateDir == "" {
		stateDir = DefaultStateDir()
	}
	if in.HookEventName == "" {
		in.HookEventName = os.Getenv("QAUNXI_HOOK_EVENT")
	}
	if in.HookEventName != "" && !strings.EqualFold(in.HookEventName, "Stop") {
		return []byte(`{}`), nil
	}
	if in.StopHookActive || in.TranscriptPath == "" {
		return []byte(`{}`), nil
	}
	path := expandTilde(in.TranscriptPath)
	if _, err := os.Stat(path); err != nil {
		return []byte(`{}`), nil
	}
	tr, err := trace.ParseFile(path, provider, trace.DefaultParseOptions())
	if err != nil {
		return []byte(`{}`), nil
	}
	rep := analyze.Analyze(tr)
	store, _ := playbook.Load(storePath)
	vr := playbook.Verify(store, []analyze.Report{rep})
	if vr.Clean && rep.Metrics.MaxContextTokens < 180000 && rep.Metrics.CompactionCount == 0 {
		return []byte(`{}`), nil
	}
	sessKey := sanitizeKey(in.SessionID)
	if sessKey == "" {
		sessKey = sanitizeKey(rep.SessionID)
	}
	key := sessKey + "__generic-stop"
	if hasMarker(stateDir, key) {
		return []byte(`{}`), nil
	}
	writeMarker(stateDir, key)
	msg := fmt.Sprintf("qaunxi (%s): peak ctx %.1fk, health %d/100, playbook regressed=%d drifted=%d",
		provider, float64(rep.Metrics.MaxContextTokens)/1000.0, rep.HealthScore, vr.Regressed, vr.Drifted)
	return json.Marshal(map[string]any{
		"systemMessage": msg,
	})
}

func alreadyAdvisedFreshSession(tr *trace.Trace) bool {
	for i := len(tr.Steps) - 1; i >= 0; i-- {
		s := tr.Steps[i]
		if s.Source == "assistant" && s.Text != "" {
			low := strings.ToLower(s.Text)
			return strings.Contains(low, "fresh session") || strings.Contains(low, "new session") || strings.Contains(low, "wrap up")
		}
	}
	return false
}

func expandTilde(p string) string {
	p = strings.TrimSpace(p)
	if strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func sanitizeKey(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func hasMarker(dir, key string) bool {
	if dir == "" || key == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, key))
	return err == nil
}

func writeMarker(dir, key string) {
	if dir == "" || key == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	_ = os.WriteFile(filepath.Join(dir, key), []byte("1\n"), 0o600)
}
