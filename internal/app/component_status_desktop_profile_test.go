package app

import (
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestDesktopProfileDetailsPassStatusValidationInHubFullAndDeltaReads(t *testing.T) {
	const run = "run_desktop_profile"
	hub, err := statussync.NewHub(run, statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(hub.Close)
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator_profile",
		RunID: run, AllTargets: true, IncludeGlobal: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	desc := ComponentDescriptor{
		ID: "integration:chatgpt-web", Kind: statussync.KindIntegration, Owner: "application.ChatGPTWebService",
		State: ComponentSupported, Actions: []ComponentAction{},
	}
	project := func(ready bool, capacity int64) statussync.BoundTarget {
		t.Helper()
		status, err := componentStatus(desc, ownerObservation{
			known: true, running: true,
			details: map[string]int64{"active_count": 1, "capacity": capacity, "profile_ready": boolCounter(ready)},
		}, time.Now().UTC())
		if err != nil {
			t.Fatalf("owner profile details rejected by projection validation: %v", err)
		}
		if status.Details["profile_ready"] != boolCounter(ready) || status.Details["capacity"] != capacity {
			t.Fatalf("profile details were not preserved: %+v", status.Details)
		}
		return statussync.BoundTarget{Target: status, RunID: run}
	}
	if _, _, err := hub.Apply([]statussync.BoundTarget{project(false, 2)}); err != nil {
		t.Fatalf("hub rejected profile status: %v", err)
	}
	full, err := hub.Query(t.Context(), statussync.HubQuery{RunID: run, Scope: scope})
	if err != nil || full.Validate() != nil || len(full.Targets) != 1 {
		t.Fatalf("full read failed validation: %+v %v", full, err)
	}
	if full.Targets[0].Details["profile_ready"] != 0 || full.Targets[0].Details["capacity"] != 2 {
		t.Fatalf("full read lost profile details: %+v", full.Targets[0].Details)
	}
	if _, _, err := hub.Apply([]statussync.BoundTarget{project(true, 3)}); err != nil {
		t.Fatalf("hub rejected changed profile status: %v", err)
	}
	delta, err := hub.Query(t.Context(), statussync.HubQuery{RunID: run, Scope: scope, Since: full.Cursor})
	if err != nil || delta.Validate() != nil || delta.Mode != statussync.ModeDelta || len(delta.Targets) != 1 {
		t.Fatalf("delta read failed validation: %+v %v", delta, err)
	}
	if delta.Targets[0].Details["profile_ready"] != 1 || delta.Targets[0].Details["capacity"] != 3 {
		t.Fatalf("delta lost profile details: %+v", delta.Targets[0].Details)
	}
	invalid := project(true, 3)
	invalid.Target.Details = map[string]int64{"profile_ready": -1}
	if err := invalid.Target.Validate(); err == nil {
		t.Fatal("negative profile counter accepted")
	}
	invalid.Target.Details = map[string]int64{"unlisted_counter": 1}
	if err := invalid.Target.Validate(); err == nil {
		t.Fatal("arbitrary detail key accepted")
	}
}
