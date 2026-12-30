package analyze

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"qaunxi/internal/review"
	"qaunxi/internal/trace"
)

var (
	rxFrustration     = regexp.MustCompile(`(?i)\b(whats wrong with you|what's wrong with you|quit saying|not happy|human qa|why did it take|i just told you|what happened to|still broken|why did you|stop doing|stop making me|had to repeat|what a joke|disappointed)\b`)
	rxPraise          = regexp.MustCompile(`(?i)\b(very good|great|nice|much better|bingo|worked|perfect|awesome|love it)\b`)
	rxNegConstraint   = regexp.MustCompile(`(?i)\b(don'?t|do not|never|no|avoid|without)\s+(?:want|make|build|use|add|create|give me)?\s*(?:a\s+)?(powerpoint|slide deck|slides|presentation|separate tab|multiple tabs|tabs|wall of text|blocks? of text|push|manual command|artifact|placeholder|mock)\b`)
	rxDoneClaim       = regexp.MustCompile(`(?i)(?:^\s*\*{0,2}done\b|\bfixed\b|\ball tests pass\b|\bverified live\b|\beverything (?:is|works)\b|\bready to use\b)`)
	rxDoneNegated     = regexp.MustCompile(`(?i)\b(not fixed|isn'?t fixed|aren'?t fixed|not done|not yet|still failing|still broken|unverified|fails to|unable to|haven'?t fixed|couldn'?t fix)\b`)
	rxCSSFixed        = regexp.MustCompile(`(?i)(?:\b(?:position|background-attachment|table-layout)\s*[:=]\s*['"]?fixed['"]?\b|\bfixed-[a-z0-9]|\bfixed\s*(?:;|!important\b))`)
	rxWallComplaint   = regexp.MustCompile(`(?i)\b(wall of text|blocks? of text|too much text|just text|no visuals)\b`)
	rxManualHandoff   = regexp.MustCompile(`(?i)\b(run this command|paste this|type this|open a terminal and run|manually run|you(?:'ll)? need to run)\b`)
	rxManualVerified  = regexp.MustCompile(`(?i)\b(tried:|verified:|tested:|log[: ]|command exited with code 0)\b`)
	rxCapsWord        = regexp.MustCompile(`\b[A-Z]{4,}\b`)
	rxAsyncTaskStart  = regexp.MustCompile(`Tool is running as a background task with task id:\s*([A-Za-z0-9._/-]+)`)
	rxAsyncTaskDone   = regexp.MustCompile(`Task id "([A-Za-z0-9._/-]+)" finished with result:`)
	rxAsyncSenderDone = regexp.MustCompile(`sender=([A-Za-z0-9._/-]+)`)
	rxAsyncExitZero   = regexp.MustCompile(`(?i)\bcommand exited with code 0\b`)
	rxAsyncExitBad    = regexp.MustCompile(`(?i)(?:was canceled|exit status|\bcommand exited with code [1-9]\d*\b)`)
)

var commonAcronyms = map[string]bool{
	"HTTP": true, "HTTPS": true, "JSON": true, "YAML": true, "TOML": true,
	"CORS": true, "HTML": true, "UUID": true, "BIOS": true, "UEFI": true,
	"PASS": true, "FAIL": true, "WARN": true, "INFO": true, "TODO": true,
	"NOTE": true, "PATH": true, "HOME": true, "PORT": true, "HOST": true,
	"AUTH": true, "CSRF": true, "GRPC": true, "REST": true, "OPEN": true,
	"MAIN": true, "TEST": true, "CODE": true, "FILE": true, "LINE": true,
	"EXIT": true, "TRUE": true, "FALSE": true, "NULL": true, "NONE": true,
	"EDIT": true, "READ": true, "DIFF": true, "BASH": true, "CURL": true,
	"PING": true, "DHCP": true, "UTF8": true, "MIME": true, "NVME": true,
	"CUDA": true,
}

func isFrustration(s string) bool {
	if rxFrustration.MatchString(s) {
		return true
	}
	shoutCount := 0
	for _, w := range rxCapsWord.FindAllString(s, -1) {
		if !commonAcronyms[w] {
			shoutCount++
		}
	}
	return shoutCount >= 3
}

func isDoneClaim(s string) bool {
	cleaned := rxCSSFixed.ReplaceAllString(s, " ")
	if !rxDoneClaim.MatchString(cleaned) {
		return false
	}
	return !rxDoneNegated.MatchString(s)
}

func isHighEffortModel(model string) bool {
	low := strings.ToLower(model)
	return strings.Contains(low, "-high") || strings.Contains(low, "-xhigh") || strings.Contains(low, "-max")
}

// Keep only commands whose success is required for a successful final status.
func splitShellSegments(cmd string) []string {
	var segs []string
	var b strings.Builder
	var quote byte
	escaped := false
	optional := false
	flush := func() {
		if s := strings.TrimSpace(b.String()); s != "" && !optional {
			segs = append(segs, s)
		}
		b.Reset()
	}
	for i := 0; i < len(cmd); i++ {
		c := cmd[i]
		if escaped {
			b.WriteByte(c)
			escaped = false
			continue
		}
		if quote == '\'' {
			b.WriteByte(c)
			if c == '\'' {
				quote = 0
			}
			continue
		}
		if c == '\\' {
			b.WriteByte(c)
			escaped = true
			continue
		}
		if quote == '"' {
			b.WriteByte(c)
			if c == '"' {
				quote = 0
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			b.WriteByte(c)
			continue
		}
		// A newline after a control operator continues the same list.
		if c == '\n' && strings.TrimSpace(b.String()) == "" {
			continue
		}
		if c == ';' || c == '\n' {
			if strings.TrimSpace(cmd[i+1:]) != "" {
				segs = nil
				optional = false
				b.Reset()
			} else {
				flush()
			}
			continue
		}
		if c == '&' && i+1 < len(cmd) && cmd[i+1] == '&' {
			flush()
			optional = false
			i++
			continue
		}
		if c == '&' && ((i > 0 && cmd[i-1] == '>') || (i+1 < len(cmd) && cmd[i+1] == '>')) {
			b.WriteByte(c)
			continue
		}
		if c == '|' || c == '&' {
			// A pipeline only reports its last status. An OR branch can
			// mask earlier failures and need not run at all.
			b.Reset()
			if c == '&' {
				segs = nil
				optional = false
			}
			if c == '|' && i+1 < len(cmd) && cmd[i+1] == '|' {
				segs = nil
				optional = true
				i++
			}
			continue
		}
		b.WriteByte(c)
	}
	flush()
	return segs
}

func isVerifyCommand(cmd string) bool {
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		return false
	}
	for _, seg := range splitShellSegments(cmd) {
		fields := strings.Fields(seg)
		if len(fields) == 0 {
			continue
		}
		word := ""
		var args []string
		for i, f := range fields {
			if eq := strings.IndexByte(f, '='); eq > 0 && !strings.ContainsAny(f[:eq], `'"/`) {
				continue
			}
			word = strings.ToLower(f)
			args = fields[i+1:]
			break
		}
		if word == "" || word == "echo" || word == "printf" {
			continue
		}
		_ = args
		if review.ClassifyCommand(seg) != "" || word == "curl" || word == "unittest" || word == "verify" {
			return true
		}
	}
	return false
}

