package statussync

import (
	"errors"
	"reflect"
	"testing"
)

func bound(id TargetID, workspaceID, runID string) BoundTarget {
	item := healthyTarget()
	item.ID = id
	_, kind, err := ParseTargetID(string(id))
	if err != nil {
		panic(err)
	}
	item.Kind = kind
	item.Ready = false
	item.Phase = PhaseUnknown
	item.Health = HealthUnknown
	item.Actions = nil
	return BoundTarget{Target: item, WorkspaceID: workspaceID, RunID: runID}
}

func TestStatusScopeCannotBeImplicitlyPrivileged(t *testing.T) {
	for _, grant := range []Grant{
		{}, {SubjectKind: SubjectDesktopOperator, PrincipalID: "viewer", RunID: "run_a"},
		{SubjectKind: SubjectDesktopOperator, PrincipalID: "viewer", RunID: "run_a", AllTargets: true},
		{SubjectKind: SubjectDesktopOperator, PrincipalID: "viewer", RunID: "run_a", TargetIDs: []TargetID{"agent:a"}},
		{SubjectKind: SubjectRuntimeOperator, PrincipalID: "bad ID", RunID: "run_a", AllTargets: true, IncludeGlobal: true},
		{SubjectKind: SubjectDesktopOperator, PrincipalID: "viewer", RunID: "run_a", WorkspaceIDs: []string{"../secret"}, AllTargets: true},
		{SubjectKind: SubjectDesktopOperator, PrincipalID: "viewer", RunID: "run_a", TargetIDs: []TargetID{"evil:id"}, IncludeGlobal: true},
		{SubjectKind: SubjectManagedAgent, PrincipalID: "agent_a", RunID: "run_a", WorkspaceIDs: []string{"ws_a"}, AllTargets: true, ClaimActive: true, ClaimGeneration: 1, AgentID: "agent_a"},
		{SubjectKind: SubjectManagedAgent, PrincipalID: "agent_a", RunID: "run_a", WorkspaceIDs: []string{"ws_a"}, ClaimGeneration: 1, AgentID: "agent_a", TargetIDs: []TargetID{"agent:agent_a"}},
		{SubjectKind: SubjectManagedAgent, PrincipalID: "agent_a", RunID: "run_a", WorkspaceIDs: []string{"ws_a"}, ClaimActive: true, AgentID: "agent_a", TargetIDs: []TargetID{"agent:agent_a"}},
	} {
		if _, err := NewScope(grant); err == nil {
			t.Errorf("untrusted/missing grant accepted: %+v", grant)
		}
	}
}

func TestStatusScopeSelectPreventsCrossWorkspaceTargetAndRunLeaks(t *testing.T) {
	scope, err := NewScope(Grant{SubjectKind: SubjectDesktopOperator, PrincipalID: "desktop_session_a", RunID: "run_a", WorkspaceIDs: []string{"ws_a"}, AllTargets: true})
	if err != nil {
		t.Fatal(err)
	}
	items := []BoundTarget{
		bound("agent:agent_a", "ws_a", "run_a"),
		bound("agent:agent_b", "ws_b", "run_a"),
		bound("agent:agent_old", "ws_a", "run_old"),
		bound("approval:request_a", "ws_a", "run_a"),
		bound("service:tunnel", "", "run_a"),
		bound("workspace:ws_b", "ws_a", "run_a"), // forged owner association
	}
	got, err := scope.Select("run_a", "", nil, items)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]TargetID, 0, len(got))
	for _, target := range got {
		ids = append(ids, target.ID)
	}
	if !reflect.DeepEqual(ids, []TargetID{"agent:agent_a", "approval:request_a"}) {
		t.Fatalf("cross-scope status leaked: %v", ids)
	}
	for _, name := range []TargetID{"agent:agent_b", "agent:nonexistent", "agent:agent_old", "service:tunnel", "workspace:ws_b"} {
		_, err := scope.Select("run_a", "", []TargetID{name}, items)
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s existence leaked: %v", name, err)
		}
	}
	for _, workspace := range []string{"ws_b", "nonexistent"} {
		_, err := scope.Select("run_a", workspace, nil, items)
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("workspace %s existence leaked: %v", workspace, err)
		}
	}
	if _, err := scope.Select("run_old", "", nil, items); err == nil {
		t.Fatal("previous run accepted")
	}
	filtered, err := scope.Select("run_a", "ws_a", []TargetID{"agent:agent_a"}, items)
	if err != nil || len(filtered) != 1 {
		t.Fatalf("legitimate filtered scope blocked: %v %v", filtered, err)
	}
}

