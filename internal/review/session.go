package review

// Evaluate is the common entry point for the CLI and the cross-engine fixture tests.
func Evaluate(s Session, r Repo) ([]Finding, []Decision) {
	if !s.SourceFound {
		f := finding(s.TargetID, "codex-session-not-found", "high", "Session evidence was not found", "No transcript matched the requested session.", "Check the agent, session ID and transcript directory.")
		f.Category = "system"
		findings, decisions := Verify(s, r)
		findings = append([]Finding{f}, findings...)
		findings = append(findings, Policy(s, r)...)
		return findings, decisions
	}
	findings, decisions := Verify(s, r)
	findings = append(findings, Policy(s, r)...)
	return append(findings, FollowThrough(s, r)...), decisions
}
