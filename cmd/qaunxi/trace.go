package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"qaunxi/internal/analyze"
	"qaunxi/internal/experiment"
	"qaunxi/internal/hook"
	"qaunxi/internal/playbook"
	"qaunxi/internal/report"
	"qaunxi/internal/trace"
	"qaunxi/internal/ui"
)

func defaultPlaybookPath(stateDir string) string {
	if p := os.Getenv("QAUNXI_PLAYBOOK"); p != "" {
		return p
	}
	if stateDir != "" {
		return filepath.Join(stateDir, "playbook.json")
	}
	return playbook.DefaultPath()
}

func defaultHookStateDir(stateDir string) string {
	if d := os.Getenv("QAUNXI_HOOK_STATE"); d != "" {
		return d
	}
	if stateDir != "" {
		return filepath.Join(stateDir, "hook-state")
	}
	return hook.DefaultStateDir()
}

func printTraceUsage() {
	fmt.Println(`qaunxi trace — local agent trace debugger and regression playbook

Usage:
  qaunxi trace scan [--provider all|antigravity|codex|claude] [--dir PATH] [--limit N] [--format text|json]
  qaunxi trace analyze <session-id|path> [--provider auto] [--dir PATH] [--format text|json|md|html] [--out FILE] [--redact-paths]
  qaunxi trace compare [--provider all|antigravity|codex|claude] [--dir PATH] [--limit N] [--format text|json]
  qaunxi trace diff <session-a> <session-b> [--dir PATH] [--format text|json]
  qaunxi trace pin --id ID --kind failure|keeper [--detector ID] [--rule "metric<=N"] [--title T] [--session S] [--step N] [--root-cause R] [--fix F] [--store PATH]
  qaunxi trace playbook [list|remove <id>] [--store PATH] [--format text|json]
  qaunxi trace verify [session-id|path ...] [--provider all] [--dir PATH] [--limit N] [--store PATH] [--format text|json]
  qaunxi trace health [--since 24h] [--limit 25] [--provider all] [--dir PATH] [--store PATH] [--format text|json]
  qaunxi trace experiment score <runs.json> [--min-gain 2.0] [--format text|json]
  qaunxi trace hook <antigravity|claude|codex> [--store PATH] [--state-dir DIR]
  qaunxi trace ui [--addr 127.0.0.1:8787] [--provider all] [--dir PATH] [--store PATH]`)
}

func printHookUsage() {
	fmt.Println(`qaunxi hook — fail-open SessionStart/PreInvocation/PostToolUse/Stop hook handler

Usage:
  qaunxi hook <antigravity|claude|codex> [--store PATH] [--state-dir DIR]`)
}

func runTrace(args []string, stateDir string) (int, error) {
	if len(args) == 0 || args[0] == "--help" || args[0] == "-h" || args[0] == "help" {
		printTraceUsage()
		return 0, nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "scan":
		return cmdTraceScan(rest), nil
	case "analyze":
		return cmdTraceAnalyze(rest), nil
	case "compare":
		return cmdTraceCompare(rest), nil
	case "diff":
		return cmdTraceDiff(rest), nil
	case "pin":
		return cmdTracePin(rest, stateDir), nil
	case "playbook":
		return cmdTracePlaybook(rest, stateDir), nil
	case "verify":
		return cmdTraceVerify(rest, stateDir), nil
	case "health":
		return cmdTraceHealth(rest, stateDir), nil
	case "experiment":
		return cmdTraceExperiment(rest), nil
	case "hook":
		return runHook(rest, stateDir)
	case "ui":
		return cmdTraceUI(rest, stateDir), nil
	default:
		return 2, fmt.Errorf("unknown trace subcommand %q (run 'qaunxi trace --help')", sub)
	}
}

func runHook(args []string, stateDir string) (int, error) {
	if len(args) == 0 || args[0] == "--help" || args[0] == "-h" || args[0] == "help" {
		printHookUsage()
		return 0, nil
	}
	target := strings.ToLower(args[0])
	fs := flag.NewFlagSet("hook", flag.ContinueOnError)
	storePath := fs.String("store", defaultPlaybookPath(stateDir), "playbook json path")
	hookStateDir := fs.String("state-dir", defaultHookStateDir(stateDir), "one-shot marker directory")
	if err := parseFlagsAnyOrder(fs, args[1:]); err != nil {
		fmt.Println("{}")
		return 0, nil
	}
	var out []byte
	var err error
	switch target {
	case "antigravity", "agy":
		out, err = hook.HandleAntigravity(os.Stdin, *storePath, *hookStateDir)
	case "claude", "codex":
		out, err = hook.HandleGeneric(target, os.Stdin, *storePath, *hookStateDir)
	default:
		return 2, fmt.Errorf("unknown hook target %q (expected antigravity, claude, or codex)", target)
	}
	if err != nil || len(out) == 0 {
		fmt.Println("{}")
		return 0, nil
	}
	fmt.Println(string(out))
	return 0, nil
}

