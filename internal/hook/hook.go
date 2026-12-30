package hook

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"qaunxi/internal/analyze"
	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

// AntigravityInput models the stdin JSON payload from Antigravity hooks.json events.
type AntigravityInput struct {
	HookEventName         string `json:"hookEventName"`
	ConversationID        string `json:"conversationId"`
	RootConversationID    string `json:"rootConversationId"`
	TranscriptPath        string `json:"transcriptPath"`
	ArtifactDirectoryPath string `json:"artifactDirectoryPath"`
	ModelName             string `json:"modelName"`
	TerminationReason     string `json:"terminationReason"`
	FullyIdle             *bool  `json:"fullyIdle"`
	ContinuationActive    bool   `json:"continuationActive"`
	InvocationNum         int    `json:"invocationNum"`
	InitialNumSteps       int    `json:"initialNumSteps"`
	StepIdx               int    `json:"stepIdx"`
	Result                string `json:"result"`
	Error                 string `json:"error"`
	ToolCall              *struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	} `json:"toolCall"`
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
	case "PreInvocation":
		return handleAGYPreInvocationAt(in, stateDir, time.Now())
	case "PostToolUse":
		return handleAGYPostToolUse(in, stateDir)
	case "Stop":
		return handleAGYStop(in, storePath, stateDir)
	default:
		return []byte(`{}`), nil
	}
}

func isAGYSubagent(in AntigravityInput) bool {
	return in.RootConversationID != "" && in.ConversationID != "" && in.ConversationID != in.RootConversationID
}

func userOnlyNotice(md string) ([]byte, error) {
	return json.Marshal(map[string]any{
		"injectSteps": []map[string]any{
			{
				"systemMessage": map[string]any{
					"systemMessage": "",
					"metadata": map[string]string{
						"user_markdown": md,
					},
				},
			},
		},
	})
}

func handleAGYPreInvocationAt(in AntigravityInput, stateDir string, now time.Time) ([]byte, error) {
	empty := []byte(`{}`)
	if in.InvocationNum != 0 || isAGYSubagent(in) {
		return empty, nil
	}
	path := expandTilde(in.TranscriptPath)
	if path == "" {
		return empty, nil
	}
	if _, err := os.Stat(path); err != nil {
		return empty, nil
	}
	tr, err := trace.ParseFile(path, "antigravity", trace.DefaultParseOptions())
	if err != nil {
		return empty, nil
	}
	var lastStep int
	var lastCtx int64
	var lastTS time.Time
	for _, st := range tr.Steps {
		if st.Source == "assistant" && st.ContextTokens > 0 {
			lastStep = st.Index
			lastCtx = st.ContextTokens
			lastTS = st.Timestamp
		}
	}
	if lastCtx == 0 {
		return empty, nil
	}
	sessKey := sanitizeKey(in.ConversationID)
	if sessKey == "" {
		sessKey = sanitizeKey(tr.ID)
	}

	// User-only subtle notices: never block the turn and never inject context/token text into the model.
	// Notice 1: Idle cold-prefill resume (>=200k tokens, >=15m idle, once per step).
	if lastCtx >= 200000 && !lastTS.IsZero() && now.Sub(lastTS) >= 15*time.Minute {
		key := fmt.Sprintf("%s__idle-resume-step%d", sessKey, lastStep)
		if !hasMarker(stateDir, key) {
			writeMarker(stateDir, key)
			writeMarker(stateDir, sessKey+"__preinv-160k")
			kTok := float64(lastCtx) / 1000.0
			idle := formatIdleDuration(now.Sub(lastTS))
			return userOnlyNotice(fmt.Sprintf("*Context: %.1fk tokens after %s idle — resuming triggers a cold prefill; /new starts fresh.*", kTok, idle))
		}
		return empty, nil
	}

	// Notice 2: Near-compaction (>=400k tokens, once per session).
	if lastCtx >= 400000 {
		key := sessKey + "__near-compact-400k"
		if !hasMarker(stateDir, key) {
			writeMarker(stateDir, key)
			writeMarker(stateDir, sessKey+"__preinv-160k")
			kTok := float64(lastCtx) / 1000.0
			return userOnlyNotice(fmt.Sprintf("*Context: %.1fk tokens — nearing auto-compaction; /new starts fresh.*", kTok))
		}
		return empty, nil
	}

	// Notice 3: One-shot subtle context marker across 160k-399k.
	if lastCtx >= 160000 && lastCtx < 400000 {
		key := sessKey + "__preinv-160k"
		if !hasMarker(stateDir, key) {
			writeMarker(stateDir, key)
			kTok := float64(lastCtx) / 1000.0
			zone := "approaching 180k"
			if lastCtx >= 180000 {
				zone = "past 180k"
			}
			return userOnlyNotice(fmt.Sprintf("*Context: %.1fk tokens — %s; /new starts fresh.*", kTok, zone))
		}
	}

	return empty, nil
}

