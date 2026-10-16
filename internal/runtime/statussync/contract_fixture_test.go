package statussync

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// These checked-in JSON examples are consumed by non-Go clients. Freeze the
// complete JSON representation, including omitted optional fields and the
// distinction between null tri-state fields and empty collections.
func TestRuntimeStatusV1DesktopWireFixtures(t *testing.T) {
	at := time.Date(2026, time.October, 16, 0, 0, 0, 0, time.UTC)
	enabled := true
	runtimeTarget := Target{
		ID: "runtime", Kind: KindRuntime, Owner: "app.App", Phase: PhaseReady,
		Health: HealthHealthy, Ready: true, Enabled: &enabled, Configured: &enabled,
		Generation: 3, Revision: 41, ObservedAt: at,
	}
	tunnel := Target{
		ID: "service:tunnel", Kind: KindService, Owner: "tunnel.Client",
		Phase: PhaseStarting, Health: HealthDegraded, Ready: false,
		Enabled: &enabled, Configured: &enabled, Generation: 5, Revision: 41,
		ObservedAt: at, ReasonCode: "not_ready", OperationID: "op_example",
		OperationStep: "verifying", Details: map[string]int64{"poll_failures": 2},
		Actions: []Eligibility{
			{Action: ActionRestart, Supported: true, Allowed: false},
			{Action: ActionReconnect, Supported: true, Allowed: false},
		},
	}
	readyTunnel := tunnel
	readyTunnel.Phase, readyTunnel.Health, readyTunnel.Ready = PhaseReady, HealthHealthy, true
	readyTunnel.ReasonCode, readyTunnel.OperationStep, readyTunnel.Revision = "", "ready", 42
	disabled := Target{
		ID: "integration:codegraph", Kind: KindIntegration, Owner: "integrations.codegraph",
		Phase: PhaseStopped, Health: HealthDisabled, Enabled: new(bool),
		Revision: 45, ObservedAt: at, ReasonCode: "disabled",
	}
	fixtures := map[string]Response{
		"full.json": {
			SchemaVersion: SchemaVersion, RunID: "run_example", Revision: 41,
			Cursor: "example_full_cursor_not_a_live_token", Mode: ModeFull, Changed: true,
			Targets: []Target{runtimeTarget, tunnel}, Removed: []TargetID{}, Errors: []StatusError{},
		},
		"delta.json": {
			SchemaVersion: SchemaVersion, RunID: "run_example", Revision: 42,
			Cursor: "example_delta_cursor_not_a_live_token", Mode: ModeDelta, Changed: true,
			Targets: []Target{readyTunnel}, Removed: []TargetID{"upstream:retired"}, Errors: []StatusError{},
		},
		"unchanged.json": {
			SchemaVersion: SchemaVersion, RunID: "run_example", Revision: 42,
			Cursor: "example_unchanged_cursor_not_a_live_token", Mode: ModeDelta, Changed: false,
			Targets: []Target{}, Removed: []TargetID{}, Errors: []StatusError{},
		},
		"resync.json": {
			SchemaVersion: SchemaVersion, RunID: "run_example", Revision: 45,
			Cursor: "example_resync_cursor_not_a_live_token", Mode: ModeFull, Changed: true, ResyncRequired: true,
			Targets: []Target{disabled}, Removed: []TargetID{}, Errors: []StatusError{},
		},
		"paged.json": {
			SchemaVersion: SchemaVersion, RunID: "run_example", Revision: 41,
			Cursor: "example_page_cursor_not_a_live_token", Mode: ModeFull, Changed: true,
			Targets: []Target{runtimeTarget}, Removed: []TargetID{}, Errors: []StatusError{}, NextPage: "runtime",
		},
	}
	for file, expected := range fixtures {
		t.Run(file, func(t *testing.T) {
			if err := expected.Validate(); err != nil {
				t.Fatalf("invalid example: %v", err)
			}
			wire, err := json.MarshalIndent(expected, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(filepath.Join("testdata", "wire-v1", file))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(bytes.TrimSpace(data), wire) {
				t.Fatalf("wire fixture %s drifted from Go v1 encoder; review before changing Desktop contract\nactual:\n%s\nexpected:\n%s", file, data, wire)
			}
			decoder := json.NewDecoder(bytes.NewReader(data))
			decoder.DisallowUnknownFields()
			var decoded Response
			if err := decoder.Decode(&decoded); err != nil {
				t.Fatal(err)
			}
			if err := decoded.Validate(); err != nil || !reflect.DeepEqual(decoded, expected) {
				t.Fatalf("round-trip fixture drift: %v", err)
			}
			for _, forbidden := range []string{"access_token", "bearer_token", "password", "raw_error", "result_markdown", "workspace_path", "agent_prompt"} {
				if strings.Contains(string(data), forbidden) {
					t.Fatalf("private data key %s in public fixture", forbidden)
				}
			}
		})
	}
}