func cmdTraceScan(args []string) int {
	fs := flag.NewFlagSet("trace scan", flag.ContinueOnError)
	prov := fs.String("provider", "all", "provider filter")
	dir := fs.String("dir", "", "explicit transcript directory")
	limit := fs.Int("limit", 40, "max sessions")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	list, err := trace.Discover(trace.DiscoverOptions{Provider: *prov, Dir: *dir, Limit: *limit})
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace scan:", err)
		return 2
	}
	if *format == "json" {
		return printJSON(list)
	}
	fmt.Printf("%-12s %-14s %9s  %s\n", "PROVIDER", "ID", "SIZE_KB", "MODIFIED")
	for _, s := range list {
		id := s.ID
		if len(id) > 14 {
			id = id[:14]
		}
		fmt.Printf("%-12s %-14s %9.1f  %s  %s\n", s.Provider, id, float64(s.SizeBytes)/1024, s.ModTime.Format("2006-01-02 15:04"), s.Path)
	}
	fmt.Printf("Total: %d session(s)\n", len(list))
	return 0
}

func cmdTraceAnalyze(args []string) int {
	fs := flag.NewFlagSet("trace analyze", flag.ContinueOnError)
	prov := fs.String("provider", "auto", "provider override")
	dir := fs.String("dir", "", "explicit transcript directory")
	format := fs.String("format", "text", "text, json, md, or html")
	out := fs.String("out", "", "write output to file")
	redactPaths := fs.Bool("redact-paths", false, "replace home directory with ~")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintln(os.Stderr, "qaunxi trace analyze: missing <session-id|path>")
		return 2
	}
	info, err := trace.ResolveTarget(fs.Arg(0), trace.DiscoverOptions{Provider: *prov, Dir: *dir})
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace analyze:", err)
		return 2
	}
	opts := trace.DefaultParseOptions()
	opts.RedactPaths = *redactPaths
	opts.HomeDir, _ = os.UserHomeDir()
	tr, err := trace.ParseFile(info.Path, info.Provider, opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace analyze:", err)
		return 2
	}
	rep := analyze.Analyze(tr)

	var body string
	switch *format {
	case "json":
		b, _ := json.MarshalIndent(rep, "", "  ")
		body = string(b) + "\n"
	case "md", "markdown":
		body = report.FormatMarkdown(rep)
	case "html":
		body, err = report.RenderOfflineHTML(rep, tr)
		if err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace analyze:", err)
			return 2
		}
	default:
		body = report.FormatAnalyzeText(rep)
	}
	if *out != "" {
		if err := os.MkdirAll(filepath.Dir(*out), 0o700); err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace analyze:", err)
			return 2
		}
		if err := os.WriteFile(*out, []byte(body), 0o600); err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace analyze:", err)
			return 2
		}
		fmt.Printf("wrote %s (%d bytes)\n", *out, len(body))
		return 0
	}
	fmt.Print(body)
	return 0
}

func cmdTraceCompare(args []string) int {
	fs := flag.NewFlagSet("trace compare", flag.ContinueOnError)
	prov := fs.String("provider", "all", "provider filter")
	dir := fs.String("dir", "", "explicit transcript directory")
	limit := fs.Int("limit", 150, "max sessions")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	list, err := trace.Discover(trace.DiscoverOptions{Provider: *prov, Dir: *dir, Limit: *limit})
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace compare:", err)
		return 2
	}
	var reps []analyze.Report
	for _, s := range list {
		if s.SizeBytes > 30*1024*1024 {
			continue
		}
		if tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions()); perr == nil {
			reps = append(reps, analyze.Analyze(tr))
		}
	}
	res := analyze.Compare(reps)
	if *format == "json" {
		return printJSON(res)
	}
	fmt.Print(report.FormatCompareText(res))
	return 0
}

