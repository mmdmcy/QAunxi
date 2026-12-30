package playbook

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	storeLocksMu sync.Mutex
	storeLocks   = map[string]*sync.Mutex{}
)

func withStoreLock(path string, fn func() error) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	storeLocksMu.Lock()
	mu, ok := storeLocks[abs]
	if !ok {
		mu = &sync.Mutex{}
		storeLocks[abs] = mu
	}
	storeLocksMu.Unlock()

	mu.Lock()
	defer mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	lockPath := abs + ".lock"
	lf, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lf.Close()
	if err := syscall.Flock(int(lf.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("lock playbook %s: %w", abs, err)
	}
	defer func() { _ = syscall.Flock(int(lf.Fd()), syscall.LOCK_UN) }()
	return fn()
}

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

// Save writes the playbook atomically to path using a unique temporary file.
func Save(path string, s Store) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".playbook-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// Pin inserts or updates a case by ID under an exclusive in-process and file lock.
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
	var out Store
	err := withStoreLock(path, func() error {
		s, err := Load(path)
		if err != nil {
			return err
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
			return err
		}
		out = s
		return nil
	})
	if err != nil {
		return Store{}, err
	}
	return out, nil
}

// Remove deletes a case by ID under an exclusive in-process and file lock.
func Remove(path, id string) (Store, bool, error) {
	var out Store
	var removed bool
	err := withStoreLock(path, func() error {
		s, err := Load(path)
		if err != nil {
			return err
		}
		cases := make([]Case, 0, len(s.Cases))
		for _, c := range s.Cases {
			if c.ID == id {
				removed = true
				continue
			}
			cases = append(cases, c)
		}
		s.Cases = cases
		if removed {
			if err := Save(path, s); err != nil {
				return err
			}
		}
		out = s
		return nil
	})
	if err != nil {
		return Store{}, false, err
	}
	return out, removed, nil
}
