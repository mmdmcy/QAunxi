package review

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type sessionCandidate struct {
	path string
	mod  int64
	meta Meta
}

// LoadSession finds an agent's top-level transcript and captures its evidence.
// A missing match is represented by SourceFound=false.
func LoadSession(home, agent, id, cwd string) (Session, error) {
	empty := Session{Agent: agent}
	if agent != "codex" && agent != "claude" {
		return empty, fmt.Errorf("unsupported transcript agent %q", agent)
	}
	if id == "" && cwd == "" {
		return empty, fmt.Errorf("session discovery requires an id or cwd")
	}
	if cwd != "" {
		var err error
		cwd, err = filepath.Abs(cwd)
		if err != nil {
			return empty, err
		}
		cwd = filepath.Clean(cwd)
	}
	root := filepath.Join(home, "sessions")
	if agent == "claude" {
		root = filepath.Join(home, "projects")
	}
	var candidates []sessionCandidate
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			if path != root {
				rel, e := filepath.Rel(root, path)
				if e != nil {
					return e
				}
				if agent == "claude" && strings.Contains(rel, string(filepath.Separator)) {
					return filepath.SkipDir
				}
				if agent == "codex" {
					switch d.Name() {
					case ".git", "node_modules", "cache", "tmp":
						return filepath.SkipDir
					}
				}
			}
			return nil
		}
		if !d.Type().IsRegular() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		if agent == "codex" && id != "" && !strings.HasSuffix(d.Name(), "-"+id+".jsonl") {
			return nil
		}
		if agent == "codex" && !strings.HasPrefix(d.Name(), "rollout-") {
			return nil
		}
		if agent == "claude" {
			rel, e := filepath.Rel(root, path)
			if e != nil {
				return e
			}
			if len(strings.Split(rel, string(filepath.Separator))) != 2 {
				return nil
			}
			if id != "" && d.Name() != id+".jsonl" {
				return nil
			}
		}
		info, e := d.Info()
		if e != nil {
			if os.IsNotExist(e) {
				return nil
			}
			return e
		}
		meta, e := sessionHead(path, agent)
		if e != nil {
			if os.IsNotExist(e) {
				return nil
			}
			return e
		}
		if !metaMatches(meta, id, cwd) {
			return nil
		}
		candidates = append(candidates, sessionCandidate{path: path, mod: info.ModTime().UnixNano(), meta: meta})
		return nil
	})
	if err != nil {
		return empty, err
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].mod == candidates[j].mod {
			return candidates[i].path < candidates[j].path
		}
		return candidates[i].mod > candidates[j].mod
	})
	for _, candidate := range candidates {
		// Recheck the file type and metadata when opening, including if it changed after discovery.
		info, e := os.Lstat(candidate.path)
		if os.IsNotExist(e) {
			continue
		}
		if e != nil {
			return empty, e
		}
		if !info.Mode().IsRegular() {
			continue
		}
		f, e := os.Open(candidate.path)
		if os.IsNotExist(e) {
			continue
		}
		if e != nil {
			return empty, e
		}
		parsed, e := ParseTranscript(f, agent, 600)
		closeErr := f.Close()
		if e != nil {
			return empty, e
		}
		if closeErr != nil {
			return empty, closeErr
		}
		if !metaMatches(parsed.SessionMeta, id, cwd) {
			continue
		}
		parsed.SourceTime = info.ModTime()
		parsed.SourceFound = true
		parsed.SessionID = parsed.SessionMeta.ID
		parsed.Cwd = parsed.SessionMeta.Cwd
		return parsed, nil
	}
	return empty, nil
}
func metaMatches(meta Meta, id, cwd string) bool {
	if meta.ID == "" {
		return false
	}
	if id != "" && meta.ID != id {
		return false
	}
	if cwd != "" {
		if meta.Cwd == "" {
			return false
		}
		absolute, err := filepath.Abs(meta.Cwd)
		if err != nil || filepath.Clean(absolute) != cwd {
			return false
		}
	}
	return true
}
func sessionHead(path, agent string) (Meta, error) {
	f, err := os.Open(path)
	if err != nil {
		return Meta{}, err
	}
	defer f.Close()
	sc := bufio.NewScanner(io.LimitReader(f, 1048576))
	sc.Buffer(make([]byte, 65536), 1048576)
	var meta Meta
	for sc.Scan() {
		var r record
		if json.Unmarshal(sc.Bytes(), &r) != nil {
			continue
		}
		if agent == "codex" {
			if txt(r["type"]) != "session_meta" {
				return Meta{}, nil
			}
			p := obj(r["payload"])
			return Meta{ID: txt(p["id"]), Cwd: txt(p["cwd"])}, nil
		}
		if meta.ID == "" {
			meta.ID = txt(r["sessionId"])
		}
		if meta.Cwd == "" {
			meta.Cwd = txt(r["cwd"])
		}
		if meta.ID != "" && meta.Cwd != "" {
			break
		}
	}
	// A head ending mid-line is not a malformed full transcript.
	if err := sc.Err(); err != nil && err != bufio.ErrTooLong {
		return Meta{}, err
	}
	return meta, nil
}