func cmdTraceDiff(args []string) int {
	fs := flag.NewFlagSet("trace diff", flag.ContinueOnError)
	dir := fs.String("dir", "", "explicit transcript directory")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	if fs.NArg() < 2 {
		fmt.Fprintln(os.Stderr, "qaunxi trace diff: requires <session-a> <session-b>")
		return 2
	}
	opts := trace.DiscoverOptions{Provider: "all", Dir: *dir}
	ia, err := trace.ResolveTarget(fs.Arg(0), opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace diff:", err)
		return 2
	}
	ib, err := trace.ResolveTarget(fs.Arg(1), opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace diff:", err)
		return 2
	}
	ta, err := trace.ParseFile(ia.Path, ia.Provider, trace.DefaultParseOptions())
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace diff:", err)
		return 2
	}
	tb, err := trace.ParseFile(ib.Path, ib.Provider, trace.DefaultParseOptions())
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace diff:", err)
		return 2
	}
	res := analyze.Diff(analyze.Analyze(ta), analyze.Analyze(tb))
	if *format == "json" {
		return printJSON(res)
	}
	fmt.Print(report.FormatDiffText(res))
	return 0
}

func cmdTracePin(args []string, stateDir string) int {
	fs := flag.NewFlagSet("trace pin", flag.ContinueOnError)
	id := fs.String("id", "", "case id")
	kind := fs.String("kind", "", "failure or keeper")
	det := fs.String("detector", "", "detector id")
	rule := fs.String("rule", "", "metric threshold rule, e.g. max_context_tokens<=200000")
	title := fs.String("title", "", "short human title")
	sess := fs.String("session", "", "origin session id")
	step := fs.Int("step", 0, "origin step index")
	root := fs.String("root-cause", "", "root cause explanation")
	fix := fs.String("fix", "", "mechanism fix")
	tags := fs.String("tags", "", "comma-separated tags")
	storePath := fs.String("store", defaultPlaybookPath(stateDir), "playbook json path")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	var tagList []string
	if strings.TrimSpace(*tags) != "" {
		for _, t := range strings.Split(*tags, ",") {
			if tt := strings.TrimSpace(t); tt != "" {
				tagList = append(tagList, tt)
			}
		}
	}
	s, err := playbook.Pin(*storePath, playbook.Case{
		ID: *id, Kind: *kind, Title: *title, DetectorID: *det, MetricRule: *rule,
		OriginSession: *sess, OriginStep: *step, RootCause: *root, MechanismFix: *fix, Tags: tagList,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace pin:", err)
		return 2
	}
	fmt.Printf("pinned %s (%s) to %s (%d total cases)\n", *id, *kind, *storePath, len(s.Cases))
	return 0
}

func cmdTracePlaybook(args []string, stateDir string) int {
	sub := "list"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		args = args[1:]
	}
	fs := flag.NewFlagSet("trace playbook", flag.ContinueOnError)
	storePath := fs.String("store", defaultPlaybookPath(stateDir), "playbook json path")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	switch sub {
	case "list":
		s, err := playbook.Load(*storePath)
		if err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace playbook:", err)
			return 2
		}
		if *format == "json" {
			return printJSON(s)
		}
		fmt.Printf("Playbook: %s (%d cases)\n", *storePath, len(s.Cases))
		for _, c := range s.Cases {
			fmt.Printf("  [%-7s] %-28s det=%-30s rule=%s\n", strings.ToUpper(c.Kind), c.ID, c.DetectorID, c.MetricRule)
		}
		return 0
	case "remove", "rm":
		if fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "qaunxi trace playbook remove: missing <id>")
			return 2
		}
		_, removed, err := playbook.Remove(*storePath, fs.Arg(0))
		if err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace playbook remove:", err)
			return 2
		}
		if !removed {
			fmt.Fprintf(os.Stderr, "qaunxi trace playbook remove: %q not found\n", fs.Arg(0))
			return 1
		}
		fmt.Printf("removed %s\n", fs.Arg(0))
		return 0
	default:
		fmt.Fprintf(os.Stderr, "qaunxi trace playbook: unknown subcommand %q (use list or remove)\n", sub)
		return 2
	}
}

