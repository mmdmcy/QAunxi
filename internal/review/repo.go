package review

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// Keep draining Git output after the evidence limit without retaining it.
type limited struct {
	strings.Builder
	cut bool
}

func (b *limited) Write(p []byte) (int, error) {
	n := min(len(p), 40000-b.Len())
	b.Builder.Write(p[:n])
	b.cut = b.cut || n < len(p)
	return len(p), nil
}

func CaptureRepo(cwd string) (Repo, error) {
	r := Repo{TargetID: "repo", RootPath: cwd}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	git := func(args ...string) (string, error) {
		c := exec.CommandContext(ctx, "git", append([]string{"--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd}, args...)...)
		var b limited
		c.Stdout = &b
		c.WaitDelay = time.Second
		err := c.Run()
		r.Truncated = r.Truncated || b.cut
		return b.String(), err
	}
	inside, err := git("rev-parse", "--is-inside-work-tree")
	if err != nil || strings.TrimSpace(inside) != "true" {
		return r, ctx.Err()
	}
	r.GitAvailable = true
	r.Status, err = git("status", "--short")
	if err != nil {
		return r, err
	}
	if len(r.Status) > 12000 {
		r.Truncated = true
		r.Status = r.Status[:12000]
	}
	ahead, err := git("rev-list", "--count", "@{upstream}..HEAD")
	if err == nil {
		r.Ahead, _ = strconv.Atoi(strings.TrimSpace(ahead))
	}
	if r.Ahead > 0 {
		dates, _ := git("log", "--reverse", "--format=%cI", "@{upstream}..HEAD")
		r.OldestUnpushedAt, _, _ = strings.Cut(dates, "\n")
	}
	for _, args := range [][]string{{"--cached"}, {}} {
		opts := append([]string{"diff", "--no-ext-diff", "--no-textconv"}, args...)
		diff, err := git(append(opts, "--", ".")...)
		if err != nil {
			return r, err
		}
		r.Diff += diff
	}
	if len(r.Diff) > 40000 {
		r.Truncated = true
		r.Diff = r.Diff[:40000]
	}
	return r, nil
}
