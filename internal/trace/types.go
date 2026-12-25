package trace

import "time"

// Trace is the normalized, provider-agnostic representation of an LLM or agent session.
type Trace struct {
	ID              string         `json:"id"`
	ParentID        string         `json:"parent_id,omitempty"`
	Provider        string         `json:"provider"` // antigravity, codex, claude, jsonl
	SourcePath      string         `json:"source_path"`
	Title           string         `json:"title,omitempty"`
	IsSubagent      bool           `json:"is_subagent"`
	StartedAt       time.Time      `json:"started_at,omitempty"`
	EndedAt         time.Time      `json:"ended_at,omitempty"`
	Models          []string       `json:"models"`
	ModelSwitches   []ModelSwitch  `json:"model_switches,omitempty"`
	Steps           []Step         `json:"steps"`
	ChildIDs        []string       `json:"child_ids,omitempty"`
	ParseWarnings   int            `json:"parse_warnings,omitempty"`
	RedactedSecrets int            `json:"redacted_secrets,omitempty"`
}

// ModelSwitch records a mid-session model or reasoning-effort change.
type ModelSwitch struct {
	StepIndex int       `json:"step_index"`
	Timestamp time.Time `json:"timestamp,omitempty"`
	From      string    `json:"from,omitempty"`
	To        string    `json:"to"`
	Raw       string    `json:"raw,omitempty"`
}

// Step represents a single normalized event in a trace.
type Step struct {
	Index           int        `json:"index"`
	Timestamp       time.Time  `json:"timestamp,omitempty"`
	Source          string     `json:"source"` // user, assistant, tool, system, checkpoint
	RawType         string     `json:"raw_type,omitempty"`
	Status          string     `json:"status,omitempty"`
	Model           string     `json:"model,omitempty"`
	InputTokens     int64      `json:"input_tokens"`
	CacheReadTokens int64      `json:"cache_read_tokens"`
	OutputTokens    int64      `json:"output_tokens"`
	ContextTokens   int64      `json:"context_tokens"` // input + cache_read
	Thinking        string     `json:"thinking,omitempty"`
	ThinkingChars   int        `json:"thinking_chars"`
	Text            string     `json:"text,omitempty"`
	TextChars       int        `json:"text_chars"`
	RawChars        int        `json:"raw_chars,omitempty"`
	ToolCalls       []ToolCall `json:"tool_calls,omitempty"`
	ExitCode        *int       `json:"exit_code,omitempty"`
	IsCheckpoint    bool       `json:"is_checkpoint,omitempty"`
	IsError         bool       `json:"is_error,omitempty"`
}

// ToolCall describes an invoked tool and its key arguments.
type ToolCall struct {
	ID      string            `json:"id,omitempty"`
	Name    string            `json:"name"`
	Path    string            `json:"path,omitempty"`
	Command string            `json:"command,omitempty"`
	Args    map[string]string `json:"args,omitempty"`
}

// SessionInfo is lightweight metadata returned by Discover without loading every step into memory.
type SessionInfo struct {
	ID         string    `json:"id"`
	Provider   string    `json:"provider"`
	Path       string    `json:"path"`
	SizeBytes  int64     `json:"size_bytes"`
	ModTime    time.Time `json:"mod_time"`
	IsSubagent bool      `json:"is_subagent"`
	ParentID   string    `json:"parent_id,omitempty"`
}

// ParseOptions controls redaction and limits when loading a trace.
type ParseOptions struct {
	RedactSecrets bool
	RedactPaths   bool
	HomeDir       string
}

// DefaultParseOptions enables secret redaction and keeps paths intact for local inspection.
func DefaultParseOptions() ParseOptions {
	return ParseOptions{
		RedactSecrets: true,
		RedactPaths:   false,
	}
}