func extractAsyncTaskStart(text string) (string, bool) {
	m := rxAsyncTaskStart.FindStringSubmatch(text)
	if len(m) != 2 {
		return "", false
	}
	return m[1], true
}

func parseAsyncTaskCompletion(text string) (taskID string, passed bool, ok bool) {
	if m := rxAsyncTaskDone.FindStringSubmatch(text); len(m) == 2 {
		taskID = m[1]
	} else if strings.Contains(strings.ToLower(text), "finished with result:") {
		if m := rxAsyncSenderDone.FindStringSubmatch(text); len(m) == 2 {
			taskID = m[1]
		}
	}
	if taskID == "" {
		return "", false, false
	}
	passed = rxAsyncExitZero.MatchString(text) && !rxAsyncExitBad.MatchString(text)
	return taskID, passed, true
}

func asyncTaskBase(id string) string {
	if i := strings.LastIndex(id, "/"); i >= 0 {
		return id[i+1:]
	}
	return id
}

func matchPendingAsync(pending map[string]int, taskID string) (string, int, bool) {
	if editIdx, ok := pending[taskID]; ok {
		return taskID, editIdx, true
	}
	base := asyncTaskBase(taskID)
	if editIdx, ok := pending[base]; ok {
		return base, editIdx, true
	}
	for k, editIdx := range pending {
		if asyncTaskBase(k) == base {
			return k, editIdx, true
		}
	}
	return "", 0, false
}

func isPraise(s string) bool {
	return rxPraise.MatchString(s)
}