func isInstructionRead(in AntigravityInput) bool {
	if in.ToolCall == nil {
		return false
	}
	name := strings.ToLower(strings.TrimSpace(in.ToolCall.Name))
	if name != "read_file" && name != "read" && name != "view_file" && name != "open_file" {
		return false
	}
	var rawPath string
	for _, k := range []string{"Path", "path", "file_path"} {
		if v, ok := in.ToolCall.Args[k].(string); ok && strings.TrimSpace(v) != "" {
			rawPath = v
			break
		}
	}
	if rawPath == "" {
		return false
	}
	norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(rawPath), `\`, "/"))
	base := norm
	if i := strings.LastIndex(norm, "/"); i >= 0 {
		base = norm[i+1:]
	}
	if base == "skill.md" || base == "agents.md" || base == "gemini.md" || base == "claude.md" {
		return true
	}
	if strings.HasSuffix(norm, ".md") && (strings.Contains(norm, "/skills/") || strings.Contains(norm, "/rules/") || strings.Contains(norm, "/agents/")) {
		return true
	}
	if extra := os.Getenv("QAUNXI_TRIM_EXEMPT"); extra != "" {
		for _, tok := range strings.Split(extra, ",") {
			tok = strings.ToLower(strings.TrimSpace(tok))
			if tok != "" && (base == tok || strings.Contains(norm, tok)) {
				return true
			}
		}
	}
	return false
}

func handleAGYPostToolUse(in AntigravityInput, stateDir string) ([]byte, error) {
	empty := []byte(`{}`)
	if in.Result == "" || isAGYSubagent(in) || isInstructionRead(in) {
		return empty, nil
	}
	limit := 16384
	if raw := strings.TrimSpace(os.Getenv("QAUNXI_TRIM_BYTES")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	if len(in.Result) <= limit {
		return empty, nil
	}
	sessKey := sanitizeKey(in.ConversationID)
	if sessKey == "" {
		sessKey = "session"
	}
	var savePath string
	if art := expandTilde(in.ArtifactDirectoryPath); art != "" {
		savePath = filepath.Join(art, "scratch", fmt.Sprintf("tool-step-%d.txt", in.StepIdx))
	} else {
		savePath = filepath.Join(stateDir, "trimmed", fmt.Sprintf("%s-step-%d.txt", sessKey, in.StepIdx))
	}
	if err := os.MkdirAll(filepath.Dir(savePath), 0o700); err != nil {
		return empty, nil
	}
	if err := os.WriteFile(savePath, []byte(in.Result), 0o600); err != nil {
		return empty, nil
	}
	headBytes := 6000
	tailBytes := 4000
	if limit < 10000 {
		headBytes = int(float64(limit) * 0.60)
		tailBytes = int(float64(limit) * 0.25)
	}
	if headBytes+tailBytes >= len(in.Result) {
		return empty, nil
	}
	head := utf8Head(in.Result, headBytes)
	tail := utf8Tail(in.Result, tailBytes)
	omitted := len(in.Result) - len(head) - len(tail)
	if omitted <= 0 {
		return empty, nil
	}
	estKTok := omitted / 4000
	if estKTok < 1 {
		estKTok = 1
	}
	notice := fmt.Sprintf("\n\n... [qaunxi trimmed %d bytes (~%dk tok) from parent context; full output saved to %s — read targeted line ranges or delegate to a subagent if needed] ...\n\n", omitted, estKTok, savePath)
	return json.Marshal(map[string]string{
		"overwriteResult": head + notice + tail,
	})
}

func formatIdleDuration(d time.Duration) string {
	if d >= time.Hour {
		h := int(d / time.Hour)
		m := int((d % time.Hour) / time.Minute)
		if m > 0 {
			return fmt.Sprintf("%dh%dm", h, m)
		}
		return fmt.Sprintf("%dh", h)
	}
	return fmt.Sprintf("%dm", int(d/time.Minute))
}

func utf8Head(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	i := maxBytes
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i]
}

func utf8Tail(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	i := len(s) - maxBytes
	for i < len(s) && !utf8.RuneStart(s[i]) {
		i++
	}
	return s[i:]
}

func handleAGYSessionStart(in AntigravityInput) ([]byte, error) {
	low := strings.ToLower(strings.TrimSpace(in.ModelName))
	if strings.HasSuffix(low, "-medium") || strings.HasSuffix(low, "-low") {
		return userOnlyNotice(fmt.Sprintf("*Model: %s — High or xhigh effort is recommended for multi-step work.*", in.ModelName))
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
	store, _ := playbook.Load(storePath)

	sessKey := sanitizeKey(in.ConversationID)
	if sessKey == "" {
		sessKey = sanitizeKey(tr.ID)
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
		dedupe := f.StateKey
		if dedupe == "" {
			dedupe = fmt.Sprintf("step%d", f.StepIndex)
		}
		key := fmt.Sprintf("%s__%s__%s", sessKey, f.ID, dedupe)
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

	// Context, compaction, and cost notices are never enforced on Stop: Antigravity Stop has no
	// user-only non-blocking channel, so `continue` would interrupt stopping and leak into the model.
	return allow, nil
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
