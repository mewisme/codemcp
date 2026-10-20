package tools

import (
	"encoding/json"
	"testing"
)

func TestV2PlanAuthoringRecognizesJSONNumbers(t *testing.T) {
	for _, tc := range []struct {
		number json.Number
		want   bool
	}{
		{json.Number("2"), true},
		{json.Number("1"), false},
		{json.Number("2.0"), false},
		{json.Number("invalid"), false},
	} {
		if got := isV2PlanAuthoringCall(map[string]any{"schema_version": tc.number}); got != tc.want {
			t.Fatalf("schema version %q recognized=%t, want %t", tc.number, got, tc.want)
		}
	}
}
