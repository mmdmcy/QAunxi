package ui

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"strconv"
	"strings"

	"qaunxi/internal/analyze"
	"qaunxi/internal/playbook"
	"qaunxi/internal/trace"
)

//go:embed assets/index.html
var assetsFS embed.FS

// Config configures the local QAunxi trace HTTP inspector.
type Config struct {
	DiscoverOpts trace.DiscoverOptions
	PlaybookPath string
}

// uiToolCall strips raw argument maps so unredacted values never leave the UI API.
type uiToolCall struct {
	ID      string `json:"id,omitempty"`
	Name    string `json:"name"`
	Path    string `json:"path,omitempty"`
	Command string `json:"command,omitempty"`
}

// uiStep is a sanitized, UI-specific projection of trace.Step.
type uiStep struct {
	Index           int          `json:"index"`
	Source          string       `json:"source"`
	Model           string       `json:"model,omitempty"`
	InputTokens     int64        `json:"input_tokens"`
	CacheReadTokens int64        `json:"cache_read_tokens"`
	OutputTokens    int64        `json:"output_tokens"`
	ContextTokens   int64        `json:"context_tokens"`
	Thinking        string       `json:"thinking,omitempty"`
	ThinkingChars   int          `json:"thinking_chars"`
	Text            string       `json:"text,omitempty"`
	TextChars       int          `json:"text_chars"`
	ToolCalls       []uiToolCall `json:"tool_calls,omitempty"`
	ExitCode        *int         `json:"exit_code,omitempty"`
	IsCheckpoint    bool         `json:"is_checkpoint,omitempty"`
	IsCompaction    bool         `json:"is_compaction,omitempty"`
	CompactionKind  string       `json:"compaction_kind,omitempty"`
	IsError         bool         `json:"is_error,omitempty"`
}

func resolveDiscovered(id string, opts trace.DiscoverOptions) (trace.SessionInfo, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return trace.SessionInfo{}, fmt.Errorf("session id is required")
	}
	searchOpts := opts
	searchOpts.Limit = 0
	list, err := trace.Discover(searchOpts)
	if err != nil {
		return trace.SessionInfo{}, err
	}
	var match *trace.SessionInfo
	for i := range list {
		if list[i].ID == id {
			if match != nil {
				return trace.SessionInfo{}, fmt.Errorf("ambiguous session id %q", id)
			}
			match = &list[i]
		}
	}
	if match == nil {
		return trace.SessionInfo{}, fmt.Errorf("session %q not found in discovered transcripts", id)
	}
	return *match, nil
}

func toUIStep(st trace.Step, compKinds map[int]string, opts trace.ParseOptions) uiStep {
	thinking, _ := trace.Redact(trace.Truncate(st.Thinking, 1200), opts)
	text, _ := trace.Redact(trace.Truncate(st.Text, 1600), opts)
	var tcs []uiToolCall
	if len(st.ToolCalls) > 0 {
		tcs = make([]uiToolCall, 0, len(st.ToolCalls))
		for _, tc := range st.ToolCalls {
			p, _ := trace.Redact(tc.Path, opts)
			c, _ := trace.Redact(tc.Command, opts)
			tcs = append(tcs, uiToolCall{
				ID:      tc.ID,
				Name:    tc.Name,
				Path:    p,
				Command: c,
			})
		}
	}
	kind, isComp := compKinds[st.Index]
	if st.IsCheckpoint {
		isComp = true
		if kind == "" {
			kind = "explicit"
		}
	}
	return uiStep{
		Index:           st.Index,
		Source:          st.Source,
		Model:           st.Model,
		InputTokens:     st.InputTokens,
		CacheReadTokens: st.CacheReadTokens,
		OutputTokens:    st.OutputTokens,
		ContextTokens:   st.ContextTokens,
		Thinking:        thinking,
		ThinkingChars:   st.ThinkingChars,
		Text:            text,
		TextChars:       st.TextChars,
		ToolCalls:       tcs,
		ExitCode:        st.ExitCode,
		IsCheckpoint:    st.IsCheckpoint,
		IsCompaction:    isComp,
		CompactionKind:  kind,
		IsError:         st.IsError,
	}
}