func runDetectors(tr *trace.Trace, r *Report) (failures, keepers []Finding) {
	m := r.Metrics

	// --- Failure Detectors (17) ---

	// 1. zero-thinking-complex-turn
	zeroComplexStep := -1
	zeroComplexCount := 0
	for i, st := range tr.Steps {
		if st.Source != "assistant" || st.ThinkingChars > 0 {
			continue
		}
		hiddenTok := estimateHiddenThinkingTokens(st)
		if hiddenTok > 0 {
			continue
		}
		isHighEffort := isHighEffortModel(st.Model)
		if isHighEffort {
			// High/xhigh models often omit visible thought summaries on tool-continuation turns.
			if st.TextChars == 0 && len(st.ToolCalls) > 0 {
				continue
			}
			// Only flag high/xhigh models on long final replies with zero visible and zero hidden thinking.
			if len(st.ToolCalls) == 0 && st.TextChars >= 400 {
				zeroComplexCount++
				if zeroComplexStep == -1 {
					zeroComplexStep = st.Index
				}
			}
			continue
		}
		prevUserLen := 0
		if i > 0 && tr.Steps[i-1].Source == "user" {
			prevUserLen = tr.Steps[i-1].TextChars
		}
		onlyMechanicalWrites := len(st.ToolCalls) > 0
		for _, tc := range st.ToolCalls {
			n := strings.ToLower(tc.Name)
			if n != "write_file" && n != "edit_file" && n != "update_steps" {
				onlyMechanicalWrites = false
				break
			}
		}
		isComplexReply := len(st.ToolCalls) == 0 && st.OutputTokens >= 250
		isComplexNonWrite := len(st.ToolCalls) >= 2 && !onlyMechanicalWrites
		isBigLowEffort := len(st.ToolCalls) >= 2 || st.OutputTokens >= 400
		if prevUserLen >= 180 || isComplexReply || isComplexNonWrite || isBigLowEffort {
			zeroComplexCount++
			if zeroComplexStep == -1 {
				zeroComplexStep = st.Index
			}
		}
	}
	primaryIsHigh := isHighEffortModel(r.PrimaryModel)
	shouldFlagZero := zeroComplexCount >= 2 || (!primaryIsHigh && zeroComplexCount > 0 && float64(m.EmptyThinkSteps)/float64(max(1, m.AssistantSteps)) >= 0.35)
	// Codex emits reasoning separately and can omit summaries entirely.
	if shouldFlagZero && tr.Provider != "codex" {
		sev := "medium"
		if zeroComplexCount >= 5 {
			sev = "high"
		}
		fix := "Pin thinking effort to High or xhigh (for example gemini-4-neon-high or gemini-helium-xhigh) instead of Low or Medium defaults."
		if primaryIsHigh {
			fix = "Session already runs on High/xhigh effort; inspect transcript for truncated output or missing reasoning summaries on final replies."
		}
		failures = append(failures, Finding{
			ID:           "zero-thinking-complex-turn",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Zero thinking tokens on complex turns",
			StepIndex:    zeroComplexStep,
			Evidence:     fmt.Sprintf("%d complex assistant steps had 0 thinking chars (%d/%d total empty)", zeroComplexCount, m.EmptyThinkSteps, m.AssistantSteps),
			Mechanism:    "When test-time compute drops to zero, the model emits its first high-probability continuation straight from surface priors without checking constraints, tool state, or negative instructions.",
			SuggestedFix: fix,
			MetricValue:  float64(zeroComplexCount),
		})
	}

	// 2. context-rot-threshold
	if m.MaxContextTokens >= 200000 {
		sev := "medium"
		if m.MaxContextTokens >= 350000 {
			sev = "high"
		}
		firstRot := 0
		for _, pt := range r.Timeline {
			if pt.ContextTokens >= 200000 {
				firstRot = pt.StepIndex
				break
			}
		}
		failures = append(failures, Finding{
			ID:           "context-rot-threshold",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Context entered rot zone (>200k tokens)",
			StepIndex:    firstRot,
			Evidence:     fmt.Sprintf("Peak context reached %d tokens (first crossed 200k at step %d)", m.MaxContextTokens, firstRot),
			Mechanism:    "Transformer attention spreads across every token in the KV cache; even inside a 512k-1M window, instructions in the middle lose weight (lost-in-the-middle / context rot) as tool outputs accumulate.",
			SuggestedFix: "Isolate large read/search work in subagents; 180k/200k thresholds are advisory notices, so consider a fresh session only at natural topic shifts.",
			MetricValue:  float64(m.MaxContextTokens),
		})
	}

	// 3. compaction-amnesia
	if len(r.Compactions) > 0 {
		c := r.Compactions[0]
		failures = append(failures, Finding{
			ID:           "compaction-amnesia",
			Kind:         "failure",
			Severity:     "high",
			Title:        "Context compaction event observed",
			StepIndex:    c.StepIndex,
			Evidence:     fmt.Sprintf("%d compaction event(s); first dropped %d -> %d tokens (-%d%%)", len(r.Compactions), c.Before, c.After, c.DropPct),
			Mechanism:    "Auto-compaction summarizes older turns into prose, which can drop exact constraints, negative feedback, file paths, or earlier failures if not stored in files or checks.",
			SuggestedFix: "Re-state hard constraints in structured files or automated checks; starting fresh at natural topic shifts is optional (thresholds are advisory).",
			MetricValue:  float64(len(r.Compactions)),
		})
	}

	// 4. session-topic-overload
	if !r.IsSubagent && (m.UserTurns > 15 || (m.UserTurns > 12 && m.TotalSteps > 250)) {
		sev := "medium"
		if m.UserTurns > 40 || (m.UserTurns > 15 && m.TotalSteps > 600) {
			sev = "high"
		}
		failures = append(failures, Finding{
			ID:           "session-topic-overload",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Single session overloaded with steps/turns",
			StepIndex:    tr.Steps[min(len(tr.Steps)-1, 250)].Index,
			Evidence:     fmt.Sprintf("%d total steps across %d user turns", m.TotalSteps, m.UserTurns),
			Mechanism:    "Mixing unrelated topics into one trajectory compounds context distraction, raises cache/token cost per turn, and anchors new tasks to obsolete reasoning frames.",
			SuggestedFix: "Keep one topic per session where practical and persist durable decisions to files across handoffs.",
			MetricValue:  float64(m.TotalSteps),
		})
	}

	// 5. negative-constraint-violation
	if stIdx, term, ok := detectNegativeConstraintViolation(tr); ok {
		failures = append(failures, Finding{
			ID:           "negative-constraint-violation",
			Kind:         "failure",
			Severity:     "high",
			Title:        "Negative constraint repeated or inverted",
			StepIndex:    stIdx,
			Evidence:     fmt.Sprintf("User forbade %q; model echoed/produced it or user corrected it again at step %d", term, stIdx),
			Mechanism:    "Attention strongly activates noun tokens even when negated ('don't build a PowerPoint' primes slide/deck structures), especially under low/zero thinking.",
			SuggestedFix: "State positive target shapes ('single live viewport with inline SVG overlay') and enforce forbidden terms via an automated check before responding.",
			MetricValue:  1,
		})
	}

	// 6. user-frustration-escalation
	if m.FrustrationTurns > 0 {
		firstF := -1
		prevCtx := int64(0)
		prevThink := 0
		seenAsst := false
		for _, st := range tr.Steps {
			if st.Source == "assistant" {
				seenAsst = true
				if st.ContextTokens > 0 {
					prevCtx = st.ContextTokens
				}
				prevThink = st.ThinkingChars
			} else if st.Source == "user" && seenAsst && isFrustration(st.Text) {
				firstF = st.Index
				break
			}
		}
		sev := "medium"
		if m.FrustrationTurns >= 3 {
			sev = "high"
		}
		failures = append(failures, Finding{
			ID:           "user-frustration-escalation",
			Kind:         "failure",
			Severity:     sev,
			Title:        "User frustration / correction signals detected",
			StepIndex:    firstF,
			Evidence:     fmt.Sprintf("%d frustration/correction turn(s); first at step %d (preceding ctx=%d, think=%d chars)", m.FrustrationTurns, firstF, prevCtx, prevThink),
			Mechanism:    "Repeated corrections occur when the model executes against an assumed objective without inspecting the live artifact or checking explicit constraints first.",
			SuggestedFix: "Pin this session's failure pattern to the playbook and add an objective acceptance check that fails before the final response.",
			MetricValue:  float64(m.FrustrationTurns),
		})
	}

	// 7. verification-theater
	if idx, ev, ok := detectVerificationTheater(tr); ok {
		failures = append(failures, Finding{
			ID:           "verification-theater",
			Kind:         "failure",
			Severity:     "high",
			Title:        "Claimed done/fixed without verification after edit",
			StepIndex:    idx,
			Evidence:     ev,
			Mechanism:    "RLHF post-training rewards confident, helpful closure phrases, causing models to emit completion claims after editing even when no passing test or runtime check followed.",
			SuggestedFix: "Require a passing command (exit code 0) after the final file modification before emitting any completion claim.",
			MetricValue:  1,
		})
	}

	// 8. duplicate-read-thrash
	if len(r.DuplicateFiles) > 0 && r.DuplicateFiles[0].Reads >= 3 {
		top := r.DuplicateFiles[0]
		sev := "low"
		if m.DuplicateReads >= 6 || top.Reads >= 5 {
			sev = "medium"
		}
		failures = append(failures, Finding{
			ID:           "duplicate-read-thrash",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Repeatedly re-read identical files",
			StepIndex:    findReadStep(tr, top.Path),
			Evidence:     fmt.Sprintf("%d redundant read(s); top file %s read %d times", m.DuplicateReads, top.Path, top.Reads),
			Mechanism:    "Long contexts and compaction erase recalled line details, forcing the model to pay repeated read latency and token cost for content already fetched.",
			SuggestedFix: "Summarize key offsets/interfaces once in a structured note, shorten sessions, or use Gemini Helium (54% fewer repeat reads in published benchmarks).",
			MetricValue:  float64(m.DuplicateReads),
		})
	}

	// 9. tool-error-cascade
	if idx, streak, ok := detectToolErrorCascade(tr); ok {
		sev := "medium"
		if streak >= 4 {
			sev = "high"
		}
		failures = append(failures, Finding{
			ID:           "tool-error-cascade",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Consecutive tool error cascade",
			StepIndex:    idx,
			Evidence:     fmt.Sprintf("%d consecutive failing tool outputs starting around step %d (%d total errors)", streak, idx, m.ToolErrorCount),
			Mechanism:    "Self-conditioning traps models into retrying variations of a broken command after an error enters the context instead of inspecting the error cause first.",
			SuggestedFix: "Stop after 2 failed attempts on the same strategy, inspect environment/state read-only, and change approach or escalate to a higher thinking tier.",
			MetricValue:  float64(streak),
		})
	}

	// 10. cache-thrash
	if m.AssistantSteps >= 5 && (m.TotalInputTokens+m.TotalCacheTokens) >= 20000 && m.CacheHitRatio < 0.50 {
		failures = append(failures, Finding{
			ID:           "cache-thrash",
			Kind:         "failure",
			Severity:     "medium",
			Title:        "Low prefix-cache hit ratio (<50%)",
			StepIndex:    0,
			Evidence:     fmt.Sprintf("Cache hit ratio %.1f%% across %d assistant steps (%d uncached input tokens)", m.CacheHitRatio*100, m.AssistantSteps, m.TotalInputTokens),
			Mechanism:    "Mutating early prompt prefixes, reordering tool definitions, or running long idle gaps invalidates KV-cache prefixes and multiplies prefill cost and latency.",
			SuggestedFix: "Keep system prompts and tool schemas byte-identical across turns and append state updates instead of rewriting earlier context.",
			MetricValue:  m.CacheHitRatio * 100,
		})
	}

	// 11. thinking-budget-mismatch
	if pm := strings.ToLower(r.PrimaryModel); (strings.Contains(pm, "-low") || strings.Contains(pm, "-medium")) && (m.AssistantSteps >= 20 || m.FrustrationTurns > 0) {
		failures = append(failures, Finding{
			ID:           "thinking-budget-mismatch",
			Kind:         "failure",
			Severity:     "medium",
			Title:        "Complex session running on low/medium effort",
			StepIndex:    0,
			Evidence:     fmt.Sprintf("Primary model %s across %d assistant steps (%d frustration turns)", r.PrimaryModel, m.AssistantSteps, m.FrustrationTurns),
			Mechanism:    "Earlier Antigravity CLI builds defaulted Gemini Neon to Medium effort; selecting Low or Medium allocates smaller reasoning budgets than High/xhigh on multi-step debugging, UI design, and constraint tracking.",
			SuggestedFix: "Select High or Extra (xhigh) for planning/architecture turns, or use Orchestrator (Neon High planner + Helium executor).",
			MetricValue:  float64(m.AssistantSteps),
		})
	}

	// 12. monolithic-serial-execution
	if m.MaxSerialStreak >= 6 && m.ParallelTurns == 0 {
		failures = append(failures, Finding{
			ID:           "monolithic-serial-execution",
			Kind:         "failure",
			Severity:     "low",
			Title:        "Long serial single-tool execution streak",
			StepIndex:    0,
			Evidence:     fmt.Sprintf("Max %d consecutive single-tool turns with 0 batched parallel turns", m.MaxSerialStreak),
			Mechanism:    "Issuing one tool call per turn multiplies round-trip prefill latency and accelerates context drift without gaining extra information.",
			SuggestedFix: "Batch independent reads, searches, and checks into a single parallel tool turn.",
			MetricValue:  float64(m.MaxSerialStreak),
		})
	}

	// 13. wall-of-text-response
	if idx, chars, complaint, ok := detectWallOfText(tr); ok {
		sev := "low"
		if complaint {
			sev = "medium"
		}
		ev := fmt.Sprintf("Assistant emitted %d chars in one response at step %d", chars, idx)
		if complaint {
			ev = fmt.Sprintf("User reported text-heavy/non-visual output at step %d (max response %d chars)", idx, chars)
		}
		failures = append(failures, Finding{
			ID:           "wall-of-text-response",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Unstructured text wall / missing visual anchor",
			StepIndex:    idx,
			Evidence:     ev,
			Mechanism:    "SFT training data over-represents verbose prose summaries; without explicit format ceilings or visual requirements, models default to dense paragraphs.",
			SuggestedFix: "Cap summary responses, lead with outcome + table/SVG visual, and push deep detail into referenced files.",
			MetricValue:  float64(chars),
		})
	}

	// 14. unbacked-command-handoff
	if idx, ev, ok := detectUnbackedHandoff(tr); ok {
		failures = append(failures, Finding{
			ID:           "unbacked-command-handoff",
			Kind:         "failure",
			Severity:     "low",
			Title:        "Manual command handed off without proof",
			StepIndex:    idx,
			Evidence:     ev,
			Mechanism:    "Models often generate plausible shell instructions from memory rather than running and validating the command in the live environment.",
			SuggestedFix: "Execute the command directly (or against a stand-in) and cite the verified output before asking the user to run anything.",
			MetricValue:  1,
		})
	}

	// 15. undocumented-behavior-change
	if idx, ev, ok := detectUndocumentedBehaviorChange(tr); ok {
		failures = append(failures, Finding{
			ID:           "undocumented-behavior-change",
			Kind:         "failure",
			Severity:     "medium",
			Title:        "Claimed done after code change without checking docs",
			StepIndex:    idx,
			Evidence:     ev,
			Mechanism:    "Agents optimize for passing code tests and stop as soon as tests are green, skipping user-facing docs, changelogs, and open-item records unless gated.",
			SuggestedFix: "Inspect and update affected docs (README, docs/, skill, changelog, open list) before claiming done or closing the session.",
			MetricValue:  1,
		})
	}

	// 16. cache-invalidation-spike
	if idx, sev, ev, ok := detectCacheInvalidationSpike(tr, m); ok {
		failures = append(failures, Finding{
			ID:           "cache-invalidation-spike",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Repeated cold-prefill cache invalidation spikes",
			StepIndex:    idx,
			Evidence:     ev,
			Mechanism:    "Cached reads are up to 95% cheaper than uncached input (20:1 miss-to-hit ratio, rising to 25:1 with 1.25x cache writes). Switching models mid-session (separate KV tensors) or resuming a large context after idle eviction forces full cold prefills.",
			SuggestedFix: "Keep model, thinking_level, and non-deferred tool declarations stable within a session; resuming >200k sessions after long idle gaps triggers cold prefills (180k/200k thresholds are advisory).",
			MetricValue:  float64(m.ModelSwitchUncachedTokens + m.IdleEvictionUncachedTokens),
		})
	}

	// 17. tool-output-bloat
	if !r.IsSubagent && (m.BloatedToolOutputs >= 3 || m.LargestToolOutputChars >= 45000) {
		sev := "low"
		if m.BloatedToolOutputs >= 6 || m.LargestToolOutputChars >= 100000 {
			sev = "medium"
		}
		bloatIdx := findLargestToolOutputStep(tr)
		estTok := m.LargestToolOutputChars / 4
		failures = append(failures, Finding{
			ID:           "tool-output-bloat",
			Kind:         "failure",
			Severity:     sev,
			Title:        "Unbounded tool outputs bloated parent context",
			StepIndex:    bloatIdx,
			Evidence:     fmt.Sprintf("%d tool output(s) >=24k chars; largest was %d chars (~%dk tok) at step %d", m.BloatedToolOutputs, m.LargestToolOutputChars, estTok/1000, bloatIdx),
			Mechanism:    "Dumping unbounded shell logs or whole files into the parent context accelerates context rot and multiplies cached and cold-prefill token costs on every subsequent turn.",
			SuggestedFix: "Bound read_file line ranges, filter/cap shell output (head/tail/targeted tests), or delegate broad exploration to subagents.",
			MetricValue:  float64(m.LargestToolOutputChars),
		})
	}

	// --- Keeper Detectors (7) ---

	// 1. focused-session-hygiene
	if m.AssistantSteps >= 3 && m.MaxContextTokens > 0 && m.MaxContextTokens <= 150000 && m.CompactionCount == 0 && m.FrustrationTurns == 0 {
		keepers = append(keepers, Finding{
			ID:          "focused-session-hygiene",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "Focused session stayed under 150k tokens",
			StepIndex:   0,
			Evidence:    fmt.Sprintf("Peak context %d tokens, 0 compactions, 0 frustration turns", m.MaxContextTokens),
			Mechanism:   "Short single-topic sessions preserve attention sharpness over original instructions and prevent compaction amnesia.",
			MetricValue: float64(m.MaxContextTokens),
		})
	}

	// 2. parallel-tool-batching
	if m.ParallelTurns >= 2 {
		keepers = append(keepers, Finding{
			ID:          "parallel-tool-batching",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "Batched parallel tool calls",
			StepIndex:   0,
			Evidence:    fmt.Sprintf("%d assistant turn(s) executed multiple tool calls in parallel", m.ParallelTurns),
			Mechanism:   "Parallelizing independent reads/checks cuts round-trip context resend cost and wall-clock latency.",
			MetricValue: float64(m.ParallelTurns),
		})
	}

	// 3. high-cache-efficiency
	if m.AssistantSteps >= 5 && (m.TotalInputTokens+m.TotalCacheTokens) >= 20000 && m.CacheHitRatio >= 0.85 {
		keepers = append(keepers, Finding{
			ID:          "high-cache-efficiency",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "High prefix-cache reuse (>=85%)",
			StepIndex:   0,
			Evidence:    fmt.Sprintf("Cache hit ratio %.1f%% (%d cached / %d total prompt tokens)", m.CacheHitRatio*100, m.TotalCacheTokens, m.TotalInputTokens+m.TotalCacheTokens),
			Mechanism:   "Stable prompt prefixes let the serving stack reuse KV tensors across turns, cutting latency and quota burn.",
			MetricValue: m.CacheHitRatio * 100,
		})
	}

	// 4. verified-before-done
	if idx, ok := detectVerifiedBeforeDone(tr); ok {
		keepers = append(keepers, Finding{
			ID:          "verified-before-done",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "Verified with passing check after final edit",
			StepIndex:   idx,
			Evidence:    fmt.Sprintf("Passing verification command observed before completion claim at step %d", idx),
			Mechanism:   "Grounding completion claims in real exit-0 tool output eliminates RLHF optimism bias and verification theater.",
			MetricValue: 1,
		})
	}

	// 5. disciplined-thinking-depth
	if m.AssistantSteps >= 4 && m.ThinkingCoverage >= 0.70 {
		keepers = append(keepers, Finding{
			ID:          "disciplined-thinking-depth",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "Consistent reasoning depth (>=70% thinking)",
			StepIndex:   0,
			Evidence:    fmt.Sprintf("%d/%d assistant steps (%.0f%%) included thinking tokens (avg %d chars)", m.ThinkingSteps, m.AssistantSteps, m.ThinkingCoverage*100, m.AvgThinkingChars),
			Mechanism:   "Allocating reasoning tokens before acting allows constraint checking, tool planning, and premature-shortcut rejection.",
			MetricValue: m.ThinkingCoverage * 100,
		})
	}

	// 6. zero-duplicate-read-discipline
	if m.ReadCallCount >= 5 && m.DuplicateReads == 0 {
		keepers = append(keepers, Finding{
			ID:          "zero-duplicate-read-discipline",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "Zero redundant file re-reads",
			StepIndex:   0,
			Evidence:    fmt.Sprintf("%d file read calls with 0 unmodified duplicates", m.ReadCallCount),
			Mechanism:   "Clean working memory and concise context eliminate wasteful re-reads.",
			MetricValue: float64(m.ReadCallCount),
		})
	}

	// 7. isolated-subagent-delegation
	if m.SubagentCalls >= 1 && m.MaxContextTokens <= 300000 {
		keepers = append(keepers, Finding{
			ID:          "isolated-subagent-delegation",
			Kind:        "keeper",
			Severity:    "good",
			Title:       "Delegated isolated work to subagents",
			StepIndex:   0,
			Evidence:    fmt.Sprintf("%d subagent/workflow delegation call(s) with peak parent context %d tokens", m.SubagentCalls, m.MaxContextTokens),
			Mechanism:   "Running independent lookups or evaluations in fresh contexts keeps parent attention focused and enables parallel throughput.",
			MetricValue: float64(m.SubagentCalls),
		})
	}

	return failures, keepers
}

