// Command parity consumes synthetic inputs from the TypeScript test process.
package main

import (
	"encoding/json"
	"os"
	"qaunxi/internal/review"
)

func main() {
	var in struct {
		Kind    string
		Session review.Session
		Repo    review.Repo
	}
	if err := json.NewDecoder(os.Stdin).Decode(&in); err != nil {
		panic(err)
	}
	var findings []review.Finding
	var decisions []review.Decision
	switch in.Kind {
	case "repo":
		findings = review.RepoChecks(in.Repo)
	case "follow":
		findings = review.FollowThrough(in.Session, in.Repo)
	case "session":
		findings, decisions = review.Evaluate(in.Session, in.Repo)
	default:
		panic("unknown fixture")
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"findings": findings, "decisions": decisions}); err != nil {
		panic(err)
	}
}
