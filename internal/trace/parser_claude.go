package trace

import (
	"encoding/json"
	"path/filepath"
	"strings"
)

// ParseClaude parses a Claude Code session JSONL file into a normalized Trace.
func ParseClaude(path string, opts ParseOptions) (*Trace, error) {
	tr := &Trace{
		ID:         strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)),
		Provider:   "claude",
		SourcePath: path,
	}
	prevModel := ""
	idx := 0

	warnings, err := readJSONLLines(path, func(lineNum int, raw []byte) error {
		var rec map[string]any
		if err := json.Unmarshal(raw, &rec); err != nil {
			return err
		}
		if sid := asStr(rec["sessionId"]); sid != "" {
			tr.ID = sid
		}
		ts := parseTime(asStr(rec["timestamp"]))
		rType := asStr(rec["type"])
		msg := asMap(rec["message"])

		switch rType {
		case "user":
			if msg == nil {
				return nil
			}
			// Claude stores tool_result blocks inside user messages.
			if arr, ok := msg["content"].([]any); ok {
				var userText []string
				for _, item := range arr {
					bm := asMap(item)
					if bm == nil {
						continue
					}
					switch asStr(bm["type"]) {
					case "tool_result":
						out := joinContentBlocks(bm["content"])
						rawLen := len(out)
						clean, n := Redact(out, opts)
						tr.RedactedSecrets += n
						clean = Truncate(clean, 2000)
						isErr, _ := bm["is_error"].(bool)
						tr.Steps = append(tr.Steps, Step{
							Index: idx, Timestamp: ts, Source: "tool", RawType: "tool_result",
							Text: clean, TextChars: len(clean), RawChars: rawLen, IsError: isErr,
						})
						idx++
					case "text":
						if t := asStr(bm["text"]); t != "" {
							userText = append(userText, t)
						}
					}
				}
				if len(userText) > 0 {
					clean, n := Redact(strings.Join(userText, "\n"), opts)
					tr.RedactedSecrets += n
					tr.Steps = append(tr.Steps, Step{
						Index: idx, Timestamp: ts, Source: "user", RawType: "user",
						Text: clean, TextChars: len(clean),
					})
					idx++
				}
			} else {
				clean, n := Redact(asStr(msg["content"]), opts)
				tr.RedactedSecrets += n
				if strings.TrimSpace(clean) != "" {
					tr.Steps = append(tr.Steps, Step{
						Index: idx, Timestamp: ts, Source: "user", RawType: "user",
						Text: clean, TextChars: len(clean),
					})
					idx++
				}
			}
		case "assistant":
			if msg == nil {
				return nil
			}
			model := asStr(msg["model"])
			if model != "" && prevModel != "" && model != prevModel {
				tr.ModelSwitches = append(tr.ModelSwitches, ModelSwitch{
					StepIndex: idx, Timestamp: ts, From: prevModel, To: model,
				})
			}
			if model != "" {
				prevModel = model
			}
			st := Step{
				Index: idx, Timestamp: ts, Source: "assistant", RawType: "assistant",
				Model: model,
			}
			if usage := asMap(msg["usage"]); usage != nil {
				st.InputTokens = asInt64(usage["input_tokens"])
				st.CacheReadTokens = asInt64(usage["cache_read_input_tokens"])
				st.OutputTokens = asInt64(usage["output_tokens"])
				st.ContextTokens = st.InputTokens + st.CacheReadTokens + asInt64(usage["cache_creation_input_tokens"])
			}
			if arr, ok := msg["content"].([]any); ok {
				var texts, thinks []string
				for _, item := range arr {
					bm := asMap(item)
					if bm == nil {
						continue
					}
					switch asStr(bm["type"]) {
					case "thinking":
						if th := asStr(bm["thinking"]); th != "" {
							thinks = append(thinks, th)
						}
					case "text":
						if tx := asStr(bm["text"]); tx != "" {
							texts = append(texts, tx)
						}
					case "tool_use":
						args := parseArgsMap(bm["input"])
						p, c := extractPathAndCmd(args)
						p, np := Redact(p, opts)
						c, nc := Redact(c, opts)
						tr.RedactedSecrets += np + nc
						st.ToolCalls = append(st.ToolCalls, ToolCall{
							ID: asStr(bm["id"]), Name: asStr(bm["name"]),
							Path: p, Command: c, Args: args,
						})
					}
				}
				th, n1 := Redact(strings.Join(thinks, "\n"), opts)
				tx, n2 := Redact(strings.Join(texts, "\n"), opts)
				tr.RedactedSecrets += n1 + n2
				st.Thinking = th
				st.Text = tx
			}
			st.ThinkingChars = len(st.Thinking)
			st.TextChars = len(st.Text)
			tr.Steps = append(tr.Steps, st)
			idx++
		}
		return nil
	})
	tr.ParseWarnings = warnings
	hasUser := false
	for _, s := range tr.Steps {
		if s.Source == "user" {
			hasUser = true
			break
		}
	}
	tr.IsSubagent = !hasUser
	finalizeTrace(tr, opts)
	return tr, err
}
