package ui

import (
	"embed"
	"encoding/json"
	"io/fs"
	"net/http"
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
			IsSubagent bool   `json:"is_subagent"`
		}
		out := make([]item, 0, len(list))
		maxLoad := 60
		for i, s := range list {
			it := item{
				ID:        s.ID,
				Provider:  s.Provider,
				SizeBytes: s.SizeBytes,
				ModTime:   s.ModTime.Format("2006-01-02 15:04"),
				Title:     s.ID,
			}
			if i < maxLoad && s.SizeBytes <= 20*1024*1024 {
				if tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions()); perr == nil {
					rep := analyze.Analyze(tr)
					it.Title = rep.Title
					it.Model = rep.PrimaryModel
					it.Health = rep.HealthScore
					it.Grade = rep.Grade
					it.Steps = rep.Metrics.TotalSteps
					it.Failures = len(rep.Failures)
					it.Keepers = len(rep.Keepers)
					it.IsSubagent = rep.IsSubagent
				}
			}
			out = append(out, it)
		}
		writeJSON(w, 200, map[string]any{"sessions": out})
	})

	mux.HandleFunc("GET /api/analyze", func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeJSON(w, 400, map[string]string{"error": "query parameter 'id' is required"})
			return
		}
		info, err := trace.ResolveTarget(id, cfg.DiscoverOpts)
		if err != nil {
			writeJSON(w, 404, map[string]string{"error": err.Error()})
			return
		}
		tr, err := trace.ParseFile(info.Path, info.Provider, trace.DefaultParseOptions())
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		rep := analyze.Analyze(tr)
		store, _ := playbook.Load(cfg.PlaybookPath)
		vr := playbook.Verify(store, []analyze.Report{rep})

		// Trim step payload for responsive UI rendering while keeping all forensic fields.
		steps := tr.Steps
		if len(steps) > 800 {
			steps = steps[:800]
		}
		for i := range steps {
			steps[i].Thinking = trace.Truncate(steps[i].Thinking, 1200)
			steps[i].Text = trace.Truncate(steps[i].Text, 1600)
		}
		writeJSON(w, 200, map[string]any{
			"report": rep,
			"verify": vr,
			"steps":  steps,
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
		for i, s := range list {
			if i >= 150 || s.SizeBytes > 25*1024*1024 {
				continue
			}
			if tr, perr := trace.ParseFile(s.Path, s.Provider, trace.DefaultParseOptions()); perr == nil {
				reps = append(reps, analyze.Analyze(tr))
			}
		}
		writeJSON(w, 200, analyze.Compare(reps))
	})

	mux.HandleFunc("GET /api/diff", func(w http.ResponseWriter, r *http.Request) {
		aID := r.URL.Query().Get("a")
		bID := r.URL.Query().Get("b")
		if aID == "" || bID == "" {
			writeJSON(w, 400, map[string]string{"error": "query parameters 'a' and 'b' are required"})
			return
		}
		ia, err := trace.ResolveTarget(aID, cfg.DiscoverOpts)
		if err != nil {
			writeJSON(w, 404, map[string]string{"error": err.Error()})
			return
		}
		ib, err := trace.ResolveTarget(bID, cfg.DiscoverOpts)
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
		if err := json.NewDecoder(r.Body).Decode(&c); err != nil {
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
			info, err := trace.ResolveTarget(id, cfg.DiscoverOpts)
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