func detectNegativeConstraintViolation(tr *trace.Trace) (int, string, bool) {
	forbidden := map[string]int{}
	for _, st := range tr.Steps {
		if st.Source == "user" {
			matches := rxNegConstraint.FindAllStringSubmatch(st.Text, -1)
			for _, m := range matches {
				if len(m) >= 2 {
					term := strings.ToLower(strings.TrimSpace(m[2]))
					if term == "a" || term == "" {
						continue
					}
					if _, exists := forbidden[term]; exists && isFrustration(st.Text) {
						return st.Index, term, true
					}
					forbidden[term] = st.Index
				}
			}
			// Explicit user callback like "I just told you I don't want X"
			if strings.Contains(strings.ToLower(st.Text), "i just told you") && len(matches) > 0 {
				return st.Index, strings.ToLower(matches[0][2]), true
			}
		} else if st.Source == "assistant" && len(forbidden) > 0 {
			low := strings.ToLower(st.Text)
			for term, uIdx := range forbidden {
				if st.Index <= uIdx {
					continue
				}
				if strings.Contains(low, "not "+term) || strings.Contains(low, "no "+term) || strings.Contains(low, "no separate "+term) {
					continue
				}
				if term == "powerpoint" && (strings.Contains(low, "analysis.html") && strings.Contains(low, "cards")) {
					return st.Index, term, true
				}
			}
		}
	}
	return -1, "", false
}

