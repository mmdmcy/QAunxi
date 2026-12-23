package ui

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"qaunxi/internal/trace"
)

func TestUIEndpointsAndHTML(t *testing.T) {
	dir := t.TempDir()
	trDir := filepath.Join(dir, "traces", "sess-demo-01", ".system_generated", "logs")
	if err := os.MkdirAll(trDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sample := strings.Join([]string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nCheck tests\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-helium-tiered-high","input_tokens":5000,"cache_read_tokens":20000,"output_tokens":120,"thinking":"Running tests now","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":2,"source":"MODEL","type":"GENERIC","content":"Command exited with code 0."}`,
	}, "\n")
	if err := os.WriteFile(filepath.Join(trDir, "transcript.jsonl"), []byte(sample), 0o644); err != nil {
		t.Fatal(err)
	}

	h := NewHandler(Config{
		DiscoverOpts: trace.DiscoverOptions{Provider: "antigravity", Dir: filepath.Join(dir, "traces")},
		PlaybookPath: filepath.Join(dir, "playbook.json"),
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	// HTML root
	res, err := http.Get(srv.URL + "/")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("GET / failed: err=%v status=%v", err, res)
	}
	res.Body.Close()

	// Sessions
	res, err = http.Get(srv.URL + "/api/sessions")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("GET /api/sessions failed: %v", err)
	}
	res.Body.Close()

	// Analyze
	res, err = http.Get(srv.URL + "/api/analyze?id=sess-demo-01")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("GET /api/analyze failed: %v", err)
	}
	res.Body.Close()

	// Pin & Verify
	body, _ := json.Marshal(map[string]any{"id": "keep-focus", "kind": "keeper", "detector_id": "focused-session-hygiene", "title": "Stay focused"})
	res, err = http.Post(srv.URL+"/api/playbook/pin", "application/json", bytes.NewReader(body))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("POST /api/playbook/pin failed: %v", err)
	}
	res.Body.Close()

	res, err = http.Get(srv.URL + "/api/verify?id=sess-demo-01")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("GET /api/verify failed: %v", err)
	}
	res.Body.Close()
}
