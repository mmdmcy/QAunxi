package playbook

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Case is a pinned failure (regression guard) or keeper (retention guard).
type Case struct {
	ID            string   `json:"id"`
	Kind          string   `json:"kind"` // failure | keeper
	Title         string   `json:"title"`
	DetectorID    string   `json:"detector_id,omitempty"`
	MetricRule    string   `json:"metric_rule,omitempty"` // e.g. "max_context_tokens<=200000"
	OriginSession string   `json:"origin_session,omitempty"`
	OriginStep    int      `json:"origin_step,omitempty"`
	RootCause     string   `json:"root_cause,omitempty"`
	MechanismFix  string   `json:"mechanism_fix,omitempty"`
	Tags          []string `json:"tags,omitempty"`
	CreatedAt     string   `json:"created_at"`
}

// Store persists pinned cases in a local JSON file.
type Store struct {
	Version int    `json:"version"`
	Cases   []Case `json:"cases"`
}

// DefaultPath returns QAUNXI_PLAYBOOK, $QAUNXI_STATE_DIR/playbook.json, or ~/.qaunxi/playbook.json.
func DefaultPath() string {
	if p := os.Getenv("QAUNXI_PLAYBOOK"); p != "" {
		return p
	}
	if stateDir := os.Getenv("QAUNXI_STATE_DIR"); stateDir != "" {
		return filepath.Join(stateDir, "playbook.json")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".qaunxi/playbook.json"
	}
	return filepath.Join(home, ".qaunxi", "playbook.json")
}

// Load reads a playbook JSON file, returning an empty store if the file does not exist.
func Load(path string) (Store, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Store{Version: 1, Cases: []Case{}}, nil
		}
		return Store{}, err
	}
	var s Store
	if err := json.Unmarshal(b, &s); err != nil {
		return Store{}, fmt.Errorf("parse playbook %s: %w", path, err)
	}
	if s.Version == 0 {
		s.Version = 1
	}
	return s, nil
}

// Save writes the playbook atomically to path.
func Save(path string, s Store) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Pin inserts or updates a case by ID.
func Pin(path string, c Case) (Store, error) {
	c.ID = strings.TrimSpace(c.ID)
	if c.ID == "" {
		return Store{}, errors.New("case id is required")
	}
	if c.Kind != "failure" && c.Kind != "keeper" {
		return Store{}, fmt.Errorf("case kind must be 'failure' or 'keeper', got %q", c.Kind)
	}
	if c.DetectorID == "" && c.MetricRule == "" {
		return Store{}, errors.New("either detector_id or metric_rule is required")
	}
	if c.Title == "" {
		c.Title = c.ID
	}
	if c.CreatedAt == "" {
		c.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	s, err := Load(path)
	if err != nil {
		return Store{}, err
	}
	replaced := false
	for i := range s.Cases {
		if s.Cases[i].ID == c.ID {
			s.Cases[i] = c
			replaced = true
			break
		}
	}
	if !replaced {
		s.Cases = append(s.Cases, c)
	}
	if err := Save(path, s); err != nil {
		return Store{}, err
	}
	return s, nil
}

// Remove deletes a case by ID.
func Remove(path, id string) (Store, bool, error) {
	s, err := Load(path)
	if err != nil {
		return Store{}, false, err
	}
	out := make([]Case, 0, len(s.Cases))
	removed := false
	for _, c := range s.Cases {
		if c.ID == id {
			removed = true
			continue
		}
		out = append(out, c)
	}
	s.Cases = out
	if removed {
		if err := Save(path, s); err != nil {
			return Store{}, false, err
		}
	}
	return s, removed, nil
}
