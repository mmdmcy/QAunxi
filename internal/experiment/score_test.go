package experiment

import "testing"

func TestScoreMinimalEscalation(t *testing.T) {
	runs := []Run{
		{ID: "c1", Arm: "C", Clean: true, Built: true, Passed: 8, Judge: []int{2, 2, 1, 1}},
		{ID: "b1", Arm: "B", Clean: true, Built: true, Passed: 10, Judge: []int{2, 2, 2, 2}},
		{ID: "a1", Arm: "A", Clean: true, Built: true, Passed: 10, Judge: []int{2, 2, 2, 2}},
		{ID: "a2", Arm: "A", Clean: false, Built: true, Passed: 12, Judge: []int{2, 2, 2, 2}}, // leak ignored
	}
	res := Score(runs, 2.0)
	if res.Recommended != "B" {
		t.Fatalf("recommended = %q, want B (reason: %s)", res.Recommended, res.Reason)
	}
	for _, a := range res.Arms {
		if a.Arm == "A" && a.Leaks != 1 {
			t.Fatalf("expected 1 leak counted on arm A, got %d", a.Leaks)
		}
	}
}
