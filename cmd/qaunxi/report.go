package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"qaunxi/internal/review"
	"sort"
	"strings"
)

type identity struct {
	Agent     string      `json:"agent"`
	Meta      review.Meta `json:"sessionMeta"`
	Truncated bool        `json:"truncated"`
}
type result struct {
	Session      *identity         `json:"codexSessionEvidence,omitempty"`
	GitAvailable bool              `json:"gitAvailable"`
	Truncated    bool              `json:"repoTruncated"`
	Findings     []review.Finding  `json:"findings"`
	Verification []review.Decision `json:"verification,omitempty"`
}

func emit(t result, out string, profile string) (int, error) {
	levels := map[string]int{"critical": 0, "high": 1, "medium": 2, "low": 3, "info": 4}
	counts := map[string]int{}
	for level := range levels {
		counts[level] = 0
	}
	if t.Findings == nil {
		t.Findings = []review.Finding{}
	}
	sort.SliceStable(t.Findings, func(i, j int) bool { return levels[t.Findings[i].Severity] < levels[t.Findings[j].Severity] })
	for i := range t.Findings {
		f := &t.Findings[i]
		counts[f.Severity]++
		f.Detail = review.Redact(f.Detail)
		for j, line := range f.Evidence {
			f.Evidence[j] = review.Redact(line)
		}
	}
	code, status := 0, "pass"
	if counts["high"]+counts["critical"] > 0 {
		code, status = 1, "fail"
	} else if counts["medium"]+counts["low"] > 0 {
		status = "warn"
	}
	var md strings.Builder
	fmt.Fprintf(&md, "# QAunxi · %s\n", status)
	if t.Truncated || t.Session != nil && t.Session.Truncated {
		md.WriteString("\nEvidence was truncated.\n")
	}
	for _, f := range t.Findings {
		fmt.Fprintf(&md, "\n- [%s] %s\n  %s\n  %s\n", f.Severity, f.Title, f.Detail, f.Recommendation)
	}
	report := map[string]any{"engine": "go", "profile": profile, "summary": map[string]any{"status": status, "findingCounts": counts}, "targets": []result{t}}
	if out != "" {
		if err := os.MkdirAll(out, 0700); err != nil {
			return 2, err
		}
		dir, err := os.MkdirTemp(out, "run-")
		if err != nil {
			return 2, err
		}
		report["runId"] = filepath.Base(dir)
		raw, err := json.MarshalIndent(report, "", "  ")
		if err == nil {
			err = os.WriteFile(filepath.Join(dir, "report.md"), []byte(md.String()), 0600)
		}
		if err == nil {
			err = os.WriteFile(filepath.Join(dir, "report.json"), raw, 0600)
		}
		if err != nil {
			os.RemoveAll(dir)
			return 2, err
		}
		fmt.Fprintln(&md, "\nReport", dir)
	}
	_, err := fmt.Print(md.String())
	return code, err
}
