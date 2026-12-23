package review

import "testing"

func TestFilterProfile(t *testing.T) {
	fs := []Finding{{ID: "t:missing-verification", Category: "code"}, {ID: "t:other", Category: "code"}, {ID: "t:local-context-public-surface", Category: "code"}, {ID: "t:other-flow", Category: "flow"}}
	tests := []struct {
		profile string
		s       Session
		r       Repo
		want    int
	}{{"quick", Session{}, Repo{}, 1}, {"release", Session{}, Repo{}, 2}, {"deep", Session{}, Repo{}, 4}, {"auto", Session{}, Repo{Diff: "change"}, 2}, {"auto", Session{UserPrompts: []Text{{Text: "deploy website"}}}, Repo{}, 3}}
	for _, tc := range tests {
		if got := len(FilterProfile(fs, tc.profile, tc.s, tc.r)); got != tc.want {
			t.Errorf("%s got %d want %d", tc.profile, got, tc.want)
		}
	}
}
