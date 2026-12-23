// Command qaunxi runs deterministic local reviews. An installation may link
// the optional TypeScript CLI for workflows outside the native command set.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"qaunxi/internal/review"
	"slices"
)

var (
	node, extension, stateRoot string
	version                    = "0.2.1"
)

func main() {
	code, err := run(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "qaunxi:", err)
		code = 2
	}
	os.Exit(code)
}

func extended(args []string) (int, error) {
	if !filepath.IsAbs(node) || !filepath.IsAbs(extension) {
		return 2, errors.New("this operation requires the optional TypeScript CLI")
	}
	c := exec.Command(node, append([]string{extension}, args...)...)
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := c.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() >= 0 {
			return exit.ExitCode(), nil
		}
		return 2, err
	}
	return 0, nil
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func printNativeUsage() {
	fmt.Println(`qaunxi — local QA, agent trace debugger, and regression playbook

Usage:
  qaunxi review [options]        review a coding session or repository changes
  qaunxi trace <subcommand>      scan, analyze, compare, diff, pin, verify, or inspect traces
  qaunxi hook <agent>            fail-open SessionStart/Stop hook (antigravity, claude, codex)
  qaunxi version                 print version
  qaunxi --engine                identify the native binary`)
}

func run(args []string) (int, error) {
	if len(args) == 1 && args[0] == "--engine" {
		fmt.Println("qaunxi Go local review")
		return 0, nil
	}
	if len(args) == 1 && (args[0] == "version" || args[0] == "--version" || args[0] == "-V") {
		fmt.Printf("qaunxi %s\n", version)
		return 0, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return 2, err
	}
	state := stateRoot
	if state == "" {
		state = filepath.Join(home, ".qaunxi")
	}
	state = env("QAUNXI_STATE_DIR", state)

	if len(args) > 0 {
		switch args[0] {
		case "trace":
			return runTrace(args[1:], state)
		case "hook":
			return runHook(args[1:], state)
		}
	}
	if len(args) == 0 || args[0] != "review" {
		if extension == "" && (len(args) == 0 || args[0] == "--help" || args[0] == "-h" || args[0] == "help") {
			printNativeUsage()
			return 0, nil
		}
		return extended(args)
	}
	flags := flag.NewFlagSet("review", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	cwd, err := os.Getwd()
	if err != nil {
		return 2, err
	}
	agent := flags.String("agent", "auto", "auto, codex or claude")
	id := flags.String("session", "", "exact session ID")
	codex := flags.String("codex-home", env("CODEX_HOME", filepath.Join(home, ".codex")), "Codex directory")
	claude := flags.String("claude-home", env("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude")), "Claude directory")
	profile := flags.String("profile", "quick", "quick, auto, deep or release")
	code := flags.Bool("code", false, "review repository changes")
	readonly := flags.Bool("no-learning", false, "read existing standards without learning")
	report := flags.Bool("report", false, "write private reports")
	var out string
	flags.StringVar(&out, "out", "", "report parent directory")
	flags.StringVar(&out, "o", "", "report parent directory")
	err = flags.Parse(args[1:])
	if errors.Is(err, flag.ErrHelp) && extension == "" {
		fmt.Println("qaunxi review [options] (read-only)")
		flags.SetOutput(os.Stdout)
		flags.PrintDefaults()
		return 0, nil
	}
	if err != nil || flags.NArg() != 0 {
		if extension == "" && err != nil {
			return 2, err
		}
		return extended(args)
	}
	if !slices.Contains([]string{"auto", "codex", "claude"}, *agent) {
		return 2, errors.New("invalid agent")
	}
	if !slices.Contains([]string{"quick", "auto", "deep", "release"}, *profile) {
		return extended(args)
	}
	// Preserve configured targets and learning writes on mixed installations.
	for _, name := range []string{"qaunxi.config.json", "qaunxi.config.local.json"} {
		if _, e := os.Stat(name); !os.IsNotExist(e) {
			return extended(args)
		}
	}
	if !*readonly && !*code && extension != "" {
		return extended(args)
	}
	if *report && out == "" {
		out = filepath.Join(state, "runs")
	}
	repo, err := review.CaptureRepo(cwd)
	if err != nil {
		return 2, err
	}
	var target result
	var s review.Session
	if *code {
		if !repo.GitAvailable {
			return 2, errors.New("repository review requires a Git working tree")
		}
		target.Findings = review.RepoChecks(repo)
	} else {
		for _, a := range []struct{ name, dir string }{{"codex", *codex}, {"claude", *claude}} {
			if *agent != "auto" && *agent != a.name {
				continue
			}
			candidate, e := review.LoadSession(a.dir, a.name, *id, cwd)
			if e != nil {
				return 2, e
			}
			if candidate.SourceFound && (!s.SourceFound || candidate.SourceTime.After(s.SourceTime)) {
				s = candidate
			}
		}
		if !s.SourceFound {
			return 2, errors.New("no matching session in this working directory")
		}
		s.TargetID = "codex-session"
		s.ActiveStandards, err = review.Standards(state, cwd)
		if err != nil {
			return 2, err
		}
		repo.TargetID = s.TargetID + "-repo"
		target.Findings, target.Verification = review.Evaluate(s, repo)
		target.Session = &identity{s.Agent, review.Meta{ID: s.SessionMeta.ID}, s.Truncated}
	}
	target.Findings = review.FilterProfile(target.Findings, *profile, s, repo)
	target.GitAvailable = repo.GitAvailable
	target.Truncated = repo.Truncated
	return emit(target, out, *profile)
}
