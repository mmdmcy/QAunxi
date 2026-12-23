package experiment

import (
	"fmt"
	"sort"
)

// Run represents one blinded trial evaluation for a prompt, model, or harness arm.
type Run struct {
	ID     string  `json:"id"`
	Arm    string  `json:"arm"`
	Clean  bool    `json:"clean"`
	Built  bool    `json:"built"`
	Passed int     `json:"passed"`
	Judge  []int   `json:"judge"`
	Cost   float64 `json:"cost,omitempty"`
}

// ArmSummary summarizes one experimental arm.
type ArmSummary struct {
	Arm          string  `json:"arm"`
	Runs         int     `json:"runs"`
	ValidRuns    int     `json:"valid_runs"`
	Leaks        int     `json:"leaks"`
	BuildFails   int     `json:"build_fails"`
	MedianPassed float64 `json:"median_passed"`
	MedianJudge  float64 `json:"median_judge"`
	MedianTotal  float64 `json:"median_total"`
	MedianCost   float64 `json:"median_cost,omitempty"`
}

// ScoreResult ranks all arms and recommends the smallest arm meeting the gain gate.
type ScoreResult struct {
	Arms        []ArmSummary `json:"arms"`
	Recommended string       `json:"recommended"`
	MinGain     float64      `json:"min_gain"`
	Reason      string       `json:"reason"`
}

// Score evaluates blinded trial runs and picks a winning arm using minGain (default 2.0).
// Preference order when tied or within minGain is C -> B -> A (minimal -> domain -> full).
func Score(runs []Run, minGain float64) ScoreResult {
	if minGain <= 0 {
		minGain = 2.0
	}
	byArm := map[string][]Run{}
	for _, r := range runs {
		byArm[r.Arm] = append(byArm[r.Arm], r)
	}
	var out ScoreResult
	out.MinGain = minGain
	for arm, list := range byArm {
		s := ArmSummary{Arm: arm, Runs: len(list)}
		var passed, judge, total, costs []float64
		for _, r := range list {
			if !r.Clean {
				s.Leaks++
				continue
			}
			s.ValidRuns++
			if !r.Built {
				s.BuildFails++
				passed = append(passed, 0)
				judge = append(judge, 0)
				total = append(total, 0)
				costs = append(costs, r.Cost)
				continue
			}
			jSum := 0.0
			for _, j := range r.Judge {
				jSum += float64(j)
			}
			passed = append(passed, float64(r.Passed))
			judge = append(judge, jSum)
			total = append(total, float64(r.Passed)+jSum)
			costs = append(costs, r.Cost)
		}
		s.MedianPassed = median(passed)
		s.MedianJudge = median(judge)
		s.MedianTotal = median(total)
		s.MedianCost = median(costs)
		out.Arms = append(out.Arms, s)
	}
	sort.Slice(out.Arms, func(i, j int) bool {
		return out.Arms[i].Arm < out.Arms[j].Arm
	})
	// Check minimal-first escalation order (C -> B -> A if present, else descending median_total).
	lookup := map[string]ArmSummary{}
	for _, a := range out.Arms {
		lookup[a.Arm] = a
	}
	if _, hasC := lookup["C"]; hasC {
		best := lookup["C"]
		reason := fmt.Sprintf("baseline C (median_total=%.1f)", best.MedianTotal)
		for _, cand := range []string{"B", "A"} {
			a, ok := lookup[cand]
			if !ok {
				continue
			}
			if a.MedianTotal >= best.MedianTotal+minGain {
				reason = fmt.Sprintf("%s beats %s by %.1f (>= %.1f min gain)", cand, best.Arm, a.MedianTotal-best.MedianTotal, minGain)
				best = a
			}
		}
		out.Recommended = best.Arm
		out.Reason = reason
		return out
	}
	if len(out.Arms) > 0 {
		best := out.Arms[0]
		for _, a := range out.Arms[1:] {
			if a.MedianTotal > best.MedianTotal {
				best = a
			}
		}
		out.Recommended = best.Arm
		out.Reason = fmt.Sprintf("highest median_total (%.1f)", best.MedianTotal)
	}
	return out
}

func median(xs []float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	cp := append([]float64(nil), xs...)
	sort.Float64s(cp)
	n := len(cp)
	if n%2 == 1 {
		return cp[n/2]
	}
	return (cp[n/2-1] + cp[n/2]) / 2
}