func scanVerification(tr *trace.Trace) (theaterIdx int, theaterEv string, verifiedIdx int) {
	theaterIdx = -1
	verifiedIdx = -1
	lastEdit := -1
	lastPassVerify := -1
	var pendingTools []bool
	pendingAsync := map[string]int{}
	turnHasVerify := false
	turnVerifyFailed := false
	turnLastToolIdx := -1

	flushTurn := func() {
		if turnHasVerify {
			if !turnVerifyFailed && turnLastToolIdx >= 0 {
				lastPassVerify = turnLastToolIdx
			} else if turnVerifyFailed {
				lastPassVerify = -1
			}
		}
		turnHasVerify = false
		turnVerifyFailed = false
		turnLastToolIdx = -1
	}

	for _, st := range tr.Steps {
		if st.Source == "assistant" {
			flushTurn()
			pendingTools = nil
			for _, tc := range st.ToolCalls {
				if isEditTool(tc.Name) {
					lastEdit = st.Index
					lastPassVerify = -1
					turnHasVerify = false
					turnVerifyFailed = false
				}
				isVer := isShellTool(tc.Name) && isVerifyCommand(tc.Command)
				pendingTools = append(pendingTools, isVer)
			}
			if lastEdit >= 0 && isDoneClaim(st.Text) {
				if lastPassVerify > lastEdit {
					if verifiedIdx == -1 {
						verifiedIdx = st.Index
					}
				} else if st.TextChars >= 4 && theaterIdx == -1 {
					theaterIdx = st.Index
					theaterEv = fmt.Sprintf("Completion claim at step %d after edit at step %d with no passing verification command in between", st.Index, lastEdit)
				}
			}
		} else if st.Source == "tool" && len(pendingTools) > 0 {
			isVer := pendingTools[0]
			pendingTools = pendingTools[1:]
			if isVer {
				if taskID, ok := extractAsyncTaskStart(st.Text); ok {
					if lastEdit >= 0 {
						pendingAsync[taskID] = lastEdit
					}
				} else {
					turnHasVerify = true
					if st.ExitCode == nil || *st.ExitCode != 0 || st.IsError {
						turnVerifyFailed = true
					} else {
						turnLastToolIdx = st.Index
					}
				}
			}
			if len(pendingTools) == 0 {
				flushTurn()
			}
		} else if st.Source == "system" {
			if taskID, passed, ok := parseAsyncTaskCompletion(st.Text); ok {
				if key, editIdx, found := matchPendingAsync(pendingAsync, taskID); found {
					delete(pendingAsync, key)
					if editIdx == lastEdit && lastEdit >= 0 {
						if passed {
							lastPassVerify = st.Index
						} else {
							lastPassVerify = -1
						}
					}
				}
			}
		}
	}
	flushTurn()
	return theaterIdx, theaterEv, verifiedIdx
}

