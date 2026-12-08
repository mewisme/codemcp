package statussync

import (
	"context"
	"testing"
	"time"
)

func TestScopeKeepsProjectedActionPermissionOnlyForOperators(t *testing.T) {
	const run = "run_action_scope"
	bound := BoundTarget{
		RunID: run, WorkspaceID: "ws_a", AgentID: "agent_a", ClaimGeneration: 1,
		Target: Target{
			ID: "service:tunnel", Kind: KindService, Owner: "tunnel.Client",
			Phase: PhaseReady, Health: HealthHealthy, Ready: true, ObservedAt: time.Now().UTC(),
			Actions: []Eligibility{{Action: ActionRestart, Supported: true, Allowed: true}},
		},
	}
	hub, err := NewHub(run, HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(hub.Close)
	if _, _, err := hub.Apply([]BoundTarget{bound}); err != nil {
		t.Fatal(err)
	}
	operator, err := NewScope(Grant{SubjectKind: SubjectDesktopOperator, PrincipalID: "operator_a", RunID: run, WorkspaceIDs: []string{"ws_a"}, AllTargets: true})
	if err != nil {
		t.Fatal(err)
	}
	agent, err := NewScope(Grant{
		SubjectKind: SubjectManagedAgent, PrincipalID: "agent_principal", RunID: run, WorkspaceIDs: []string{"ws_a"},
		AllTargets: false, TargetIDs: []TargetID{"service:tunnel"},
		AgentID: "agent_a", ClaimGeneration: 1, ClaimActive: true, ClaimStillValid: func(string, uint64) bool { return true },
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		scope Scope
		want  bool
	}{"operator": {operator, true}, "managed agent": {agent, false}} {
		selected, err := test.scope.Select(run, "", []TargetID{"service:tunnel"}, []BoundTarget{bound})
		if err != nil || len(selected) != 1 || selected[0].Actions[0].Allowed != test.want {
			t.Fatalf("%s Select permission=%+v err=%v", name, selected, err)
		}
		full, err := hub.Query(context.Background(), HubQuery{RunID: run, Scope: test.scope, Targets: []TargetID{"service:tunnel"}})
		if err != nil || len(full.Targets) != 1 || full.Targets[0].Actions[0].Allowed != test.want {
			t.Fatalf("%s hub permission=%+v err=%v", name, full, err)
		}
	}
	if !bound.Target.Actions[0].Allowed {
		t.Fatal("scope projection mutated the canonical hub candidate")
	}
}
