package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestCanonicalGoCatalogHasCurrentFixedOwnersAndMatchesStatus(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Config: config.NewRuntimeStore(config.Default())}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	if len(descriptors) == 0 {
		t.Fatal("canonical Go component catalog is empty")
	}
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind:   statussync.SubjectRuntimeOperator,
		PrincipalID:   "catalog_regression",
		RunID:         "run_catalog",
		AllTargets:    true,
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

func TestCanonicalCatalogSeparatesCompletionBackgroundAndNativeAuthority(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Config: config.NewRuntimeStore(config.Default())}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	byID := make(map[statussync.TargetID]ComponentDescriptor, len(descriptors))
	for _, descriptor := range descriptors {
		byID[descriptor.ID] = descriptor
	}
	for _, item := range []struct {
		id    statussync.TargetID
		owner string
	}{
		{"service:completion-manager", "history.completion.Service"},
		{"service:completion-notifications", "notification.CompletionHook"},
		{"service:background-notifications", "notification.BackgroundJobBridge"},
		{"desktop:native-webviews", "desktop.tauri.native"},
	} {
		got, ok := byID[item.id]
		if !ok || got.Owner != item.owner {
			t.Fatalf("canonical owner for %s missing or changed: %+v", item.id, got)
		}
		if got.ID == "desktop:native-webviews" {
			if !got.NativeOwner || len(got.Actions) != 0 || got.LegacyService != "" {
				t.Fatalf("Rust-native authority was advertised as Go executable: %+v", got)
			}
		} else if got.NativeOwner {
			t.Fatalf("Go-owned component incorrectly marked native: %+v", got)
		}
	}
	if byID["service:completion-manager"].LegacyService != "" ||
		byID["service:completion-notifications"].LegacyService != "" {
		t.Fatal("completion lifecycle incorrectly added to legacy restart service catalog")
	}
	if got := byID["service:background-notifications"]; got.LegacyService != "" && got.LegacyService != "background-notifications" {
		t.Fatalf("background compatibility owner drifted: %+v", got)
	}
	ctx := context.Background()
	a.transitionLifecycle(lifecycleReady, ctx)
	statuses, err := a.componentStatusCandidates("run_authority_proof")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range statuses {
		if item.Target.ID == "desktop:native-webviews" && (item.Target.Ready || item.Target.Phase == statussync.PhaseReady) {
			t.Fatalf("Go runtime readiness implied Rust-native lifecycle readiness: %+v", item.Target)
		}
		if strings.HasPrefix(string(item.Target.ID), "service:completion-") && item.Target.Ready {
			t.Fatalf("runtime lifecycle alone implied completion service readiness: %+v", item.Target)
		}
	}
}

