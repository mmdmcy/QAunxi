package playbook

import (
	"path/filepath"
	"testing"

	"qaunxi/internal/analyze"
)

func TestPinVerifyRemove(t *testing.T) {
	path := filepath.Join(t.TempDir(), "playbook.json")
	if _, err := Pin(path, Case{
		ID: "no-compact", Kind: "failure", DetectorID: "compaction-amnesia",
		MetricRule: "max_context_tokens<=200000", Title: "No compaction",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := Pin(path, Case{
		ID: "keep-think", Kind: "keeper", DetectorID: "disciplined-thinking-depth",
		Title: "Keep thinking coverage",
	}); err != nil {
		t.Fatal(err)
	}
	store, err := Load(path)
	if err != nil || len(store.Cases) != 2 {
		t.Fatalf("load failed: err=%v len=%d", err, len(store.Cases))
	}

	good := analyze.Report{
		SessionID: "good-1",
		Metrics:   analyze.Metrics{MaxContextTokens: 80000},
		Keepers:   []analyze.Finding{{ID: "disciplined-thinking-depth"}},
	}
	vg := Verify(store, []analyze.Report{good})
	if !vg.Clean || vg.Passed != 2 {
		t.Fatalf("expected clean pass on good session, got %+v", vg)
	}

	bad := analyze.Report{
		SessionID: "bad-1",
		Metrics:   analyze.Metrics{MaxContextTokens: 320000},
		Failures:  []analyze.Finding{{ID: "compaction-amnesia", Evidence: "1 compaction"}},
	}
	vb := Verify(store, []analyze.Report{bad})
	if vb.Clean || vb.Regressed != 1 || vb.Drifted != 1 {
		t.Fatalf("expected 1 regressed + 1 drifted on bad session, got %+v", vb)
	}

	_, removed, err := Remove(path, "no-compact")
	if err != nil || !removed {
		t.Fatalf("remove failed: err=%v removed=%v", err, removed)
	}
}
