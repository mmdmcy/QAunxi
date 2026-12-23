package review

import (
	"net/url"
	"path/filepath"
	"strings"
	"time"
)

// Unified exec reports the shell independently of the tool wrapper.
func completedCommand(item record, ts string) (Command, bool) {
	argv, _ := item["command"].([]any)
	code := integer(item["exit_code"])
	status := txt(item["status"])
	if txt(item["type"]) != "CommandExecution" || len(argv) != 3 || !rx("^(?:ba|z|da)?sh$").MatchString(filepath.Base(txt(argv[0]))) || (txt(argv[1]) != "-lc" && txt(argv[1]) != "-c") || txt(argv[2]) == "" || code == nil || (status != "completed" && status != "failed") || (status == "completed") != (*code == 0) {
		return Command{}, false
	}
	cwd := txt(item["cwd"])
	if strings.HasPrefix(cwd, "file://") {
		u, err := url.Parse(cwd)
		if err != nil || u.Host != "" || u.User != nil {
			return Command{}, false
		}
		cwd = u.Path
	}
	d := obj(item["duration"])
	sec, ns := integer(d["secs"]), integer(d["nanos"])
	end, err := time.Parse(time.RFC3339Nano, ts)
	if !filepath.IsAbs(cwd) || err != nil || sec == nil || ns == nil || *sec < 0 || *sec > 9e9 || *ns < 0 || *ns >= 1e9 {
		return Command{}, false
	}
	start := end.Add(-time.Duration(*sec)*time.Second - time.Duration(*ns))
	return Command{Timestamp: start.Format(time.RFC3339Nano), CompletedAt: ts, Cwd: cwd, Command: Redact(txt(argv[2])), ExitCode: code, Status: status, OutputSample: outsample(txt(item["aggregated_output"]))}, true
}

// Unified exec uses a different ID from the enclosing JS call. Retire only
// a unique pending wrapper. Identical completed runs must remain separate.
func reconcileWrapper(s *Session, nested map[string]*nestedCall, pty map[string]*Command, result Command) {
	matches := func(c *Command) bool {
		if c == nil || c.ExitCode != nil || (c.Cwd != "" && c.Cwd != result.Cwd) || Redact(c.Command) != result.Command {
			return false
		}
		delta := stamp(c.Timestamp) - stamp(result.Timestamp)
		return delta > -1e9 && delta < 1e9
	}
	var key string
	for id, call := range nested {
		if matches(call.command) {
			if key != "" {
				return
			}
			key = id
		}
	}
	var session string
	for id, command := range pty {
		if matches(command) {
			if key != "" || session != "" {
				return
			}
			session = id
		}
	}
	placeholder := -1
	for i := range s.Commands {
		if s.Commands[i].Cwd == "" && matches(&s.Commands[i]) {
			if key != "" || session != "" || placeholder != -1 {
				return
			}
			placeholder = i
		}
	}
	if key != "" {
		delete(nested, key)
	} else if session != "" {
		delete(pty, session)
	} else if placeholder != -1 {
		s.Commands = append(s.Commands[:placeholder], s.Commands[placeholder+1:]...)
	}
}
