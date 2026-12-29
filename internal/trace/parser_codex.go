package trace

import (
	"encoding/json"
	"path/filepath"
	"strconv"
	"strings"
)

// ParseCodex parses a Codex rollout-*.jsonl file into a normalized Trace.
func ParseCodex(path string, opts ParseOptions) (*Trace, error) {
	tr := &Trace{
		ID:         strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)),
		Provider:   "codex",
		SourcePath: path,
	}
	currentModel := ""
	seenMeta := false
	idx := 0

	warnings, err := readJSONLLines(path, func(lineNum int, raw []byte) error {
		var rec map[string]any
		if err := json.Unmarshal(raw, &rec); err != nil {
			return err
		}
		ts := parseTime(asStr(rec["timestamp"]))
		topType := asStr(rec["type"])
		payload := asMap(rec["payload"])
		if payload == nil {
			return nil
		}

		switch topType {
		case "session_meta":
			// Forked rollouts can include the parent's metadata after their own.
			if seenMeta {
				return nil
			}
			seenMeta = true
			tr.IsSubagent = asMap(payload["source"])["subagent"] != nil
			if sid := asStr(payload["session_id"]); sid != "" {
				tr.ID = sid
			} else if sid := asStr(payload["id"]); sid != "" {
				tr.ID = sid
			}
			if m := asStr(payload["model"]); m != "" {
				currentModel = m
			}
		case "world_state":
			if st := asMap(payload["state"]); st != nil {
				if cm := asMap(st["collaboration_mode"]); cm != nil {
					if m := asStr(cm["model"]); m != "" {
						if currentModel != "" && currentModel != m {
							tr.ModelSwitches = append(tr.ModelSwitches, ModelSwitch{
								StepIndex: idx, Timestamp: ts, From: currentModel, To: m,
							})
						}
						currentModel = m
					}
				}
			}
		case "turn_context":
			if m := asStr(payload["model"]); m != "" {
				if currentModel != "" && currentModel != m {
					tr.ModelSwitches = append(tr.ModelSwitches, ModelSwitch{
						StepIndex: idx, Timestamp: ts, From: currentModel, To: m,
					})
				}
				currentModel = m
			}
		case "event_msg":
			evType := asStr(payload["type"])
			if evType == "token_count" {
				info := asMap(payload["info"])
				usage := asMap(info["last_token_usage"])
				if usage == nil {
					usage = asMap(info["total_token_usage"])
				}
				if usage != nil && len(tr.Steps) > 0 {
					inTok := asInt64(usage["input_tokens"])
					caTok := asInt64(usage["cached_input_tokens"])
					outTok := asInt64(usage["output_tokens"])
					// Codex reports input_tokens including cached tokens in many versions; avoid double counting.
					nonCached := inTok - caTok
					if nonCached < 0 {
						nonCached = 0
					}
					last := &tr.Steps[len(tr.Steps)-1]
					if last.Source == "assistant" && last.InputTokens == 0 && last.CacheReadTokens == 0 {
						last.InputTokens = nonCached
						last.CacheReadTokens = caTok
						last.OutputTokens = outTok
						last.ContextTokens = nonCached + caTok
					}
				}
			} else if evType == "agent_reasoning" {
				text, n := Redact(asStr(payload["text"]), opts)
				tr.RedactedSecrets += n
				if text != "" {
					st := Step{
						Index: idx, Timestamp: ts, Source: "assistant", RawType: "agent_reasoning",
						Model: currentModel, Thinking: text, ThinkingChars: len(text),
					}
					tr.Steps = append(tr.Steps, st)
					idx++
				}
			}
		case "response_item":
			pType := asStr(payload["type"])
			switch pType {
			case "message":
				role := asStr(payload["role"])
				if role == "developer" {
					return nil
				}
				content := joinContentBlocks(payload["content"])
				if strings.HasPrefix(strings.TrimSpace(content), "<environment_context>") {
					return nil
				}
				clean, n := Redact(content, opts)
				tr.RedactedSecrets += n
				src := "assistant"
				if role == "user" {
					src = "user"
					if strings.HasPrefix(strings.TrimSpace(content), `<hook_prompt hook_run_id="`) {
						src = "system"
					}
				}
				tr.Steps = append(tr.Steps, Step{
					Index: idx, Timestamp: ts, Source: src, RawType: pType,
					Model: currentModel, Text: clean, TextChars: len(clean),
				})
				idx++
			case "reasoning":
				sum := joinContentBlocks(payload["summary"])
				if sum == "" {
					sum = joinContentBlocks(payload["content"])
				}
				clean, n := Redact(sum, opts)
				tr.RedactedSecrets += n
				tr.Steps = append(tr.Steps, Step{
					Index: idx, Timestamp: ts, Source: "assistant", RawType: pType,
					Model: currentModel, Thinking: clean, ThinkingChars: len(clean),
				})
				idx++
			case "function_call", "custom_tool_call":
				args := parseArgsMap(payload["arguments"])
				if len(args) == 0 {
					args = parseArgsMap(payload["input"])
				}
				p, c := extractPathAndCmd(args)
				p, np := Redact(p, opts)
				c, nc := Redact(c, opts)
				tr.RedactedSecrets += np + nc
				tr.Steps = append(tr.Steps, Step{
					Index: idx, Timestamp: ts, Source: "assistant", RawType: pType,
					Model: currentModel,
					ToolCalls: []ToolCall{{
						ID: asStr(payload["call_id"]), Name: asStr(payload["name"]),
						Path: p, Command: c, Args: args,
					}},
				})
				idx++
			case "function_call_output", "custom_tool_call_output":
				out := asStr(payload["output"])
				if out == "" {
					out = joinContentBlocks(payload["output"])
				}
				var exitPtr *int
				if strings.HasPrefix(out, "Script completed\n") {
					exitPtr = scriptExitCode(out)
				} else if m := rxExitCode.FindStringSubmatch(out); len(m) == 2 {
					if code, cerr := strconv.Atoi(m[1]); cerr == nil {
						exitPtr = &code
					}
				} else if strings.Contains(out, `"exit_code":`) {
					var om map[string]any
					if err := json.Unmarshal([]byte(out), &om); err == nil {
						if meta := asMap(om["metadata"]); meta != nil {
							exitPtr = asIntPtr(meta["exit_code"])
						}
					}
				}
				rawLen := len(out)
				clean, n := Redact(out, opts)
				tr.RedactedSecrets += n
				clean = Truncate(clean, 2000)
				st := Step{
					Index: idx, Timestamp: ts, Source: "tool", RawType: pType,
					Text: clean, TextChars: len(clean), RawChars: rawLen, ExitCode: exitPtr,
				}
				if exitPtr != nil && *exitPtr != 0 {
					st.IsError = true
				}
				tr.Steps = append(tr.Steps, st)
				idx++
			}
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
	tr.IsSubagent = tr.IsSubagent || !hasUser
	finalizeTrace(tr, opts)
	return tr, err
}

// Script output can contain several command results. Never infer success from
// a partial batch or from exit messages quoted inside command output.
func scriptExitCode(out string) *int {
	_, body, ok := strings.Cut(out, "\nOutput:\n")
	if !ok {
		return nil
	}
	var result *int
	incomplete := false
	for line := range strings.SplitSeq(strings.TrimSpace(body), "\n") {
		var chunk struct {
			ID   string `json:"chunk_id"`
			Code *int   `json:"exit_code"`
		}
		if json.Unmarshal([]byte(line), &chunk) != nil || chunk.ID == "" || chunk.Code == nil {
			incomplete = true
			continue
		}
		if *chunk.Code != 0 {
			return chunk.Code
		}
		result = chunk.Code
	}
	if incomplete {
		return nil
	}
	return result
}
