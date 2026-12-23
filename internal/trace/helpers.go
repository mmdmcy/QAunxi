package trace

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// readJSONLLines reads arbitrarily long JSONL lines without hitting bufio.Scanner limits.
func readJSONLLines(path string, fn func(lineNum int, raw []byte) error) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	r := bufio.NewReaderSize(f, 256*1024)
	warnings := 0
	lineNum := 0
	for {
		line, err := r.ReadBytes('\n')
		if len(line) > 0 {
			lineNum++
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				if perr := fn(lineNum, []byte(trimmed)); perr != nil {
					warnings++
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return warnings, fmt.Errorf("read %s line %d: %w", path, lineNum+1, err)
		}
	}
	return warnings, nil
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func asStr(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return x.String()
	default:
		return ""
	}
}

func asInt64(v any) int64 {
	switch x := v.(type) {
	case float64:
		return int64(x)
	case int64:
		return x
	case int:
		return int64(x)
	case json.Number:
		n, _ := x.Int64()
		return n
	case string:
		n, _ := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		return n
	default:
		return 0
	}
}

func asIntPtr(v any) *int {
	if v == nil {
		return nil
	}
	switch x := v.(type) {
	case float64:
		n := int(x)
		return &n
	case int:
		n := x
		return &n
	case int64:
		n := int(x)
		return &n
	case json.Number:
		if n, err := x.Int64(); err == nil {
			i := int(n)
			return &i
		}
	}
	return nil
}

func parseTime(s string) time.Time {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05Z07:00"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return time.Time{}
}

func finalizeTrace(t *Trace, opts ParseOptions) {
	modelSet := map[string]struct{}{}
	for _, s := range t.Steps {
		if s.Model != "" {
			modelSet[s.Model] = struct{}{}
		}
		if !s.Timestamp.IsZero() {
			if t.StartedAt.IsZero() || s.Timestamp.Before(t.StartedAt) {
				t.StartedAt = s.Timestamp
			}
			if t.EndedAt.IsZero() || s.Timestamp.After(t.EndedAt) {
				t.EndedAt = s.Timestamp
			}
		}
	}
	t.Models = t.Models[:0]
	for m := range modelSet {
		t.Models = append(t.Models, m)
	}
	sort.Strings(t.Models)

	if t.Title == "" {
		for _, s := range t.Steps {
			if s.Source == "user" && strings.TrimSpace(s.Text) != "" {
				first := strings.Split(strings.TrimSpace(s.Text), "\n")[0]
				if len(first) > 96 {
					first = first[:93] + "..."
				}
				t.Title = first
				break
			}
		}
	}
	if t.Title == "" {
		t.Title = t.ID
	}
	if t.SourcePath != "" && t.ID == "" {
		t.ID = strings.TrimSuffix(filepath.Base(t.SourcePath), filepath.Ext(t.SourcePath))
	}
	if opts.RedactPaths || opts.RedactSecrets {
		if t.SourcePath != "" {
			cleanPath, n := Redact(t.SourcePath, opts)
			t.SourcePath = cleanPath
			t.RedactedSecrets += n
		}
		if t.Title != "" {
			cleanTitle, n := Redact(t.Title, opts)
			t.Title = cleanTitle
			t.RedactedSecrets += n
		}
	}
}

func cleanArgString(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		if uq, err := strconv.Unquote(s); err == nil {
			return uq
		}
		return s[1 : len(s)-1]
	}
	return s
}

func parseArgsMap(v any) map[string]string {
	out := map[string]string{}
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			switch vv := val.(type) {
			case string:
				out[k] = cleanArgString(vv)
			default:
				b, _ := json.Marshal(vv)
				out[k] = string(b)
			}
		}
	case string:
		var m map[string]any
		if err := json.Unmarshal([]byte(x), &m); err == nil {
			return parseArgsMap(m)
		}
		if x != "" {
			out["raw"] = Truncate(x, 300)
		}
	}
	return out
}

func extractPathAndCmd(args map[string]string) (path, cmd string) {
	for _, k := range []string{"Path", "path", "AbsolutePath", "file_path", "filepath", "TargetFile"} {
		if v := cleanArgString(args[k]); v != "" {
			path = v
			break
		}
	}
	for _, k := range []string{"CommandLine", "command", "cmd"} {
		if v := cleanArgString(args[k]); v != "" {
			cmd = v
			break
		}
	}
	return path, cmd
}

func joinContentBlocks(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	arr, ok := v.([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, item := range arr {
		m := asMap(item)
		if m == nil {
			continue
		}
		for _, k := range []string{"text", "content", "output_text"} {
			if s := asStr(m[k]); s != "" {
				parts = append(parts, s)
				break
			}
		}
	}
	return strings.Join(parts, "\n")
}
