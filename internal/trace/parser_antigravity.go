package trace

import (
	"encoding/json"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	rxUserReq     = regexp.MustCompile(`(?s)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>`)
	rxModelChange = regexp.MustCompile(`Model Selection.*?from\s+([^\n]+?)\s+to\s+([^\n.]+)`)
	rxExitCode    = regexp.MustCompile(`(?m)Command exited with code\s+(-?\d+)`)
	rxChildConv   = regexp.MustCompile(`"conversationId"\s*:\s*"([0-9a-fA-F-]{8,})"`)
)

// ParseAntigravity parses an Antigravity transcript.jsonl file into a normalized Trace.
func ParseAntigravity(path string, opts ParseOptions) (*Trace, error) {
	tr := &Trace{
		ID:         deriveAntigravityID(path),
		Provider:   "antigravity",
		SourcePath: path,
	}
	childSet := map[string]struct{}{}
	hasUserTurn := false
	prevModel := ""

	warnings, err := readJSONLLines(path, func(lineNum int, raw []byte) error {
		var rec map[string]any
		if err := json.Unmarshal(raw, &rec); err != nil {
			return err
		}
		stepIdx := lineNum - 1
		if rec["step_index"] != nil {
			stepIdx = int(asInt64(rec["step_index"]))
		}
		rawType := asStr(rec["type"])
		srcRaw := asStr(rec["source"])
		status := asStr(rec["status"])
		ts := parseTime(asStr(rec["created_at"]))

		step := Step{
			Index:           stepIdx,
			Timestamp:       ts,
			RawType:         rawType,
			Status:          status,
			Model:           asStr(rec["model"]),
			InputTokens:     asInt64(rec["input_tokens"]),
			CacheReadTokens: asInt64(rec["cache_read_tokens"]),
			OutputTokens:    asInt64(rec["output_tokens"]),
		}
		step.ContextTokens = step.InputTokens + step.CacheReadTokens
		if step.Model != "" && prevModel != "" && step.Model != prevModel {
			tr.ModelSwitches = append(tr.ModelSwitches, ModelSwitch{
				StepIndex: stepIdx,
				Timestamp: ts,
				From:      prevModel,
				To:        step.Model,
			})
		}
		if step.Model != "" {
			prevModel = step.Model
		}

		switch rawType {
		case "USER_INPUT":
			step.Source = "user"
			hasUserTurn = true
			content := asStr(rec["content"])
			if m := rxModelChange.FindStringSubmatch(content); len(m) == 3 {
				tr.ModelSwitches = append(tr.ModelSwitches, ModelSwitch{
					StepIndex: stepIdx,
					Timestamp: ts,
					From:      strings.Trim(strings.TrimSpace(m[1]), "`"),
					To:        strings.Trim(strings.TrimSpace(m[2]), "`"),
					Raw:       "settings_change",
				})
			}
			if m := rxUserReq.FindStringSubmatch(content); len(m) == 2 {
				content = m[1]
			}
			clean, n := Redact(content, opts)
			tr.RedactedSecrets += n
			step.Text = clean
		case "PLANNER_RESPONSE":
			step.Source = "assistant"
			th, n1 := Redact(asStr(rec["thinking"]), opts)
			rawResp := asStr(rec["response"])
			if rawResp == "" {
				rawResp = asStr(rec["content"])
			}
			resp, n2 := Redact(rawResp, opts)
			tr.RedactedSecrets += n1 + n2
			step.Thinking = th
			step.Text = resp
			if tcs, ok := rec["tool_calls"].([]any); ok {
				for _, tci := range tcs {
					tcm := asMap(tci)
					if tcm == nil {
						continue
					}
					args := parseArgsMap(tcm["args"])
					p, c := extractPathAndCmd(args)
					p, np := Redact(p, opts)
					c, nc := Redact(c, opts)
					tr.RedactedSecrets += np + nc
					step.ToolCalls = append(step.ToolCalls, ToolCall{
						ID:      asStr(tcm["id"]),
						Name:    asStr(tcm["name"]),
						Path:    p,
						Command: c,
						Args:    args,
					})
				}
			}
		case "CHECKPOINT":
			step.Source = "checkpoint"
			step.IsCheckpoint = true
			clean, n := Redact(asStr(rec["content"]), opts)
			tr.RedactedSecrets += n
			step.Text = Truncate(clean, 1000)
		case "SYSTEM_MESSAGE":
			step.Source = "system"
			clean, n := Redact(asStr(rec["content"]), opts)
			tr.RedactedSecrets += n
			step.Text = Truncate(clean, 2000)
		default:
			if strings.EqualFold(srcRaw, "USER_EXPLICIT") {
				step.Source = "user"
				hasUserTurn = true
			} else {
				step.Source = "tool"
			}
			rawContent := asStr(rec["content"])
			if m := rxChildConv.FindStringSubmatch(rawContent); len(m) == 2 && m[1] != tr.ID {
				childSet[m[1]] = struct{}{}
			}
			if rec["exit_code"] != nil {
				step.ExitCode = asIntPtr(rec["exit_code"])
			} else if m := rxExitCode.FindStringSubmatch(rawContent); len(m) == 2 {
				if code, cerr := strconv.Atoi(m[1]); cerr == nil {
					step.ExitCode = &code
				}
			}
			step.RawChars = len(rawContent)
			clean, n := Redact(rawContent, opts)
			tr.RedactedSecrets += n
			step.Text = Truncate(clean, 2000)
		}

		if step.ExitCode != nil && *step.ExitCode != 0 {
			step.IsError = true
		}
		if strings.Contains(strings.ToUpper(step.Status), "ERROR") || strings.Contains(strings.ToUpper(step.Status), "FAIL") {
			step.IsError = true
		}
		step.ThinkingChars = len(step.Thinking)
		step.TextChars = len(step.Text)
		tr.Steps = append(tr.Steps, step)
		return nil
	})
	tr.ParseWarnings = warnings
	tr.IsSubagent = !hasUserTurn
	for cid := range childSet {
		tr.ChildIDs = append(tr.ChildIDs, cid)
	}
	finalizeTrace(tr, opts)
	return tr, err
}

func deriveAntigravityID(path string) string {
	// Expected layout: .../<conv-id>/.system_generated/logs/transcript.jsonl
	norm := filepath.ToSlash(path)
	parts := strings.Split(norm, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i] == ".system_generated" && i > 0 {
			return parts[i-1]
		}
	}
	return strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
}