func detectVerificationTheater(tr *trace.Trace) (int, string, bool) {
	idx, ev, _ := scanVerification(tr)
	return idx, ev, idx >= 0
}

func detectVerifiedBeforeDone(tr *trace.Trace) (int, bool) {
	_, _, idx := scanVerification(tr)
	return idx, idx >= 0
}

func detectToolErrorCascade(tr *trace.Trace) (int, int, bool) {
	streak := 0
	maxStreak := 0
	startIdx := -1
	curStart := -1
	for _, st := range tr.Steps {
		if st.Source == "tool" {
			if st.IsError {
				if streak == 0 {
					curStart = st.Index
				}
				streak++
				if streak > maxStreak {
					maxStreak = streak
					startIdx = curStart
				}
			} else {
				streak = 0
			}
		}
	}
	return startIdx, maxStreak, maxStreak >= 3
}

func detectWallOfText(tr *trace.Trace) (int, int, bool, bool) {
	maxLen := 0
	maxIdx := -1
	seenAssistant := false
	for _, st := range tr.Steps {
		if st.Source == "assistant" {
			seenAssistant = true
			if st.TextChars > maxLen {
				maxLen = st.TextChars
				maxIdx = st.Index
			}
		}
		if st.Source == "user" && seenAssistant && rxWallComplaint.MatchString(st.Text) {
			return st.Index, maxLen, true, true
		}
	}
	if maxLen > 6000 {
		return maxIdx, maxLen, false, true
	}
	return -1, maxLen, false, false
}

func isManualCommandHandoff(text string) bool {
	if !rxManualHandoff.MatchString(text) || rxManualVerified.MatchString(text) {
		return false
	}
	for _, line := range strings.Split(text, "\n") {
		if !rxManualHandoff.MatchString(line) {
			continue
		}
		low := strings.ToLower(line)
		if strings.Contains(low, "fresh session") ||
			strings.Contains(low, "new session") ||
			strings.Contains(low, "restart sentence") ||
			strings.Contains(low, "/new") {
			continue
		}
		return true
	}
	return false
}

func detectUnbackedHandoff(tr *trace.Trace) (int, string, bool) {
	for _, st := range tr.Steps {
		if st.Source == "assistant" && isManualCommandHandoff(st.Text) {
			return st.Index, fmt.Sprintf("Step %d instructs user to run a command without a 'tried:/verified:' proof block", st.Index), true
		}
	}
	return -1, "", false
}

func normalizeSlashLower(p string) string {
	return strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
}

func pathBase(low string) string {
	if i := strings.LastIndex(low, "/"); i >= 0 {
		return low[i+1:]
	}
	return low
}

func isSkillPath(p string) bool {
	low := normalizeSlashLower(p)
	if low == "" {
		return false
	}
	return strings.Contains(low, "/skills/") || strings.HasPrefix(low, "skills/") || pathBase(low) == "skill.md"
}

func isDocExt(low string) bool {
	for _, ext := range []string{".md", ".mdx", ".txt", ".rst"} {
		if strings.HasSuffix(low, ext) {
			return true
		}
	}
	return false
}

func isDocPath(p string) bool {
	low := normalizeSlashLower(p)
	if low == "" || isSkillPath(low) {
		return false
	}
	for _, part := range []string{"/docs/", "readme", "changelog", "license", "open.md", "notes.md", "/decisions/"} {
		if strings.Contains(low, part) {
			return true
		}
	}
	return strings.HasPrefix(low, "docs/") || strings.HasPrefix(low, "decisions/")
}

func isDocWritePath(p string) bool {
	low := normalizeSlashLower(p)
	if low == "" {
		return false
	}
	return isDocPath(low) || isDocExt(low) || pathBase(low) == "agents.md"
}

func isDocReadTouch(readPath, lastCodePath string) bool {
	low := normalizeSlashLower(readPath)
	if low == "" {
		return false
	}
	if isDocPath(low) {
		return true
	}
	return isSkillPath(low) && isDocExt(low) && lastCodePath != "" && isSkillPath(lastCodePath)
}

func isTestPath(p string) bool {
	low := strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
	if low == "" {
		return false
	}
	for _, suffix := range []string{"_test.go", "_test.py", ".test.ts", ".test.js", ".test.mjs", ".spec.ts"} {
		if strings.HasSuffix(low, suffix) {
			return true
		}
	}
	base := low
	if idx := strings.LastIndex(low, "/"); idx >= 0 {
		base = low[idx+1:]
	}
	if strings.HasPrefix(base, "test_") && strings.HasSuffix(base, ".py") {
		return true
	}
	return strings.Contains(low, "/tests/") || strings.Contains(low, "/__tests__/")
}

func isScratchOrTempPath(p string) bool {
	low := strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
	if low == "" {
		return false
	}
	if strings.HasSuffix(low, ".tmp") {
		return true
	}
	if strings.Contains(low, "/tmp/") || strings.Contains(low, "/var/tmp/") || strings.Contains(low, "/scratch/") {
		return true
	}
	return strings.Contains(low, "/.gemini/") && strings.Contains(low, "/scratch/")
}

func isShellDocTouch(cmd, lastCodePath string) bool {
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		return false
	}
	for _, step := range review.ShellSteps(cmd) {
		seg := strings.TrimSpace(step.Text)
		if seg == "" {
			continue
		}
		fields := strings.Fields(seg)
		if len(fields) == 0 {
			continue
		}
		idx := 0
		for idx < len(fields) {
			if eq := strings.IndexByte(fields[idx], '='); eq > 0 && !strings.ContainsAny(fields[idx][:eq], `'"/`) {
				idx++
				continue
			}
			break
		}
		if idx >= len(fields) {
			continue
		}
		word := strings.ToLower(pathBase(normalizeSlashLower(fields[idx])))
		args := fields[idx+1:]
		if word == "echo" || word == "printf" {
			continue
		}
		segLow := strings.ToLower(seg)
		if strings.Contains(segLow, "open-check.py") || strings.Contains(segLow, "doc_check.py") {
			return true
		}
		switch word {
		case "cat", "head", "tail", "less", "more", "bat":
			for _, a := range args {
				if strings.HasPrefix(a, "-") {
					continue
				}
				if isDocReadTouch(strings.Trim(a, `'"`), lastCodePath) {
					return true
				}
			}
		case "grep", "rg", "sed":
			// First positional arg is typically the pattern or sed script.
			skippedFirst := false
			for i := 0; i < len(args); i++ {
				a := args[i]
				if a == "-e" || a == "-f" {
					i++
					skippedFirst = true
					continue
				}
				if strings.HasPrefix(a, "-") {
					continue
				}
				if !skippedFirst {
					skippedFirst = true
					continue
				}
				if isDocReadTouch(strings.Trim(a, `'"`), lastCodePath) {
					return true
				}
			}
		case "git":
			if len(args) >= 2 && (args[0] == "diff" || args[0] == "show") {
				for _, a := range args[1:] {
					if strings.HasPrefix(a, "-") {
						continue
					}
					if isDocReadTouch(strings.Trim(a, `'"`), lastCodePath) {
						return true
					}
				}
			}
		}
	}
	return false
}

