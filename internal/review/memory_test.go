package review

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestStandards(t *testing.T) {
	dir := t.TempDir()
	folder := filepath.Join(dir, "memory")
	if err := os.MkdirAll(folder, 0700); err != nil {
		t.Fatal(err)
	}
	entry := func(text, status string) map[string]any {
		return map[string]any{"id": "synthetic", "kind": "user-standard", "scope": "global", "status": status, "confidence": 0.9, "text": text, "tags": []string{}, "evidence": []string{}, "hits": 1, "createdAt": "x", "updatedAt": "x"}
	}
	data, _ := json.Marshal(map[string]any{"version": 1, "entries": []any{entry("Run the tests after every edit.", "active"), entry("Never commit private files.", "candidate"), entry("I prefer the tests.", "active"), entry("Use /home/user/config for tests.", "active")}})
	if err := os.WriteFile(filepath.Join(folder, "global.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	got, err := Standards(dir, dir)
	if err != nil || len(got) != 1 || got[0] != "Run the tests after every edit." {
		t.Fatalf("got %v, %v", got, err)
	}
}