func TestComponentStatusAvailabilityAndStartupReasonCodes(t *testing.T) {
	now := time.Now().UTC()
	for _, tc := range []struct {
		name     string
		state    ComponentAvailability
		enabled  *bool
		observed ownerObservation
		phase    statussync.Phase
		health   statussync.Health
		reason   string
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

func TestOwnerObservationMatrixDoesNotInventReadinessOrExposeActions(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	now := time.Now().UTC()
	for _, tc := range []struct {
		name     string
		state    ComponentAvailability
		observed ownerObservation
		phase    statussync.Phase
		health   statussync.Health
		reason   string
	}{
		{"missing observation", ComponentSupported, ownerObservation{}, statussync.PhaseUnknown, statussync.HealthUnknown, "unknown"},
		{"running without ready", ComponentSupported, ownerObservation{known: true, running: true}, statussync.PhaseRunning, statussync.HealthUnknown, "not_ready"},
		{"degraded owner", ComponentSupported, ownerObservation{known: true, running: true, ready: true, degraded: true}, statussync.PhaseRunning, statussync.HealthDegraded, "not_ready"},
		{"background dependency absent", ComponentSupported, notificationBridgeObservation(true, false, false, true, true), statussync.PhaseRunning, statussync.HealthUnknown, "dependency_unavailable"},
		{"background worker did not start", ComponentSupported, notificationBridgeObservation(false, true, false, true, true), statussync.PhaseFailed, statussync.HealthUnhealthy, "worker_start_failed"},
		{"background still draining", ComponentSupported, notificationBridgeObservation(true, true, true, true, true), statussync.PhaseStopped, statussync.HealthUnknown, "not_ready"},
		{"background owner unconfirmed", ComponentSupported, notificationBridgeObservation(true, true, false, false, true), statussync.PhaseRunning, statussync.HealthUnknown, "not_ready"},
		{"background runtime stopped", ComponentSupported, notificationBridgeObservation(true, true, false, true, false), statussync.PhaseRunning, statussync.HealthUnknown, "not_ready"},
		{"unsupported despite healthy probe", ComponentUnsupported, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseUnsupported, statussync.HealthUnsupported, "unsupported"},
		{"disabled despite healthy probe", ComponentDisabled, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseStopped, statussync.HealthDisabled, "disabled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, err := componentStatus(ComponentDescriptor{
				ID: "service:background-notifications", Kind: statussync.KindService,
				Owner: "notification.BackgroundJobBridge", State: tc.state,
				Actions: []ComponentAction{{Name: statussync.ActionRestart, Supported: true}},
			}, tc.observed, now)
			if err != nil {
				t.Fatal(err)
			}
			if status.Ready || status.Phase != tc.phase || status.Health != tc.health || status.ReasonCode != tc.reason {
				t.Fatalf("unverified owner readiness: %+v", status)
			}
			if len(status.Actions) != 1 || status.Actions[0].Allowed {
				t.Fatalf("status read granted mutation authority: %+v", status.Actions)
			}
		})
	}
}

func TestCompletionAndNativeStatusStayUnobservedInHealthyGoRuntime(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Config: config.NewRuntimeStore(config.Default())}
	a.transitionLifecycle(lifecycleReady, context.Background())
	candidates, err := a.componentStatusCandidates("run_completion_truth")
	if err != nil {
		t.Fatal(err)
	}
	byID := make(map[statussync.TargetID]statussync.Target, len(candidates))
	for _, candidate := range candidates {
		byID[candidate.Target.ID] = candidate.Target
	}
	for _, id := range []statussync.TargetID{
		"service:completion-manager", "service:completion-notifications",
		"service:background-notifications", "desktop:native-webviews",
	} {
		status, exists := byID[id]
		if !exists || status.Ready || status.Health == statussync.HealthHealthy || status.Phase == statussync.PhaseReady {
			t.Fatalf("Go lifecycle asserted owner readiness for %s: %+v", id, status)
		}
		if status.ObservedAt.IsZero() {
			t.Fatalf("missing observation timestamp for %s", id)
		}
		for _, action := range status.Actions {
			if action.Allowed {
				t.Fatalf("unobserved owner %s advertised allowed action: %+v", id, action)
			}
		}
	}
	encoded, err := json.Marshal(candidates)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"CM_CONFIG_DIR", "run_completion_truth/private", "api_key", "password"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatalf("private owner data leaked: %s", forbidden)
		}
	}
}

