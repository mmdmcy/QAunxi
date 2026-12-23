package review

import (
	"encoding/json"
	"strconv"
	"strings"
)

type nestedCall struct {
	command   *Command
	sessionID string
}

// Only a leading, literal tool call can own the first output block. A poll
// can be followed by diagnostics. Never search those for an exit status.
func directNestedCall(input, timestamp string) *nestedCall {
	input = strings.TrimSpace(input)
	input = rx(`^// @exec: [^\n]*\n\s*`).ReplaceAllString(input, "")
	if strings.HasPrefix(input, "text(await tools.write_stdin({") {
		if head, _, ok := strings.Cut(input, "}));"); ok {
			input = head + "}));"
		}
	}
	match := rx(`(?s)^text\(await tools\.(exec_command|write_stdin)\(\{(.*)\}\)\);?$`).FindStringSubmatch(strings.TrimSpace(input))
	if len(match) == 0 {
		return nil
	}
	body := match[2]
	fields := map[string]any{}
	for len(body) > 0 {
		part := rx(`(?s)^\s*(?:"([a-z_]+)"|([a-z_]+))\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\r\n])*'|` + "`" + `(?:\\.|[^` + "`" + `\\])*` + "`" + `|-?\d+|true|false|null)\s*(,|$)`).FindStringSubmatchIndex(body)
		if part == nil {
			return nil
		}
		key := ""
		if part[2] >= 0 {
			key = body[part[2]:part[3]]
		}
		if key == "" {
			key = body[part[4]:part[5]]
		}
		if _, exists := fields[key]; exists {
			return nil
		}
		raw := body[part[6]:part[7]]
		value, ok := staticValue(raw)
		if !ok {
			return nil
		}
		fields[key] = value
		comma := body[part[8]:part[9]]
		body = body[part[1]:]
		if comma == "," && strings.TrimSpace(body) == "" {
			return nil
		}
	}
	if match[1] == "exec_command" {
		if cmd, ok := fields["cmd"].(string); ok {
			return &nestedCall{command: &Command{Timestamp: timestamp, Command: cmd, Cwd: txt(fields["workdir"])}}
		}
	}
	if match[1] == "write_stdin" && fields["chars"] == "" {
		if _, ok := fields["session_id"].(float64); ok {
			return &nestedCall{sessionID: ident(fields["session_id"])}
		}
	}
	return nil
}
func staticValue(raw string) (any, bool) {
	if strings.HasPrefix(raw, "'") || strings.HasPrefix(raw, "`") {
		body := raw[1 : len(raw)-1]
		if raw[0] == '`' && strings.Contains(body, "${") {
			return nil, false
		}
		var b strings.Builder
		for i := 0; i < len(body); i++ {
			if body[i] != '\\' {
				b.WriteByte(body[i])
				continue
			}
			i++
			if i == len(body) {
				return nil, false
			}
			switch body[i] {
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case '\\', '\'', '"', '`':
				b.WriteByte(body[i])
			default:
				return nil, false
			}
		}
		return b.String(), true
	}
	var v any
	if json.Unmarshal([]byte(raw), &v) != nil {
		return nil, false
	}
	return v, true
}
func directNestedResult(v any, poll bool) record {
	a, ok := v.([]any)
	if !ok || len(a) < 2 || (!poll && len(a) != 2) {
		return nil
	}
	header, result := obj(a[0]), obj(a[1])
	if txt(header["type"]) != "input_text" || !rx(`^Script completed\nWall time [^\n]+\nOutput:\n$`).MatchString(txt(header["text"])) || txt(result["type"]) != "input_text" {
		return nil
	}
	var parsed record
	if json.Unmarshal([]byte(txt(result["text"])), &parsed) != nil {
		return nil
	}
	if _, ok := parsed["output"].(string); !ok {
		return nil
	}
	exit, session := integer(parsed["exit_code"]), integer(parsed["session_id"])
	if (exit == nil) == (session == nil) {
		return nil
	}
	return parsed
}
func rejectedNested(v any) bool {
	a, ok := v.([]any)
	if !ok || len(a) != 2 {
		return false
	}
	h, e := obj(a[0]), obj(a[1])
	return txt(h["type"]) == "input_text" && strings.HasPrefix(txt(h["text"]), "Script failed\n") && txt(e["type"]) == "input_text" && rx(`^Script error:\nexec_command failed: CreateProcess \{ message: "?Rejected\(`).MatchString(txt(e["text"]))
}
func nestedCommands(input, timestamp string) []Command {
	var commands []Command
	pattern := rx("\\bcmd\\s*:\\s*(\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|`(?:\\\\.|[^`\\\\])*`)")
	for _, match := range pattern.FindAllStringSubmatch(input, -1) {
		v, ok := staticValue(match[1])
		if !ok {
			continue
		}
		if cmd, ok := v.(string); ok && cmd != "" {
			commands = append(commands, Command{Timestamp: timestamp, Command: cmd})
		}
	}
	return commands
}
func validTimestamp(s string) bool { return stamp(s) != 0 || s == "1970-01-01T00:00:00Z" }
func numericSession(v any) string {
	if n := integer(v); n != nil {
		return strconv.Itoa(*n)
	}
	return ""
}
