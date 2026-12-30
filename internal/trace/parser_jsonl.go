package trace

import (
	"encoding/json"
	"path/filepath"
	"strings"
)

// ParseGenericJSONL parses generic role/content/model/usage JSONL traces.
func ParseGenericJSONL(path string, opts ParseOptions) (*Trace, error) {
	tr := &Trace{
		ID:         strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)),
		Provider:   "jsonl",
		SourcePath: path,
	}
	idx := 0
	warnings, err := readJSONLLines(path, func(lineNum int, raw []byte) error {
		var rec map[string]any
		if err := json.Unmarshal(raw, &rec); err != nil {
			return err
		}
		role := strings.ToLower(asStr(rec["role"]))
		if role == "" {
			role = strings.ToLower(asStr(rec["source"]))
		}
		src := "assistant"
		switch role {
		case "user", "human":
			src = "user"
		case "tool", "function":
			src = "tool"
		case "system":
			src = "system"
		}
		text, n1 := Redact(joinContentBlocks(rec["content"]), opts)
		if text == "" {
			text, n1 = Redact(asStr(rec["text"]), opts)
		}
		th, n2 := Redact(asStr(rec["thinking"]), opts)
		if th == "" {
			th, n2 = Redact(asStr(rec["reasoning"]), opts)
		}
		tr.RedactedSecrets += n1 + n2

		st := Step{
			Index: idx, Timestamp: parseTime(asStr(rec["timestamp"])),
			Source: src, RawType: role, Model: asStr(rec["model"]),
			Thinking: th, ThinkingChars: len(th),
			Text: text, TextChars: len(text),
			ExitCode: asIntPtr(rec["exit_code"]),
		}
		if u := asMap(rec["usage"]); u != nil {
			st.InputTokens = asInt64(u["input_tokens"])
			if st.InputTokens == 0 {
				st.InputTokens = asInt64(u["prompt_tokens"])
			}
			st.CacheReadTokens = asInt64(u["cache_read_tokens"])
			if st.CacheReadTokens == 0 {
				st.CacheReadTokens = asInt64(u["cache_read_input_tokens"])
			}
			st.OutputTokens = asInt64(u["output_tokens"])
			if st.OutputTokens == 0 {
				st.OutputTokens = asInt64(u["completion_tokens"])
			}
			st.ContextTokens = st.InputTokens + st.CacheReadTokens
		}
		if tcs, ok := rec["tool_calls"].([]any); ok {
			for _, tci := range tcs {
				tm := asMap(tci)
				if tm == nil {
					continue
				}
				name := asStr(tm["name"])
				args := parseArgsMap(tm["args"])
				if fn := asMap(tm["function"]); fn != nil {
					if name == "" {
						name = asStr(fn["name"])
					}
					if len(args) == 0 {
						args = parseArgsMap(fn["arguments"])
					}
				}
				p, c := extractPathAndCmd(args)
				p, np := Redact(p, opts)
				c, nc := Redact(c, opts)
				tr.RedactedSecrets += np + nc
				for k, v := range args {
					rv, nv := Redact(v, opts)
					args[k] = rv
					tr.RedactedSecrets += nv
				}
				st.ToolCalls = append(st.ToolCalls, ToolCall{
					ID: asStr(tm["id"]), Name: name, Path: p, Command: c, Args: args,
				})
			}
		}
		if st.ExitCode != nil && *st.ExitCode != 0 {
			st.IsError = true
		}
		if isErr, ok := rec["error"].(bool); ok && isErr {
			st.IsError = true
		}
		tr.Steps = append(tr.Steps, st)
		idx++
		return nil
	})
	tr.ParseWarnings = warnings
	finalizeTrace(tr, opts)
	return tr, err
}
