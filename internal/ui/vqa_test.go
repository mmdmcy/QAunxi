package ui

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"qaunxi/internal/analyze"
	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

func TestInvalidTranscriptNeverScores100OrPassesPlaybook(t *testing.T) {
	dir := t.TempDir()
	badFile := filepath.Join(dir, "bad.jsonl")
	if err := os.WriteFile(badFile, []byte("not valid json\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	tr, err := trace.ParseGenericJSONL(badFile, trace.DefaultParseOptions())
	if err != nil {
		t.Fatal(err)
	}
	rep := analyze.Analyze(tr)
	if rep.Status != "INVALID" {
		t.Fatalf("expected INVALID status, got %q", rep.Status)
	}
	if rep.HealthScore != 0 || rep.Grade == "A" {
		t.Fatalf("invalid trace must not score 100/A: score=%d grade=%q", rep.HealthScore, rep.Grade)
	}
	store := playbook.Store{Version: 1, Cases: []playbook.Case{
		{ID: "no-comp", Kind: "failure", DetectorID: "compaction-amnesia", Title: "No comp"},
	}}
	vr := playbook.Verify(store, []analyze.Report{rep})
	if vr.Clean || vr.Invalid != 1 {
		t.Fatalf("invalid trace must fail playbook verification: %+v", vr)
	}
	cmp := analyze.Compare([]analyze.Report{rep})
	if len(cmp.Models) != 0 {
		t.Fatalf("invalid trace must be excluded from model comparison, got %+v", cmp.Models)
	}
}

func TestJSONLRedactsToolArgsAndUIStripsRawArgs(t *testing.T) {
	dir := t.TempDir()
	tracesDir := filepath.Join(dir, "traces")
	if err := os.MkdirAll(tracesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	secret := "sk-TESTFAKE1234567890abcdefghijklmnop"
	line := `{"role":"assistant","content":"ok","tool_calls":[{"id":"1","name":"run_command","args":{"CommandLine":"curl -H \"Authorization: Bearer ` + secret + `\" https://example.invalid","extra":"` + secret + `"}}]}`
	if err := os.WriteFile(filepath.Join(tracesDir, "sess-secret.jsonl"), []byte(line+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	h := NewHandler(Config{
		DiscoverOpts: trace.DiscoverOptions{Dir: tracesDir},
		PlaybookPath: filepath.Join(dir, "playbook.json"),
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	res, err := http.Get(srv.URL + "/api/analyze?id=sess-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		t.Fatalf("unexpected status %d: %s", res.StatusCode, string(body))
	}
	if strings.Contains(string(body), secret) {
		t.Fatalf("raw secret leaked in /api/analyze JSON: %s", string(body))
	}
	if strings.Contains(string(body), `"args":`) {
		t.Fatalf("raw args map must be omitted from /api/analyze steps: %s", string(body))
	}
}

func TestAnalyzePropagatesPlaybookLoadErrorAndRejectsPathTraversal(t *testing.T) {
	dir := t.TempDir()
	tracesDir := filepath.Join(dir, "traces")
	if err := os.MkdirAll(tracesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sample := `{"role":"user","content":"hello"}` + "\n"
	if err := os.WriteFile(filepath.Join(tracesDir, "sess-ok.jsonl"), []byte(sample), 0o644); err != nil {
		t.Fatal(err)
	}
	corruptPB := filepath.Join(dir, "playbook.json")
	if err := os.WriteFile(corruptPB, []byte("{corrupt json"), 0o644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(dir, "outside.jsonl")
	if err := os.WriteFile(outsideFile, []byte(sample), 0o644); err != nil {
		t.Fatal(err)
	}

	h := NewHandler(Config{
		DiscoverOpts: trace.DiscoverOptions{Dir: tracesDir},
		PlaybookPath: corruptPB,
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	// Playbook read error must mark verification unavailable (not clean PASS).
	res, err := http.Get(srv.URL + "/api/analyze?id=sess-ok")
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	_ = json.NewDecoder(res.Body).Decode(&payload)
	res.Body.Close()
	if payload["verify_unavailable"] != true || payload["verify"] != nil {
		t.Fatalf("expected verify_unavailable=true and verify=nil, got %+v", payload)
	}

	// Arbitrary filesystem paths must be rejected.
	res2, err := http.Get(srv.URL + "/api/analyze?id=" + outsideFile)
	if err != nil {
		t.Fatal(err)
	}
	res2.Body.Close()
	if res2.StatusCode != 404 {
		t.Fatalf("expected 404 for arbitrary path outside discovered dir, got %d", res2.StatusCode)
	}
}

func TestConcurrentPlaybookPinsDoNotLoseCases(t *testing.T) {
	dir := t.TempDir()
	pbPath := filepath.Join(dir, "playbook.json")
	h := NewHandler(Config{
		DiscoverOpts: trace.DiscoverOptions{Dir: dir},
		PlaybookPath: pbPath,
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	const n = 12
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := range n {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := "case-" + string(rune('a'+i))
			body, _ := json.Marshal(map[string]any{
				"id":          id,
				"kind":        "failure",
				"detector_id": "compaction-amnesia",
				"title":       "Case " + id,
			})
			resp, err := http.Post(srv.URL+"/api/playbook/pin", "application/json", bytes.NewReader(body))
			if err != nil {
				errs <- err
				return
			}
			resp.Body.Close()
			if resp.StatusCode != 200 {
				errs <- http.ErrAbortHandler
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	store, err := playbook.Load(pbPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(store.Cases) != n {
		t.Fatalf("lost concurrent pins: expected %d cases, got %d", n, len(store.Cases))
	}
}

func TestCompactionCountAndExplicitCheckpointAgree(t *testing.T) {
	tr := &trace.Trace{
		ID: "comp-sync",
		Steps: []trace.Step{
			{Index: 0, Source: "assistant", InputTokens: 100000, ContextTokens: 100000},
			{Index: 1, Source: "checkpoint", IsCheckpoint: true, ContextTokens: 15000},
			{Index: 2, Source: "assistant", InputTokens: 10000, ContextTokens: 10000},
		},
	}
	rep := analyze.Analyze(tr)
	if rep.Metrics.CompactionCount != len(rep.Compactions) || rep.Metrics.CompactionCount == 0 {
		t.Fatalf("compaction count mismatch: count=%d len=%d", rep.Metrics.CompactionCount, len(rep.Compactions))
	}
	hasExplicit := false
	for _, c := range rep.Compactions {
		if c.Kind == "explicit" {
			hasExplicit = true
		}
	}
	if !hasExplicit {
		t.Fatalf("expected explicit compaction entry, got %+v", rep.Compactions)
	}
}

func TestDiscoverFailsForMissingExplicitDirectory(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "does-not-exist")
	if _, err := trace.Discover(trace.DiscoverOptions{Dir: missing}); err == nil {
		t.Fatal("expected error for missing explicit transcript directory")
	}
}

func TestAnalyzePaginationAndIncludeStep(t *testing.T) {
	dir := t.TempDir()
	tracesDir := filepath.Join(dir, "traces")
	if err := os.MkdirAll(tracesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for i := range 950 {
		b.WriteString(`{"role":"user","content":"step ` + strings.Repeat("x", 4) + `"}` + "\n")
		_ = i
	}
	if err := os.WriteFile(filepath.Join(tracesDir, "long.jsonl"), []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewHandler(Config{
		DiscoverOpts: trace.DiscoverOptions{Dir: tracesDir},
		PlaybookPath: filepath.Join(dir, "playbook.json"),
	})
	srv := httptest.NewServer(h)
	defer srv.Close()

	res, err := http.Get(srv.URL + "/api/analyze?id=long&include_step=900")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var payload struct {
		TotalSteps  int      `json:"total_steps"`
		LoadedSteps int      `json:"loaded_steps"`
		Steps       []uiStep `json:"steps"`
	}
	if err := json.NewDecoder(res.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.TotalSteps != 950 {
		t.Fatalf("expected total_steps=950, got %d", payload.TotalSteps)
	}
	found := false
	for _, s := range payload.Steps {
		if s.Index == 900 {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("include_step=900 did not return step 900 (loaded=%d)", payload.LoadedSteps)
	}
}