func TestMixedOwnerFixtureOverRealCatalogKeepsReadyCountBelowCatalogCount(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Config: config.NewRuntimeStore(config.Default())}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	type variant struct {
		name     string
		state    ComponentAvailability
		observed ownerObservation
		phase    statussync.Phase
		health   statussync.Health
		reason   string
		ready    bool
	}
	variants := []variant{
		{"verified ready", ComponentSupported, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseReady, statussync.HealthHealthy, "", true},
		{"running not ready", ComponentSupported, ownerObservation{known: true, running: true}, statussync.PhaseRunning, statussync.HealthUnknown, "not_ready", false},
		{"disabled", ComponentDisabled, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseStopped, statussync.HealthDisabled, "disabled", false},
		{"unsupported", ComponentUnsupported, ownerObservation{known: true, running: true, ready: true}, statussync.PhaseUnsupported, statussync.HealthUnsupported, "unsupported", false},
		{"unobserved", ComponentSupported, ownerObservation{}, statussync.PhaseUnknown, statussync.HealthUnknown, "unknown", false},
		{"failed", ComponentSupported, ownerObservation{known: true, reason: "start_failed"}, statussync.PhaseFailed, statussync.HealthUnhealthy, "start_failed", false},
		{"stale stopped", ComponentSupported, ownerObservation{known: true}, statussync.PhaseStopped, statussync.HealthUnknown, "not_ready", false},
	}
	now := time.Now().UTC()
	var goOwned, ready int
	seen := map[string]int{}
	for _, descriptor := range descriptors {
		if descriptor.NativeOwner || (descriptor.Kind != statussync.KindService && descriptor.Kind != statussync.KindIntegration) {
			continue
		}
		v := variants[goOwned%len(variants)]
		goOwned++
		descriptor.State = v.state
		status, err := componentStatus(descriptor, v.observed, now)
		if err != nil {
			t.Fatalf("%s/%s: %v", descriptor.ID, v.name, err)
		}
		if status.Ready != v.ready || status.Phase != v.phase || status.Health != v.health || status.ReasonCode != v.reason {
			t.Fatalf("%s as %s projected %+v", descriptor.ID, v.name, status)
		}
		if status.Ready {
			ready++
		}
		seen[v.name]++
	}
	if goOwned < len(variants) {
		t.Fatalf("real catalog has only %d Go service/integration rows; fixture needs %d", goOwned, len(variants))
	}
	for _, v := range variants {
		if seen[v.name] == 0 {
			t.Fatalf("fixture never exercised %q", v.name)
		}
	}
	if ready != seen["verified ready"] || ready >= len(descriptors) {
		t.Fatalf("catalog count %d must exceed verified-ready count %d (=%d)", len(descriptors), ready, seen["verified ready"])
	}
}

func TestStatusHubCommittedOwnerTransitionAdvancesRevisionAndForgedCursorForcesResync(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Activity: activity.NewStream()}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub, stop, err := a.AttachStatusHub(ctx, "run_transition")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	scope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator", RunID: "run_transition", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		t.Fatal(err)
	}
	query := func(since string, wait time.Duration) statussync.Response {
		t.Helper()
		got, err := hub.Query(ctx, statussync.HubQuery{Scope: scope, RunID: "run_transition", Targets: []statussync.TargetID{"runtime"}, Since: since, Wait: wait})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	initial := query("", 0)
	if initial.Mode != statussync.ModeFull || len(initial.Targets) != 1 {
		t.Fatalf("initial read is not a full snapshot: %+v", initial)
	}
	// Reading status never commits an owner transition or advances a revision.
	idle := query(initial.Cursor, 20*time.Millisecond)
	if idle.Changed || idle.Revision != initial.Revision {
		t.Fatalf("a status read advanced the hub: %+v", idle)
	}
	a.transitionLifecycle(lifecycleStarting, ctx)
	delta := query(initial.Cursor, time.Second)
	if !delta.Changed || delta.Mode != statussync.ModeDelta || delta.Revision <= initial.Revision ||
		len(delta.Targets) != 1 || delta.Targets[0].Phase != statussync.PhaseStarting {
		t.Fatalf("committed owner transition not delivered as one delta: %+v", delta)
	}
	forged := initial.Cursor[:len(initial.Cursor)-1]
	if strings.HasSuffix(initial.Cursor, "A") {
		forged += "B"
	} else {
		forged += "A"
	}
	resync := query(forged, 0)
	if !resync.ResyncRequired || resync.Mode != statussync.ModeFull || len(resync.Targets) != 1 {
		t.Fatalf("forged cursor did not force a full resync: %+v", resync)
	}
}
