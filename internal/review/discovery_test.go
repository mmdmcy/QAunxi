package review

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func fixture(t *testing.T, path, body string, when time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, when, when); err != nil {
		t.Fatal(err)
	}
}
func TestDiscoverCodex(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.Join(home, "work")
	now := time.Unix(1700000000, 0)
	base := filepath.Join(home, "sessions", "2026")
	old := filepath.Join(base, "rollout-old.jsonl")
	newer := filepath.Join(base, "rollout-new.jsonl")
	fixture(t, old, `{"type":"session_meta","payload":{"id":"old","cwd":"`+cwd+`"}}
{"type":"event_msg","payload":{"type":"user_message","message":"old"}}`, now)
	fixture(t, newer, `{"type":"session_meta","payload":{"id":"new","cwd":"`+cwd+`"}}
{"type":"event_msg","payload":{"type":"user_message","message":"new"}}`, now.Add(time.Hour))
	s, e := LoadSession(home, "codex", "", cwd)
	if e != nil || !s.SourceFound || s.SessionID != "new" || len(s.UserPrompts) != 1 || s.UserPrompts[0].Text != "new" || !s.SourceTime.Equal(now.Add(time.Hour)) {
		t.Fatalf("%+v %v", s, e)
	}
	s, e = LoadSession(home, "codex", "old", cwd)
	if e != nil || !s.SourceFound || s.SessionID != "old" {
		t.Fatalf("%+v %v", s, e)
	}
	s, e = LoadSession(home, "codex", "old", filepath.Join(home, "other"))
	if e != nil || s.SourceFound {
		t.Fatalf("mismatched cwd %+v %v", s, e)
	}
	s, e = LoadSession(home, "codex", "missing", cwd)
	if e != nil || s.SourceFound {
		t.Fatalf("mismatched id %+v %v", s, e)
	}
}
func TestDiscoverClaudeSkipsSidechainsAndSymlinks(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.Join(home, "work")
	now := time.Unix(1700000000, 0)
	dir := filepath.Join(home, "projects", "work")
	body := `{"sessionId":"id1","cwd":"` + cwd + `","type":"user","message":{"content":"hello"}}`
	fixture(t, filepath.Join(dir, "id1.jsonl"), body, now)
	fixture(t, filepath.Join(dir, "id1", "subagents", "child.jsonl"), `{"sessionId":"child","cwd":"`+cwd+`"}`, now.Add(2*time.Hour))
	if err := os.Symlink(filepath.Join(dir, "id1.jsonl"), filepath.Join(dir, "alias.jsonl")); err != nil {
		t.Fatal(err)
	}
	s, e := LoadSession(home, "claude", "", cwd)
	if e != nil || !s.SourceFound || s.SessionID != "id1" || len(s.UserPrompts) != 1 {
		t.Fatalf("%+v %v", s, e)
	}
	s, e = LoadSession(home, "claude", "alias", cwd)
	if e != nil || s.SourceFound {
		t.Fatalf("symlink matched %+v %v", s, e)
	}
	s, e = LoadSession(home, "claude", "child", cwd)
	if e != nil || s.SourceFound {
		t.Fatalf("sidechain matched %+v %v", s, e)
	}
}
func TestDiscoverRequiresMetadata(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.Join(home, "work")
	fixture(t, filepath.Join(home, "sessions", "rollout-id.jsonl"), `{"type":"session_meta","payload":{"id":"wrong"}}`, time.Now())
	s, e := LoadSession(home, "codex", "id", cwd)
	if e != nil || s.SourceFound {
		t.Fatalf("%+v %v", s, e)
	}
	if _, e = LoadSession(home, "codex", "", ""); e == nil {
		t.Fatal("missing selector accepted")
	}
	if _, e = LoadSession(home, "other", "id", cwd); e == nil {
		t.Fatal("unknown agent accepted")
	}
}