func TestStatusScopeExactTargetGrantAndImmutableProjection(t *testing.T) {
	scope, err := NewScope(Grant{SubjectKind: SubjectRuntimeOperator, PrincipalID: "user_a", RunID: "run_a", WorkspaceIDs: []string{"ws_a"}, IncludeGlobal: true, TargetIDs: []TargetID{"agent:a", "service:tunnel"}})
	if err != nil {
		t.Fatal(err)
	}
	items := []BoundTarget{bound("agent:a", "ws_a", "run_a"), bound("agent:b", "ws_a", "run_a"), bound("service:tunnel", "", "run_a")}
	got, err := scope.Select("run_a", "", nil, items)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "agent:a" || got[1].ID != "service:tunnel" {
		t.Fatalf("grant leaked: %+v", got)
	}
	_, err = scope.Select("run_a", "", []TargetID{"agent:b"}, items)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("narrow target grant leaked: %v", err)
	}
	got[0].Details["poll_failures"] = 55
	*got[0].Enabled = false
	if items[0].Target.Details["poll_failures"] != 0 || !*items[0].Target.Enabled {
		t.Fatal("projection aliased owner state")
	}
	for _, selector := range [][]TargetID{{"agent:a", "agent:a"}, {"invalid"}} {
		if _, err := scope.Select("run_a", "", selector, items); err == nil {
			t.Fatal("invalid selector accepted")
		}
	}
	tooMany := make([]TargetID, 101)
	for i := range tooMany {
		tooMany[i] = "agent:a"
	}
	if _, err := scope.Select("run_a", "", tooMany, items); err == nil {
		t.Fatal("unbounded selectors accepted")
	}
}

func TestManagedAgentClaimNeverPromotesAcrossOwnerOrGeneration(t *testing.T) {
	claimActive := true
	scope, err := NewScope(Grant{
		SubjectKind: SubjectManagedAgent, PrincipalID: "verified_claim_a", RunID: "run_1",
		WorkspaceIDs: []string{"ws_a"}, TargetIDs: []TargetID{"agent:a", "agent:b", "approval:own"},
		AgentID: "a", ClaimGeneration: 7, ClaimActive: true,
		ClaimStillValid: func(agent string, generation uint64) bool { return claimActive && agent == "a" && generation == 7 },
	})
	if err != nil {
		t.Fatal(err)
	}
	owned := bound("agent:a", "ws_a", "run_1")
	owned.AgentID, owned.ClaimGeneration = "a", 7
	other := bound("agent:b", "ws_a", "run_1")
	other.AgentID, other.ClaimGeneration = "b", 7
	stale := bound("approval:own", "ws_a", "run_1")
	stale.AgentID, stale.ClaimGeneration = "a", 6
	got, err := scope.Select("run_1", "ws_a", nil, []BoundTarget{owned, other, stale})
	if err != nil || len(got) != 1 || got[0].ID != "agent:a" {
		t.Fatalf("managed claim leaked: %v %v", got, err)
	}
	for _, id := range []TargetID{"agent:b", "approval:own", "agent:missing"} {
		_, err := scope.Select("run_1", "ws_a", []TargetID{id}, []BoundTarget{owned, other, stale})
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("managed claim revealed %s: %v", id, err)
		}
	}
	claimActive = false
	if _, err := scope.Select("run_1", "ws_a", []TargetID{"agent:a"}, []BoundTarget{owned}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("revoked managed-agent claim reused a status scope: %v", err)
	}
}