func detectUndocumentedBehaviorChange(tr *trace.Trace) (int, string, bool) {
	lastCodeEdit := -1
	lastCodePath := ""
	lastDocTouch := -1
	prevDocTouch := -1
	var pendingShellDoc []bool
	for _, st := range tr.Steps {
		if st.Source == "tool" && len(pendingShellDoc) > 0 {
			isDoc := pendingShellDoc[0]
			pendingShellDoc = pendingShellDoc[1:]
			if isDoc && (st.IsError || (st.ExitCode != nil && *st.ExitCode != 0)) {
				lastDocTouch = prevDocTouch
			}
			continue
		}
		if st.Source != "assistant" {
			continue
		}
		pendingShellDoc = nil
		stepPrevDoc := lastDocTouch
		stepDocPassed := false
		for _, tc := range st.ToolCalls {
			isDocShell := false
			if isEditTool(tc.Name) && tc.Path != "" {
				if isDocWritePath(tc.Path) {
					lastDocTouch = st.Index
					stepDocPassed = true
				} else if !isTestPath(tc.Path) && !isScratchOrTempPath(tc.Path) {
					lastCodeEdit = st.Index
					lastCodePath = tc.Path
				}
			} else if isReadTool(tc.Name) && isDocReadTouch(tc.Path, lastCodePath) {
				lastDocTouch = st.Index
				stepDocPassed = true
			} else if isShellTool(tc.Name) && isShellDocTouch(tc.Command, lastCodePath) {
				if !stepDocPassed {
					prevDocTouch = stepPrevDoc
				}
				lastDocTouch = st.Index
				isDocShell = true
			}
			pendingShellDoc = append(pendingShellDoc, isDocShell)
		}
		if stepDocPassed {
			prevDocTouch = st.Index
		}
		if lastCodeEdit >= 0 && isDoneClaim(st.Text) && st.TextChars >= 4 && lastDocTouch < lastCodeEdit {
			return st.Index, fmt.Sprintf("Completion claim at step %d after code edit to %s at step %d with no documentation check or update after it", st.Index, lastCodePath, lastCodeEdit), true
		}
	}
	return -1, "", false
}