func cmdTraceVerify(args []string, stateDir string) int {
	fs := flag.NewFlagSet("trace verify", flag.ContinueOnError)
	prov := fs.String("provider", "all", "provider filter")
	dir := fs.String("dir", "", "explicit transcript directory")
	limit := fs.Int("limit", 10, "max recent sessions when no targets given")
	storePath := fs.String("store", defaultPlaybookPath(stateDir), "playbook json path")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args); err != nil {
		return 2
	}
	store, err := playbook.Load(*storePath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace verify:", err)
		return 2
	}
	opts := trace.DiscoverOptions{Provider: *prov, Dir: *dir, Limit: *limit}
	var reps []analyze.Report
	if fs.NArg() > 0 {
		resolveOpts := trace.DiscoverOptions{Provider: *prov, Dir: *dir, Limit: 0}
		for _, target := range fs.Args() {
			info, err := trace.ResolveTarget(target, resolveOpts)
			if err != nil {
				fmt.Fprintln(os.Stderr, "qaunxi trace verify:", err)
				return 2
			}
			tr, err := trace.ParseFile(info.Path, info.Provider, trace.DefaultParseOptions())
			if err != nil {
				fmt.Fprintln(os.Stderr, "qaunxi trace verify:", err)
				return 2
			}
			reps = append(reps, analyze.Analyze(tr))
		}
	} else {
		list, err := trace.Discover(opts)
		if err != nil {
			fmt.Fprintln(os.Stderr, "qaunxi trace verify:", err)
			return 2
		}
		for _, s := range list {
			if tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions()); perr == nil {
				reps = append(reps, analyze.Analyze(tr))
			}
		}
	}
	vr := playbook.Verify(store, reps)
	if *format == "json" {
		printJSON(vr)
	} else {
		fmt.Print(report.FormatVerifyText(vr))
	}
	if !vr.Clean {
		return 1
	}
	return 0
}

func cmdTraceExperiment(args []string) int {
	if len(args) == 0 || args[0] != "score" {
		fmt.Fprintln(os.Stderr, "qaunxi trace experiment: usage: qaunxi trace experiment score <runs.json> [--min-gain 2.0] [--format text|json]")
		return 2
	}
	fs := flag.NewFlagSet("trace experiment score", flag.ContinueOnError)
	minGain := fs.Float64("min-gain", 2.0, "minimum median gain to escalate from C -> B -> A")
	format := fs.String("format", "text", "text or json")
	if err := parseFlagsAnyOrder(fs, args[1:]); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintln(os.Stderr, "qaunxi trace experiment score: missing <runs.json>")
		return 2
	}
	raw, err := os.ReadFile(fs.Arg(0))
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace experiment score:", err)
		return 2
	}
	var runs []experiment.Run
	if err := json.Unmarshal(raw, &runs); err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi trace experiment score:", err)
		return 2
	}
	res := experiment.Score(runs, *minGain)
	if *format == "json" {
		return printJSON(res)
	}
	fmt.Printf("%-6s %5s %5s %6s %8s %8s %8s\n", "ARM", "RUNS", "VALID", "LEAKS", "PASSED", "JUDGE", "TOTAL")
	for _, a := range res.Arms {
		fmt.Printf("%-6s %5d %5d %6d %8.1f %8.1f %8.1f\n", a.Arm, a.Runs, a.ValidRuns, a.Leaks, a.MedianPassed, a.MedianJudge, a.MedianTotal)
	}
	fmt.Printf("Recommended: %s (%s)\n", res.Recommended, res.Reason)
	return 0
}

func cmdTraceUI(args []string, stateDir string) int {
	fs := flag.NewFlagSet("trace ui", flag.ContinueOnError)
	addr := fs.String("addr", "127.0.0.1:8787", "listen address")
	prov := fs.String("provider", "all", "provider filter")
	dir := fs.String("dir", "", "explicit transcript directory")
	storePath := fs.String("store", defaultPlaybookPath(stateDir), "playbook json path")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	h := ui.NewHandler(ui.Config{
		DiscoverOpts: trace.DiscoverOptions{Provider: *prov, Dir: *dir},
		PlaybookPath: *storePath,
	})
	srv := &http.Server{
		Addr:              *addr,
		Handler:           h,
		ReadHeaderTimeout: 5 * time.Second,
	}
	fmt.Printf("qaunxi trace ui listening on http://%s\n", *addr)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		fmt.Fprintln(os.Stderr, "qaunxi trace ui:", err)
		return 1
	}
	return 0
}

func parseFlagsAnyOrder(fs *flag.FlagSet, args []string) error {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "-") && a != "-" {
			flags = append(flags, a)
			if !strings.Contains(a, "=") && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				name := strings.TrimLeft(a, "-")
				if fl := fs.Lookup(name); fl != nil {
					if bf, ok := fl.Value.(interface{ IsBoolFlag() bool }); !ok || !bf.IsBoolFlag() {
						i++
						flags = append(flags, args[i])
					}
				}
			}
			continue
		}
		pos = append(pos, a)
	}
	return fs.Parse(append(flags, pos...))
}

func printJSON(v any) int {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi:", err)
		return 2
	}
	fmt.Println(string(b))
	return 0
}
