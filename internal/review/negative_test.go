package review

import "testing"

func TestNegativeResults(t *testing.T) {
	for _, tc := range []struct {
		command, output string
		want            bool
	}{
		{"env -u GOROOT go test ./...", "--- PASS: TestRejectsWrongCheckout", true},
		{"go test ./...", "--- PASS: TestLocalReview/failed", true},
		{"npm test", "✔ warns for different package", true},
		{"go test ./...", "--- FAIL: TestRejectsWrongCheckout", false},
		{"go test ./...", "--- SKIP: TestRejectsWrongCheckout", false},
		{"go test ./...", "10 passed, 0 failed", false},
		{"go test ./...", "--- PASS: TestValidCheckout", false},
	} {
		if got := hasExercise([]Command{{Command: tc.command, OutputSample: tc.output}}, true); got != tc.want {
			t.Errorf("%q: got %v", tc.output, got)
		}
	}
}
