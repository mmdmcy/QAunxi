// Package review evaluates captured evidence locally. Transcript text is data, never code.
package review

import (
	"regexp"
	"sync"
	"time"
)

type Session struct {
	SourceTime        time.Time `json:"-"`
	TargetID          string    `json:"targetId"`
	Agent             string    `json:"agent"`
	Cwd               string    `json:"cwd"`
	SessionID         string    `json:"sessionId"`
	SessionMeta       Meta      `json:"sessionMeta"`
	SourceFound       bool      `json:"sourceFound"`
	Truncated         bool      `json:"truncated"`
	UserPrompts       []Text    `json:"userPrompts"`
	AssistantMessages []Text    `json:"assistantMessages"`
	Plans             []Text    `json:"plans"`
	Commands          []Command `json:"commands"`
	ToolCalls         []Tool    `json:"toolCalls"`
	FileChanges       []Change  `json:"fileChanges"`
	ActiveStandards   []string  `json:"activeStandards"`
}
type Meta struct {
	ID  string `json:"id"`
	Cwd string `json:"cwd"`
}
type Text struct {
	Timestamp string `json:"timestamp,omitempty"`
	Text      string `json:"text"`
	Phase     string `json:"phase,omitempty"`
}
type Command struct {
	Timestamp    string `json:"timestamp,omitempty"`
	CompletedAt  string `json:"completedAt,omitempty"`
	Command      string `json:"command"`
	Cwd          string `json:"cwd,omitempty"`
	ExitCode     *int   `json:"exitCode,omitempty"`
	Status       string `json:"status,omitempty"`
	OutputSample string `json:"outputSample,omitempty"`
}
type Tool struct {
	Timestamp       string `json:"timestamp,omitempty"`
	Name            string `json:"name"`
	ArgumentsSample string `json:"argumentsSample,omitempty"`
	OutputSample    string `json:"outputSample,omitempty"`
	ReviewStartedAt string `json:"reviewStartedAt,omitempty"`
	OK              *bool  `json:"ok,omitempty"`
}
type Change struct {
	Timestamp string `json:"timestamp,omitempty"`
	Path      string `json:"path,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Status    string `json:"status,omitempty"`
	Summary   string `json:"summary,omitempty"`
}
type Repo struct {
	TargetID         string `json:"targetId"`
	RootPath         string `json:"rootPath"`
	GitAvailable     bool   `json:"gitAvailable"`
	Status           string `json:"status"`
	Diff             string `json:"diff"`
	Branch           string `json:"branch"`
	Ahead            int    `json:"aheadOfUpstream"`
	OldestUnpushedAt string `json:"oldestUnpushedAt,omitempty"`
	Truncated        bool   `json:"truncated"`
}
type Finding struct {
	ID             string   `json:"id"`
	TargetID       string   `json:"targetId"`
	Severity       string   `json:"severity"`
	Category       string   `json:"category"`
	Title          string   `json:"title"`
	Detail         string   `json:"detail"`
	Recommendation string   `json:"recommendation"`
	Evidence       []string `json:"evidence,omitempty"`
}
type Decision struct {
	Kind         string `json:"kind"`
	Suite        string `json:"suite,omitempty"`
	Status       string `json:"status"`
	Reason       string `json:"reason"`
	CommandIndex *int   `json:"commandIndex,omitempty"`
}

func finding(target, id, severity, title, detail, action string, evidence ...string) Finding {
	return Finding{target + ":" + id, target, severity, "code", title, detail, action, evidence}
}
func stamp(t string) int64 {
	v, e := time.Parse(time.RFC3339Nano, t)
	if e != nil {
		return 0
	}
	return v.UnixNano()
}

var patterns sync.Map

func rx(pattern string) *regexp.Regexp {
	if r, ok := patterns.Load(pattern); ok {
		return r.(*regexp.Regexp)
	}
	r := regexp.MustCompile(pattern)
	patterns.Store(pattern, r)
	return r
}
func ptr[T any](v T) *T { return &v }
