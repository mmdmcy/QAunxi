package review

import (
	"bufio"
	"encoding/json"
	"io"
	"strconv"
	"strings"
)

type record = map[string]any

func obj(v any) record    { m, _ := v.(map[string]any); return m }
func txt(v any) string    { s, _ := v.(string); return s }
func encode(v any) string { b, _ := json.Marshal(v); return string(b) }
func Redact(s string) string {
	s = rx(`(?i)\b(OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|PASSWORD|PASS|TOKEN|SECRET|PRIVATE_KEY)=([^\s"']+)`).ReplaceAllString(s, "$1=[redacted]")
	s = rx(`\bBearer\s+[A-Za-z0-9._~+/=-]{16,}`).ReplaceAllString(s, "Bearer [redacted]")
	return rx(`sk-[A-Za-z0-9_-]{12,}`).ReplaceAllString(s, "[redacted-api-key]")
}
func sample(s string) string {
	s = Redact(s)
	if len(s) > 3000 {
		return s[:2960] + "\n[truncated to 3000 characters]"
	}
	return s
}
func outsample(s string) string {
	s = Redact(s)
	if len(s) > 3000 {
		return s[:1480] + "\n[truncated command output]\n" + s[len(s)-1480:]
	}
	return s
}
func bounded[T any](s *Session, a *[]T, v T, n int) {
	if len(*a) >= n {
		*a = (*a)[1:]
		s.Truncated = true
	}
	*a = append(*a, v)
}
func addtext(s *Session, user bool, t Text, n int) {
	t.Text = Redact(t.Text)
	if t.Text == "" {
		return
	}
	a, b := &s.AssistantMessages, s.UserPrompts
	if user {
		a, b = &s.UserPrompts, s.AssistantMessages
	}
	norm := strings.Join(strings.Fields(t.Text), " ")
	for _, old := range *a {
		x, y := stamp(old.Timestamp), stamp(t.Timestamp)
		if old.Timestamp != "" && t.Timestamp != "" && (x == 0 || y == 0 || x-y > 2e9 || y-x > 2e9) {
			continue
		}
		if strings.Join(strings.Fields(old.Text), " ") != norm {
			continue
		}
		if old.Timestamp == "" || t.Timestamp == "" {
			return
		}
		var boundary int64
		if len(b) > 0 {
			boundary = stamp(b[len(b)-1].Timestamp)
		}
		if x < boundary && boundary <= y {
			continue
		}
		return
	}
	bounded(s, a, t, n)
}
func content(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	var a []string
	if blocks, ok := v.([]any); ok {
		for _, b := range blocks {
			m := obj(b)
			s := txt(m["text"])
			if s == "" {
				s = txt(m["content"])
			}
			if s != "" {
				a = append(a, s)
			}
		}
	}
	return strings.Join(a, "\n")
}
func integer(v any) *int {
	f, ok := v.(float64)
	if !ok || f != float64(int(f)) {
		return nil
	}
	n := int(f)
	return &n
}
func ident(v any) string {
	if s := txt(v); s != "" {
		return s
	}
	if n := integer(v); n != nil {
		return strconv.Itoa(*n)
	}
	return ""
}
func finish(c *Command, out, ts string, code *int) {
	c.OutputSample = outsample(out)
	c.ExitCode = code
	if code != nil {
		c.CompletedAt = ts
		c.Status = "failed"
		if *code == 0 {
			c.Status = "completed"
		}
	}
}
func ParseTranscript(r io.Reader, agent string, maxEvents int) (Session, error) {
	if maxEvents <= 0 {
		maxEvents = 600
	}
	s := Session{Agent: agent, UserPrompts: []Text{}, AssistantMessages: []Text{}, Plans: []Text{}, Commands: []Command{}, ToolCalls: []Tool{}, FileChanges: []Change{}, ActiveStandards: []string{}}
	tools := map[string]int{}
	cmds := map[string]*Command{}
	pty := map[string]*Command{}
	poll := map[string]string{}
	nested := map[string]*nestedCall{}
	edits := map[string]*Change{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 65536), 64*1024*1024)
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 {
			continue
		}
		var rec record
		if json.Unmarshal(line, &rec) != nil || rec == nil {
			s.Truncated = true
			continue
		}
		ts := txt(rec["timestamp"])
		typ := txt(rec["type"])
		if agent == "claude" {
			if rec["isSidechain"] == true {
				continue
			}
			if s.SessionMeta.ID == "" {
				s.SessionMeta.ID = txt(rec["sessionId"])
			}
			if s.SessionMeta.Cwd == "" {
				s.SessionMeta.Cwd = txt(rec["cwd"])
			}
			if typ == "attachment" {
				a := obj(rec["attachment"])
				if txt(a["type"]) == "queued_command" && txt(obj(a["origin"])["kind"]) == "human" {
					addtext(&s, true, Text{Timestamp: ts, Text: claudePrompt(content(a["prompt"]))}, maxEvents)
				}
				continue
			}
			m := obj(rec["message"])
			v := m["content"]
			if typ == "user" && rec["isMeta"] != true && rec["isCompactSummary"] != true {
				if t, ok := v.(string); ok {
					addtext(&s, true, Text{Timestamp: ts, Text: claudePrompt(t)}, maxEvents)
				}
				if blocks, ok := v.([]any); ok {
					for _, block := range blocks {
						b := obj(block)
						if txt(b["type"]) == "text" {
							addtext(&s, true, Text{Timestamp: ts, Text: claudePrompt(txt(b["text"]))}, maxEvents)
						}
						if txt(b["type"]) != "tool_result" {
							continue
						}
						key := txt(b["tool_use_id"])
						out := content(b["content"])
						bad := b["is_error"] == true
						if i, ok := tools[key]; ok && i >= 0 && i < len(s.ToolCalls) {
							t := &s.ToolCalls[i]
							t.OK = ptr(!bad)
							t.OutputSample = sample(out)
						}
						if c := cmds[key]; c != nil {
							var code *int
							if bad {
								match := rx(`^Exit code (-?\d+)`).FindStringSubmatch(out)
								if len(match) > 1 {
									n, _ := strconv.Atoi(match[1])
									code = &n
								}
							} else if obj(rec["toolUseResult"])["interrupted"] != true && txt(obj(rec["toolUseResult"])["backgroundTaskId"]) == "" && !strings.HasPrefix(strings.ToLower(out), "command running in background") {
								code = ptr(0)
							}
							finish(c, out, ts, code)
							if code == nil {
								c.Status = "running"
								if bad {
									c.Status = "failed"
								}
							}
							bounded(&s, &s.Commands, *c, maxEvents)
							delete(cmds, key)
						}
						if e := edits[key]; e != nil {
							if !bad {
								e.Status = "completed"
								bounded(&s, &s.FileChanges, *e, maxEvents)
							}
							delete(edits, key)
						}
					}
				}
				continue
			}
			if typ == "assistant" {
				if text, ok := v.(string); ok {
					addtext(&s, false, Text{Timestamp: ts, Text: text}, maxEvents)
				}
				if blocks, ok := v.([]any); ok {
					for _, block := range blocks {
						b := obj(block)
						if txt(b["type"]) == "text" {
							addtext(&s, false, Text{Timestamp: ts, Text: txt(b["text"])}, maxEvents)
							continue
						}
						if txt(b["type"]) != "tool_use" {
							continue
						}
						key, name := txt(b["id"]), txt(b["name"])
						in := obj(b["input"])
						if len(s.ToolCalls) >= maxEvents {
							for k, i := range tools {
								tools[k] = i - 1
							}
						}
						bounded(&s, &s.ToolCalls, Tool{Timestamp: ts, Name: name, ArgumentsSample: sample(encode(in))}, maxEvents)
						tools[key] = len(s.ToolCalls) - 1
						switch name {
						case "Bash", "PowerShell":
							if cmd := txt(in["command"]); cmd != "" {
								cmds[key] = &Command{Timestamp: ts, Command: cmd, Cwd: txt(rec["cwd"])}
							}
						case "Edit", "Write", "MultiEdit", "NotebookEdit":
							p := txt(in["file_path"])
							if p == "" {
								p = txt(in["notebook_path"])
							}
							edits[key] = &Change{Timestamp: ts, Path: p, Kind: strings.ToLower(name)}
						case "TodoWrite", "ExitPlanMode":
							p := txt(in["plan"])
							if p == "" {
								p = encode(in)
							}
							bounded(&s, &s.Plans, Text{Timestamp: ts, Text: sample(p)}, maxEvents)
						}
					}
				}
			}
			continue
		}
		p := obj(rec["payload"])
		pt := txt(p["type"])
		if typ == "session_meta" {
			s.SessionMeta = Meta{ID: txt(p["id"]), Cwd: txt(p["cwd"])}
			continue
		}
		if typ == "event_msg" {
			switch pt {
			case "user_message":
				if isHookPrompt(txt(p["message"])) {
					continue
				}
				addtext(&s, true, Text{Timestamp: ts, Text: txt(p["message"])}, maxEvents)
			case "agent_message":
				addtext(&s, false, Text{Timestamp: ts, Text: txt(p["message"]), Phase: txt(p["phase"])}, maxEvents)
			case "plan_update":
				v := p["plan"]
				if v == nil {
					v = p
				}
				bounded(&s, &s.Plans, Text{Timestamp: ts, Text: sample(encode(v))}, maxEvents)
			case "item_completed":
				if c, ok := completedCommand(obj(p["item"]), ts); ok {
					id := txt(obj(p["item"])["id"])
					if id != "" && (cmds[id] != nil || nested[id] != nil) {
						delete(cmds, id)
						delete(nested, id)
					} else {
						reconcileWrapper(&s, nested, pty, c)
					}
					bounded(&s, &s.Commands, c, maxEvents)
				}
			case "exec_command_end":
				cmd := txt(p["command"])
				if cmd == "" {
					cmd = txt(p["cmd"])
				}
				if cmd != "" {
					bounded(&s, &s.Commands, Command{Timestamp: ts, Command: cmd, Cwd: txt(p["cwd"]), Status: "completed", ExitCode: integer(p["exit_code"]), OutputSample: outsample(txt(p["aggregated_output"]))}, maxEvents)
				}
			case "patch_apply_end":
				if len(s.ToolCalls) >= maxEvents {
					for k, i := range tools {
						tools[k] = i - 1
					}
				}
				bounded(&s, &s.ToolCalls, Tool{Timestamp: ts, Name: "apply_patch", OK: ptr(p["success"] != false), ArgumentsSample: txt(p["call_id"])}, maxEvents)
			}
			continue
		}
		if typ != "response_item" {
			continue
		}
		switch pt {
		case "agent_message":
			author, recipient := txt(p["author"]), txt(p["recipient"])
			message := content(p["content"])
			if recipient == "" || !strings.HasPrefix(author, recipient+"/") || !strings.HasPrefix(message, "Message Type: FINAL_ANSWER") {
				continue
			}
			parts := rx(`\nPayload:\s*`).Split(message, 2)
			if len(parts) != 2 || strings.TrimSpace(parts[1]) == "" || rx(`(?i)\b(unable to|could not|couldn't|did not|didn't|cannot)\s+(complete|review|verify|audit|inspect)\b`).MatchString(parts[1]) {
				continue
			}
			task := strings.TrimPrefix(author, recipient+"/")
			for i := len(s.ToolCalls) - 1; i >= 0; i-- {
				call := s.ToolCalls[i]
				if call.Name != "spawn_agent" || call.OK == nil || !*call.OK || call.Timestamp == "" {
					continue
				}
				var a record
				if json.Unmarshal([]byte(call.ArgumentsSample), &a) != nil || txt(a["task_name"]) != task {
					continue
				}
				if rx(`(?i)\b(review|audit|qa|challenge|independently)\b`).MatchString(txt(a["message"])) || (rx(`(?i)review|audit`).MatchString(task) && rx(`(?i)\b(reviewed|findings?|defects?|issues?|gaps?|reproduced)\b`).MatchString(parts[1])) {
					bounded(&s, &s.ToolCalls, Tool{Timestamp: ts, Name: "independent_review_returned", OK: ptr(true), ReviewStartedAt: call.Timestamp}, maxEvents)
				}
				break
			}
		case "message":
			t := content(p["content"])
			role := txt(p["role"])
			if role == "user" {
				t = codexPrompt(t)
			}
			if role == "user" || role == "assistant" {
				addtext(&s, role == "user", Text{Timestamp: ts, Text: t, Phase: txt(p["phase"])}, maxEvents)
			}
		case "function_call", "custom_tool_call":
			key := txt(p["call_id"])
			if key == "" {
				key = txt(p["id"])
			}
			name, args := txt(p["name"]), txt(p["arguments"])
			if args == "" {
				args = txt(p["input"])
			}
			if len(s.ToolCalls) >= maxEvents {
				for k, i := range tools {
					tools[k] = i - 1
				}
			}
			bounded(&s, &s.ToolCalls, Tool{Timestamp: ts, Name: name, ArgumentsSample: sample(args)}, maxEvents)
			tools[key] = len(s.ToolCalls) - 1
			var a record
			_ = json.Unmarshal([]byte(args), &a)
			if name == "exec_command" && txt(a["cmd"]) != "" {
				cmds[key] = &Command{Timestamp: ts, Command: txt(a["cmd"]), Cwd: txt(a["workdir"])}
			}
			if name == "exec" && args != "" {
				direct := directNestedCall(args, ts)
				if direct != nil && key != "" {
					nested[key] = direct
				}
				// Keep later commands as unconfirmed evidence when parsing a leading poll.
				if direct == nil || direct.sessionID != "" {
					for _, command := range nestedCommands(args, ts) {
						bounded(&s, &s.Commands, command, maxEvents)
					}
				}
			}
			if name == "write_stdin" {
				poll[key] = ident(a["session_id"])
			}
		case "function_call_output", "custom_tool_call_output":
			key := txt(p["call_id"])
			out := txt(p["output"])
			if out == "" && p["output"] != nil {
				out = encode(p["output"])
			}
			if i, ok := tools[key]; ok && i >= 0 && i < len(s.ToolCalls) {
				t := &s.ToolCalls[i]
				t.OK = ptr(!rx(`(?i)process exited with code [1-9]`).MatchString(out))
				t.OutputSample = sample(out)
			}
			if call := nested[key]; call != nil {
				result := directNestedResult(p["output"], call.sessionID != "")
				command := call.command
				if command == nil && call.sessionID != "" {
					command = pty[call.sessionID]
				}
				if command != nil {
					if result != nil {
						command.OutputSample = outsample(txt(result["output"]))
					}
					var exit *int
					var session string
					if result != nil {
						exit = integer(result["exit_code"])
						session = numericSession(result["session_id"])
					}
					if exit != nil && validTimestamp(ts) {
						command.ExitCode = exit
						command.CompletedAt = ts
						command.Status = "failed"
						if *exit == 0 {
							command.Status = "completed"
						}
						if call.sessionID != "" {
							delete(pty, call.sessionID)
						}
						bounded(&s, &s.Commands, *command, maxEvents)
					} else if session != "" && (call.sessionID == "" || call.sessionID == session) {
						pty[session] = command
					} else if call.command != nil && !rejectedNested(p["output"]) {
						bounded(&s, &s.Commands, *command, maxEvents)
					}
				}
				delete(nested, key)
			}
			c := cmds[key]
			sid := poll[key]
			if c == nil && sid != "" {
				c = pty[sid]
			}
			if c != nil {
				var code *int
				if match := rx(`(?i)process exited with code (-?\d+)`).FindStringSubmatch(out); len(match) > 1 {
					n, _ := strconv.Atoi(match[1])
					code = &n
				}
				finish(c, out, ts, code)
				match := rx(`(?i)process running with session ID\s+(\S+)`).FindStringSubmatch(out)
				if code == nil && len(match) > 1 {
					pty[match[1]] = c
				} else if sid == "" || code != nil {
					bounded(&s, &s.Commands, *c, maxEvents)
					delete(pty, sid)
				}
				delete(cmds, key)
			}
		case "file_change", "fileChange":
			path := txt(p["path"])
			if path == "" {
				path = txt(p["absolute_file_path"])
			}
			kind := txt(p["kind"])
			if kind == "" {
				kind = txt(p["change_type"])
			}
			bounded(&s, &s.FileChanges, Change{Timestamp: ts, Path: path, Kind: kind, Status: txt(p["status"]), Summary: sample(encode(p))}, maxEvents)
		}
	}
	for _, c := range cmds {
		bounded(&s, &s.Commands, *c, maxEvents)
	}
	for _, c := range pty {
		bounded(&s, &s.Commands, *c, maxEvents)
	}
	for _, e := range edits {
		bounded(&s, &s.FileChanges, *e, maxEvents)
	}
	return s, sc.Err()
}
func claudePrompt(s string) string {
	s = strings.TrimSpace(rx(`(?s)<system-reminder>.*?</system-reminder>`).ReplaceAllString(s, ""))
	for _, p := range []string{"<local-command-", "<bash-input>", "<bash-stdout>", "<bash-stderr>", "<task-notification>", "<user-prompt-submit-hook>", "[Request interrupted", "Caveat:", "Base directory for this skill"} {
		if strings.HasPrefix(s, p) {
			return ""
		}
	}
	if strings.HasPrefix(s, "<command-name>") || strings.HasPrefix(s, "<command-message>") {
		n := rx(`(?s)<command-name>(.*?)</command-name>`).FindStringSubmatch(s)
		if len(n) < 2 {
			return ""
		}
		name := strings.TrimSpace(n[1])
		if !strings.HasPrefix(name, "/") {
			name = "/" + name
		}
		a := rx(`(?s)<command-args>(.*?)</command-args>`).FindStringSubmatch(s)
		if len(a) > 1 && strings.TrimSpace(a[1]) != "" {
			name += " " + strings.TrimSpace(a[1])
		}
		return name
	}
	return s
}
func isHookPrompt(s string) bool {
	return strings.HasPrefix(strings.TrimSpace(s), `<hook_prompt hook_run_id="`)
}
func codexPrompt(s string) string {
	// Stop feedback belongs to the current request and its evidence window.
	if isHookPrompt(s) {
		return ""
	}
	if m := rx(`(?i)\bUser request:\s*`).FindStringIndex(s); m != nil {
		return strings.TrimSpace(s[m[1]:])
	}
	lower := strings.ToLower(s)
	for _, p := range []string{"<instructions>", "<environment_context>", "<permissions instructions>", "<skills_instructions>", "<developer_instructions>", "<apps_instructions>", "<multi_agent_mode>", "<skill>"} {
		if strings.Contains(lower, p) {
			return ""
		}
	}
	return s
}