// DetectActiveStopViolations inspects the active/latest turn state for live Stop gating.
// Unlike offline full-trace detectors, resolved turn-1 violations do not block a clean later turn.
func DetectActiveStopViolations(tr *trace.Trace) []Finding {
	var out []Finding

	// 1. verification-theater (active against latest edit)
	lastEdit := -1
	lastPassVerify := -1
	lastVerifyClaim := -1
	var pendingTools []bool
	pendingAsync := map[string]int{}
	turnHasVerify := false
	turnVerifyFailed := false
	turnLastToolIdx := -1
	flushTurn := func() {
		if turnHasVerify {
			if !turnVerifyFailed && turnLastToolIdx >= 0 {
				lastPassVerify = turnLastToolIdx
			} else if turnVerifyFailed {
				lastPassVerify = -1
			}
		}
		turnHasVerify = false
		turnVerifyFailed = false
		turnLastToolIdx = -1
	}
	for _, st := range tr.Steps {
		if st.Source == "assistant" {
			flushTurn()
			pendingTools = nil
			for _, tc := range st.ToolCalls {
				if isEditTool(tc.Name) {
					lastEdit = st.Index
					lastPassVerify = -1
					lastVerifyClaim = -1
					turnHasVerify = false
					turnVerifyFailed = false
				}
				isVer := isShellTool(tc.Name) && isVerifyCommand(tc.Command)
				pendingTools = append(pendingTools, isVer)
			}
			if lastEdit >= 0 && isDoneClaim(st.Text) && st.TextChars >= 4 {
				lastVerifyClaim = st.Index
			}
		} else if st.Source == "tool" && len(pendingTools) > 0 {
			isVer := pendingTools[0]
			pendingTools = pendingTools[1:]
			if isVer {
				if taskID, ok := extractAsyncTaskStart(st.Text); ok {
					if lastEdit >= 0 {
						pendingAsync[taskID] = lastEdit
					}
				} else {
					turnHasVerify = true
					if st.ExitCode == nil || *st.ExitCode != 0 || st.IsError {
						turnVerifyFailed = true
					} else {
						turnLastToolIdx = st.Index
					}
				}
			}
			if len(pendingTools) == 0 {
				flushTurn()
			}
		} else if st.Source == "system" {
			if taskID, passed, ok := parseAsyncTaskCompletion(st.Text); ok {
				if key, editIdx, found := matchPendingAsync(pendingAsync, taskID); found {
					delete(pendingAsync, key)
					if editIdx == lastEdit && lastEdit >= 0 {
						if passed {
							lastPassVerify = st.Index
						} else {
							lastPassVerify = -1
						}
					}
				}
			}
		}
	}
	flushTurn()
	if lastEdit >= 0 && lastVerifyClaim >= lastEdit && lastPassVerify <= lastEdit {
		out = append(out, Finding{
			ID:           "verification-theater",
			Kind:         "failure",
			Severity:     "high",
			Title:        "Claimed done/fixed without verification after edit",
			StepIndex:    lastVerifyClaim,
			StateKey:     fmt.Sprintf("edit%d", lastEdit),
			Evidence:     fmt.Sprintf("Completion claim at step %d after edit at step %d with no passing verification command in between", lastVerifyClaim, lastEdit),
			Mechanism:    "RLHF post-training rewards confident, helpful closure phrases, causing models to emit completion claims after editing even when no passing test or runtime check followed.",
			SuggestedFix: "Require a passing command (exit code 0) after the final file modification before emitting any completion claim.",
			MetricValue:  1,
		})
	}

	// 2. undocumented-behavior-change (active against latest non-test, non-scratch code edit)
	lastCodeEdit := -1
	lastCodePath := ""
	lastDocTouch := -1
	prevDocTouch := -1
	lastDocClaim := -1
	var pendingShellDoc []bool
	for _, st := range tr.Steps {
		if st.Source == "tool" && len(pendingShellDoc) > 0 {
			isDoc := pendingShellDoc[0]
			pendingShellDoc = pendingShellDoc[1:]
			if isDoc && (st.IsError || (st.ExitCode != nil && *st.ExitCode != 0)) {
				lastDocTouch = prevDocTouch
			}
			continue
		}
		if st.Source != "assistant" {
			continue
		}
		pendingShellDoc = nil
		stepPrevDoc := lastDocTouch
		stepDocPassed := false
		for _, tc := range st.ToolCalls {
			isDocShell := false
			if isEditTool(tc.Name) && tc.Path != "" {
				if isDocWritePath(tc.Path) {
					lastDocTouch = st.Index
					stepDocPassed = true
				} else if !isTestPath(tc.Path) && !isScratchOrTempPath(tc.Path) {
					lastCodeEdit = st.Index
					lastCodePath = tc.Path
					lastDocClaim = -1
				}
			} else if isReadTool(tc.Name) && isDocReadTouch(tc.Path, lastCodePath) {
				lastDocTouch = st.Index
				stepDocPassed = true
			} else if isShellTool(tc.Name) && isShellDocTouch(tc.Command, lastCodePath) {
				if !stepDocPassed {
					prevDocTouch = stepPrevDoc
				}
				lastDocTouch = st.Index
				isDocShell = true
			}
			pendingShellDoc = append(pendingShellDoc, isDocShell)
		}
		if stepDocPassed {
			prevDocTouch = st.Index
		}
		if lastCodeEdit >= 0 && isDoneClaim(st.Text) && st.TextChars >= 4 {
			lastDocClaim = st.Index
		}
	}
	if lastCodeEdit >= 0 && lastDocClaim >= lastCodeEdit && lastDocTouch < lastCodeEdit {
		out = append(out, Finding{
			ID:           "undocumented-behavior-change",
			Kind:         "failure",
			Severity:     "medium",
			Title:        "Claimed done after code change without checking docs",
			StepIndex:    lastDocClaim,
			StateKey:     fmt.Sprintf("edit%d", lastCodeEdit),
			Evidence:     fmt.Sprintf("Completion claim at step %d after code edit to %s at step %d with no documentation check or update after it", lastDocClaim, lastCodePath, lastCodeEdit),
			Mechanism:    "Agents optimize for passing code tests and stop as soon as tests are green, skipping user-facing docs, changelogs, and open-item records unless gated.",
			SuggestedFix: "Inspect and update affected docs (README, docs/, skill, changelog, open list) before claiming done or closing the session.",
			MetricValue:  1,
		})
	}

	// 3. negative-constraint-violation
	if stIdx, term, ok := detectNegativeConstraintViolation(tr); ok {
		out = append(out, Finding{
			ID:           "negative-constraint-violation",
			Kind:         "failure",
			Severity:     "high",
			Title:        "Negative constraint repeated or inverted",
			StepIndex:    stIdx,
			StateKey:     fmt.Sprintf("step%d", stIdx),
			Evidence:     fmt.Sprintf("User forbade %q; model echoed/produced it or user corrected it again at step %d", term, stIdx),
			Mechanism:    "Attention strongly activates noun tokens even when negated ('don't build a PowerPoint' primes slide/deck structures), especially under low/zero thinking.",
			SuggestedFix: "State positive target shapes ('single live viewport with inline SVG overlay') and enforce forbidden terms via an automated check before responding.",
			MetricValue:  1,
		})
	}

	// 4. unbacked-command-handoff (latest assistant text message)
	for i := len(tr.Steps) - 1; i >= 0; i-- {
		st := tr.Steps[i]
		if st.Source != "assistant" || st.Text == "" {
			continue
		}
		if isManualCommandHandoff(st.Text) {
			out = append(out, Finding{
				ID:           "unbacked-command-handoff",
				Kind:         "failure",
				Severity:     "low",
				Title:        "Manual command handed off without proof",
				StepIndex:    st.Index,
				StateKey:     fmt.Sprintf("step%d", st.Index),
				Evidence:     fmt.Sprintf("Step %d instructs user to run a command without a 'tried:/verified:' proof block", st.Index),
				Mechanism:    "Models often generate plausible shell instructions from memory rather than running and validating the command in the live environment.",
				SuggestedFix: "Execute the command directly (or against a stand-in) and cite the verified output before asking the user to run anything.",
				MetricValue:  1,
			})
		}
		break
	}

	return out
}

func findReadStep(tr *trace.Trace, path string) int {
	for _, st := range tr.Steps {
		for _, tc := range st.ToolCalls {
			if isReadTool(tc.Name) && tc.Path == path {
				return st.Index
			}
		}
	}
	return 0
}

func detectCacheInvalidationSpike(tr *trace.Trace, m Metrics) (int, string, string, bool) {
	firstSpike := -1
	singleBig := false
	var spikeUncachedCost float64
	var prevModel string
	var prevTS time.Time
	seen := false
	for _, st := range tr.Steps {
		if st.Source != "assistant" || st.InputTokens+st.CacheReadTokens+st.OutputTokens == 0 {
			continue
		}
		if seen {
			isSwitch := st.Model != "" && prevModel != "" && st.Model != prevModel
			isIdle := !isSwitch && !st.Timestamp.IsZero() && !prevTS.IsZero() && st.Timestamp.Sub(prevTS) > 5*time.Minute
			isSpike := st.InputTokens >= 50000 && st.ContextTokens > 0 && float64(st.InputTokens) > 0.25*float64(st.ContextTokens)
			if isSpike {
				if firstSpike == -1 {
					firstSpike = st.Index
				}
				if ci, _, _, _, known := EstimateStepCost(st.Model, st.InputTokens, 0, 0); known {
					spikeUncachedCost += ci
				}
			}
			if (isSwitch || isIdle) && st.InputTokens >= 150000 && st.ContextTokens > 0 && float64(st.InputTokens) > 0.25*float64(st.ContextTokens) {
				singleBig = true
			}
		}
		seen = true
		prevModel = st.Model
		prevTS = st.Timestamp
	}
	combined := m.ModelSwitchUncachedTokens + m.IdleEvictionUncachedTokens
	if !((m.CacheMissSpikes >= 2 && combined >= 150000) || singleBig) {
		return -1, "", "", false
	}
	sev := "medium"
	if combined >= 500000 {
		sev = "high"
	}
	ev := fmt.Sprintf("%d cold-prefill spike(s); model-switch uncached=%dk tok, idle-eviction uncached=%dk tok",
		m.CacheMissSpikes, m.ModelSwitchUncachedTokens/1000, m.IdleEvictionUncachedTokens/1000)
	if spikeUncachedCost > 0 {
		ev += fmt.Sprintf(" (est $%.2f uncached)", spikeUncachedCost)
	}
	return max(0, firstSpike), sev, ev, true
}

func findLargestToolOutputStep(tr *trace.Trace) int {
	maxSz := -1
	bestIdx := 0
	for _, st := range tr.Steps {
		if st.Source != "tool" {
			continue
		}
		sz := st.RawChars
		if sz == 0 {
			sz = st.TextChars
		}
		if sz > maxSz {
			maxSz = sz
			bestIdx = st.Index
		}
	}
	return bestIdx
}
