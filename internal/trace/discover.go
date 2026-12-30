package trace

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// DiscoverOptions filters which local transcript stores are scanned.
type DiscoverOptions struct {
	Provider string // all, antigravity, codex, claude, jsonl
	Dir      string // explicit directory override
	Limit    int
}

// DetectProvider inspects the first JSON line of path to identify its transcript format.
func DetectProvider(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return "jsonl"
	}
	defer f.Close()

	r := bufio.NewReaderSize(f, 64*1024)
	for range 5 {
		line, err := r.ReadBytes('\n')
		s := strings.TrimSpace(string(line))
		if s != "" {
			var m map[string]any
			if json.Unmarshal([]byte(s), &m) == nil {
				if _, ok := m["step_index"]; ok {
					return "antigravity"
				}
				t := asStr(m["type"])
				if t == "session_meta" || t == "response_item" || t == "event_msg" || t == "world_state" {
					return "codex"
				}
				if t == "queue-operation" || m["sessionId"] != nil || m["parentUuid"] != nil {
					return "claude"
				}
			}
			break
		}
		if err != nil {
			break
		}
	}
	if strings.Contains(filepath.ToSlash(path), ".system_generated/logs/transcript.jsonl") {
		return "antigravity"
	}
	return "jsonl"
}

// ParseFile loads any supported transcript file, auto-detecting its format when provider is empty or "auto".
func ParseFile(path, provider string, opts ParseOptions) (*Trace, error) {
	if provider == "" || provider == "auto" {
		provider = DetectProvider(path)
	}
	switch provider {
	case "antigravity":
		return ParseAntigravity(path, opts)
	case "codex":
		return ParseCodex(path, opts)
	case "claude":
		return ParseClaude(path, opts)
	default:
		return ParseGenericJSONL(path, opts)
	}
}

func defaultProviderDirs() map[string]string {
	home, _ := os.UserHomeDir()
	ag := os.Getenv("QAUNXI_ANTIGRAVITY_DIR")
	if ag == "" && home != "" {
		ag = filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	}
	cx := os.Getenv("QAUNXI_CODEX_DIR")
	if cx == "" {
		if codexHome := os.Getenv("CODEX_HOME"); codexHome != "" {
			cx = filepath.Join(codexHome, "sessions")
		} else if home != "" {
			cx = filepath.Join(home, ".codex", "sessions")
		}
	}
	cl := os.Getenv("QAUNXI_CLAUDE_DIR")
	if cl == "" {
		if claudeHome := os.Getenv("CLAUDE_CONFIG_DIR"); claudeHome != "" {
			cl = filepath.Join(claudeHome, "projects")
		} else if home != "" {
			cl = filepath.Join(home, ".claude", "projects")
		}
	}
	return map[string]string{
		"antigravity": ag,
		"codex":       cx,
		"claude":      cl,
	}
}

// Discover finds transcript files across configured provider directories (or opts.Dir).
func Discover(opts DiscoverOptions) ([]SessionInfo, error) {
	var results []SessionInfo
	seen := map[string]struct{}{}
	add := func(info SessionInfo) {
		if _, ok := seen[info.Path]; ok {
			return
		}
		seen[info.Path] = struct{}{}
		results = append(results, info)
	}

	if opts.Dir != "" {
		stDir, err := os.Stat(opts.Dir)
		if err != nil {
			return nil, fmt.Errorf("transcript directory unavailable: %w", err)
		}
		if !stDir.IsDir() {
			return nil, fmt.Errorf("transcript path is not a directory: %s", opts.Dir)
		}
		err = filepath.WalkDir(opts.Dir, func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			if strings.HasSuffix(d.Name(), "transcript_full.jsonl") {
				return nil
			}
			st, serr := d.Info()
			if serr != nil {
				return nil
			}
			prov := opts.Provider
			if prov == "" || prov == "all" || prov == "auto" {
				prov = DetectProvider(path)
			}
			id := strings.TrimSuffix(d.Name(), ".jsonl")
			if prov == "antigravity" {
				id = deriveAntigravityID(path)
			}
			add(SessionInfo{ID: id, Provider: prov, Path: path, SizeBytes: st.Size(), ModTime: st.ModTime()})
			return nil
		})
		if err != nil {
			return nil, err
		}
	} else {
		dirs := defaultProviderDirs()
		wanted := []string{"antigravity", "codex", "claude"}
		if opts.Provider != "" && opts.Provider != "all" && opts.Provider != "auto" {
			wanted = []string{opts.Provider}
		}
		for _, prov := range wanted {
			root := dirs[prov]
			if root == "" {
				continue
			}
			if _, err := os.Stat(root); err != nil {
				continue
			}
			_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return nil
				}
				name := d.Name()
				if prov == "antigravity" && name != "transcript.jsonl" {
					return nil
				}
				if prov != "antigravity" && !strings.HasSuffix(name, ".jsonl") {
					return nil
				}
				st, serr := d.Info()
				if serr != nil {
					return nil
				}
				id := strings.TrimSuffix(name, ".jsonl")
				if prov == "antigravity" {
					id = deriveAntigravityID(path)
				} else if prov == "codex" {
					if i := strings.LastIndex(id, "-0"); i >= 0 && len(id)-i >= 37 {
						id = id[i+1:]
					}
				}
				add(SessionInfo{ID: id, Provider: prov, Path: path, SizeBytes: st.Size(), ModTime: st.ModTime()})
				return nil
			})
		}
	}

	sort.Slice(results, func(i, j int) bool {
		return results[i].ModTime.After(results[j].ModTime)
	})
	if opts.Limit > 0 && len(results) > opts.Limit {
		results = results[:opts.Limit]
	}
	return results, nil
}

// ResolveTarget resolves an explicit file path or session ID/prefix to a SessionInfo.
func ResolveTarget(target string, opts DiscoverOptions) (SessionInfo, error) {
	if st, err := os.Stat(target); err == nil && !st.IsDir() {
		prov := opts.Provider
		if prov == "" || prov == "all" || prov == "auto" {
			prov = DetectProvider(target)
		}
		id := strings.TrimSuffix(filepath.Base(target), ".jsonl")
		if prov == "antigravity" {
			id = deriveAntigravityID(target)
		}
		return SessionInfo{ID: id, Provider: prov, Path: target, SizeBytes: st.Size(), ModTime: st.ModTime()}, nil
	}
	list, err := Discover(opts)
	if err != nil {
		return SessionInfo{}, err
	}
	for _, s := range list {
		if s.ID == target {
			return s, nil
		}
	}
	var matches []SessionInfo
	for _, s := range list {
		if strings.HasPrefix(s.ID, target) || strings.Contains(s.Path, target) {
			matches = append(matches, s)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		return SessionInfo{}, fmt.Errorf("ambiguous session id %q (%d matches); use a longer prefix", target, len(matches))
	}
	return SessionInfo{}, fmt.Errorf("session %q not found; run 'qaunxi trace scan' to list available sessions", target)
}
