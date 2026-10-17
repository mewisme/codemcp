package app

import (
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestCanonicalGoCatalogHasCurrentFixedOwnersAndMatchesStatus(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Config: config.NewRuntimeStore(config.Default())}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	if len(descriptors) != 32 {
		t.Fatalf("fixed Go catalog changed: got %d entries, want 32", len(descriptors))
	}
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator,
		PrincipalID: "catalog_regression",
		RunID: "run_catalog",
		AllTargets: true,
		IncludeGlobal: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	statuses, err := a.ReadComponentStatuses(scope, "run_catalog", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(statuses) != len(descriptors) {
		t.Fatalf("catalog/status cardinality: %d != %d", len(descriptors), len(statuses))
	}
	for i, descriptor := range descriptors {
		status := statuses[i]
		if descriptor.ID != status.ID || descriptor.Kind != status.Kind || descriptor.Owner != status.Owner {
			t.Fatalf("canonical owner mismatch at %d: descriptor=%+v status=%+v", i, descriptor, status)
		}
		if err := status.Validate(); err != nil {
			t.Fatalf("invalid owner status for %s: %v", descriptor.ID, err)
		}
		if status.Ready {
			t.Fatalf("unstarted Go owner %s reported ready", status.ID)
		}
	}
}

func TestComponentStatusAvailabilityAndStartupReasonCodes(t *testing.T) {
	now := time.Now().UTC()
	for _, tc := range []struct {
		name string
		state ComponentAvailability
		enabled *bool
		observed ownerObservation
		phase statussync.Phase
		health statussync.Health
		reason string
	}{
		{"absent", ComponentInspectOnly, nil, ownerObservation{}, statussync.PhaseUnknown, statussync.HealthUnknown, "unknown"},
		{"stale owner", ComponentSupported, nil, ownerObservation{known: true, running: false}, statussync.PhaseStopped, statussync.HealthUnknown, "not_ready"},
		{"unsupported", ComponentUnsupported, nil, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseUnsupported, statussync.HealthUnsupported, "unsupported"},
		{"disabled", ComponentDisabled, nil, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseStopped, statussync.HealthDisabled, "disabled"},
		{"missing dependency", ComponentInspectOnly, nil, ownerObservation{known: true, reason: "dependency_unavailable"}, statussync.PhaseStopped, statussync.HealthUnknown, "dependency_unavailable"},
		{"start failed", ComponentInspectOnly, nil, ownerObservation{known: true, reason: "start_failed"}, statussync.PhaseFailed, statussync.HealthUnhealthy, "start_failed"},
		{"worker start failed", ComponentInspectOnly, nil, ownerObservation{known: true, reason: "worker_start_failed"}, statussync.PhaseFailed, statussync.HealthUnhealthy, "worker_start_failed"},
		{"registration failed", ComponentInspectOnly, nil, ownerObservation{known: true, reason: "registration_failed"}, statussync.PhaseFailed, statussync.HealthUnhealthy, "registration_failed"},
		{"owner unsupported", ComponentInspectOnly, nil, ownerObservation{known: true, reason: "unsupported"}, statussync.PhaseUnsupported, statussync.HealthUnsupported, "unsupported"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := componentStatus(ComponentDescriptor{ID: "service:notifications", Kind: statussync.KindService, Owner: "notification.Coordinator", State: tc.state, Enabled: tc.enabled}, tc.observed, now)
			if err != nil {
				t.Fatal(err)
			}
			if got.Ready || got.Phase != tc.phase || got.Health != tc.health || got.ReasonCode != tc.reason {
				t.Fatalf("unsafe owner projection: %+v", got)
			}
		})
	}
	enabled := false
	got, err := componentStatus(ComponentDescriptor{ID: "service:tunnel", Kind: statussync.KindService, Owner: "tunnel.Client", State: ComponentSupported, Enabled: &enabled}, ownerObservation{known: true, running: true, ready: true}, now)
	if err != nil || got.Ready || got.ReasonCode != "disabled" {
		t.Fatalf("disabled configuration overrode owner health incorrectly: %+v %v", got, err)
	}
}