// NewHandler returns the HTTP handler serving the single-page inspector and JSON APIs.
func NewHandler(cfg Config) http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(assetsFS, "assets")
	fileSrv := http.FileServer(http.FS(sub))

	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("GET /api/sessions", func(w http.ResponseWriter, r *http.Request) {
		opts := cfg.DiscoverOpts
		if p := r.URL.Query().Get("provider"); p != "" {
			opts.Provider = p
		}
		list, err := trace.Discover(opts)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		type item struct {
			ID         string `json:"id"`
			Provider   string `json:"provider"`
			SizeBytes  int64  `json:"size_bytes"`
			ModTime    string `json:"mod_time"`
			Title      string `json:"title"`
			Model      string `json:"model"`
			Health     int    `json:"health_score"`
			Grade      string `json:"grade"`
			Steps      int    `json:"steps"`
			Failures   int    `json:"failures"`
			Keepers    int    `json:"keepers"`
			IsSubagent *bool  `json:"is_subagent"`
			Status     string `json:"status"` // VALID | INVALID | INSUFFICIENT_DATA | unprocessed | error
		}
		out := make([]item, 0, len(list))
		maxLoad := 60
		evaluated, skipped, failed := 0, 0, 0
		for i, s := range list {
			it := item{
				ID:        s.ID,
				Provider:  s.Provider,
				SizeBytes: s.SizeBytes,
				ModTime:   s.ModTime.Format("2006-01-02 15:04"),
				Title:     s.ID,
				Status:    "unprocessed",
			}
			if i >= maxLoad || s.SizeBytes > 20*1024*1024 {
				skipped++
				out = append(out, it)
				continue
			}
			tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions())
			if perr != nil {
				it.Status = "error"
				failed++
				out = append(out, it)
				continue
			}
			rep := analyze.Analyze(tr)
			subagent := rep.IsSubagent
			it.Title = rep.Title
			it.Model = rep.PrimaryModel
			it.Health = rep.HealthScore
			it.Grade = rep.Grade
			it.Steps = rep.Metrics.TotalSteps
			it.Failures = len(rep.Failures)
			it.Keepers = len(rep.Keepers)
			it.IsSubagent = &subagent
			it.Status = rep.Status
			evaluated++
			out = append(out, it)
		}
		writeJSON(w, 200, map[string]any{
			"sessions": out,
			"coverage": map[string]int{
				"total_discovered": len(list),
				"evaluated":        evaluated,
				"skipped":          skipped,
				"failed":           failed,
			},
		})
	})

	mux.HandleFunc("GET /api/analyze", func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeJSON(w, 400, map[string]string{"error": "query parameter 'id' is required"})
			return
		}
		info, err := resolveDiscovered(id, cfg.DiscoverOpts)
		if err != nil {
			code := 404
			if strings.Contains(err.Error(), "ambiguous") {
				code = 409
			}
			writeJSON(w, code, map[string]string{"error": err.Error()})
			return
		}
		parseOpts := trace.DefaultParseOptions()
		tr, err := trace.ParseFile(info.Path, info.Provider, parseOpts)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		rep := analyze.Analyze(tr)

		var vr *playbook.VerifyReport
		verifyUnavailable := false
		verifyError := ""
		playbookCases := 0
		store, pbErr := playbook.Load(cfg.PlaybookPath)
		if pbErr != nil {
			verifyUnavailable = true
			verifyError = pbErr.Error()
		} else {
			playbookCases = len(store.Cases)
			res := playbook.Verify(store, []analyze.Report{rep})
			vr = &res
		}

		compKinds := make(map[int]string, len(rep.Compactions))
		for _, c := range rep.Compactions {
			compKinds[c.StepIndex] = c.Kind
		}

		totalSteps := len(tr.Steps)
		offset := 0
		limit := 800
		if raw := r.URL.Query().Get("offset"); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n >= 0 {
				offset = n
			}
		}
		if raw := r.URL.Query().Get("limit"); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 {
				if n > 5000 {
					n = 5000
				}
				limit = n
			}
		}
		if raw := r.URL.Query().Get("include_step"); raw != "" {
			if targetIdx, err := strconv.Atoi(raw); err == nil && targetIdx >= 0 {
				for pos, st := range tr.Steps {
					if st.Index == targetIdx {
						if pos >= offset+limit {
							newLimit := pos - offset + 50
							if newLimit > 5000 {
								offset = max(0, pos-200)
								newLimit = 400
							}
							limit = newLimit
						} else if pos < offset {
							offset = max(0, pos-50)
						}
						break
					}
				}
			}
		}
		if offset > totalSteps {
			offset = totalSteps
		}
		end := offset + limit
		if end > totalSteps {
			end = totalSteps
		}
		steps := make([]uiStep, 0, end-offset)
		for _, st := range tr.Steps[offset:end] {
			steps = append(steps, toUIStep(st, compKinds, parseOpts))
		}

		writeJSON(w, 200, map[string]any{
			"session_key":        info.ID,
			"report":             rep,
			"verify":             vr,
			"verify_unavailable": verifyUnavailable,
			"verify_error":       verifyError,
			"playbook_cases":     playbookCases,
			"steps":              steps,
			"total_steps":        totalSteps,
			"loaded_steps":       len(steps),
			"offset":             offset,
			"limit":              limit,
			"truncated_steps":    end < totalSteps,
		})
	})

	mux.HandleFunc("GET /api/compare", func(w http.ResponseWriter, r *http.Request) {
		opts := cfg.DiscoverOpts
		if p := r.URL.Query().Get("provider"); p != "" {
			opts.Provider = p
		}
		list, err := trace.Discover(opts)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		var reps []analyze.Report
		evaluated, skipped, failed := 0, 0, 0
		for i, s := range list {
			if i >= 150 || s.SizeBytes > 25*1024*1024 {
				skipped++
				continue
			}
			tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions())
			if perr != nil {
				failed++
				continue
			}
			rep := analyze.Analyze(tr)
			if rep.Status != "VALID" {
				skipped++
				continue
			}
			evaluated++
			reps = append(reps, rep)
		}
		cmp := analyze.Compare(reps)
		writeJSON(w, 200, map[string]any{
			"models":          cmp.Models,
			"recommendations": cmp.Recommendations,
			"coverage": map[string]int{
				"total_discovered": len(list),
				"evaluated":        evaluated,
				"skipped":          skipped,
				"failed":           failed,
			},
		})
	})

	mux.HandleFunc("GET /api/diff", func(w http.ResponseWriter, r *http.Request) {
		aID := r.URL.Query().Get("a")
		bID := r.URL.Query().Get("b")
		if aID == "" || bID == "" {
			writeJSON(w, 400, map[string]string{"error": "query parameters 'a' and 'b' are required"})
			return
		}
		ia, err := resolveDiscovered(aID, cfg.DiscoverOpts)
		if err != nil {
			writeJSON(w, 404, map[string]string{"error": err.Error()})
			return
		}
		ib, err := resolveDiscovered(bID, cfg.DiscoverOpts)
		if err != nil {
			writeJSON(w, 404, map[string]string{"error": err.Error()})
			return
		}
		ta, err := trace.ParseFile(ia.Path, ia.Provider, trace.DefaultParseOptions())
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		tb, err := trace.ParseFile(ib.Path, ib.Provider, trace.DefaultParseOptions())
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, analyze.Diff(analyze.Analyze(ta), analyze.Analyze(tb)))
	})

	mux.HandleFunc("GET /api/playbook", func(w http.ResponseWriter, r *http.Request) {
		s, err := playbook.Load(cfg.PlaybookPath)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, s)
	})

	mux.HandleFunc("POST /api/playbook/pin", func(w http.ResponseWriter, r *http.Request) {
		var c playbook.Case
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256*1024)).Decode(&c); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		s, err := playbook.Pin(cfg.PlaybookPath, c)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, s)
	})

	mux.HandleFunc("DELETE /api/playbook/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		s, removed, err := playbook.Remove(cfg.PlaybookPath, id)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		if !removed {
			writeJSON(w, 404, map[string]string{"error": "case not found"})
			return
		}
		writeJSON(w, 200, s)
	})

	mux.HandleFunc("GET /api/verify", func(w http.ResponseWriter, r *http.Request) {
		id := r.URL.Query().Get("id")
		store, err := playbook.Load(cfg.PlaybookPath)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		var reps []analyze.Report
		if id != "" {
			info, err := resolveDiscovered(id, cfg.DiscoverOpts)
			if err != nil {
				writeJSON(w, 404, map[string]string{"error": err.Error()})
				return
			}
			tr, err := trace.ParseFile(info.Path, info.Provider, trace.DefaultParseOptions())
			if err != nil {
				writeJSON(w, 500, map[string]string{"error": err.Error()})
				return
			}
			reps = append(reps, analyze.Analyze(tr))
		} else {
			list, err := trace.Discover(cfg.DiscoverOpts)
			if err != nil {
				writeJSON(w, 500, map[string]string{"error": err.Error()})
				return
			}
			for i, s := range list {
				if i >= 20 || s.SizeBytes > 20*1024*1024 {
					continue
				}
				if tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions()); perr == nil {
					reps = append(reps, analyze.Analyze(tr))
				}
			}
		}
		writeJSON(w, 200, playbook.Verify(store, reps))
	})

	mux.Handle("/", fileSrv)
	return mux
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
