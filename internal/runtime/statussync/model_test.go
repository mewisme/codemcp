package statussync

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestTargetIDKindsAndOpaqueIDs(t *testing.T) {
	for _, kind := range []Kind{KindRuntime, KindService, KindUpstream, KindIntegration, KindAgent, KindApproval, KindExecution, KindProcess, KindWorkspace, KindDesktop} {
		local := "ws_01:item:02"
		if kind == KindRuntime {
			local = ""
		}
		id, err := MakeTargetID(kind, local)
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		parsed, gotKind, err := ParseTargetID(string(id))
		if err != nil || id != parsed || gotKind != kind {
			t.Fatalf("%s -> %s %s %v", kind, parsed, gotKind, err)
		}
	}
	for _, invalid := range []string{"", "Runtime", "runtime:any", "upstream", "foo:a", "service:", "service: a", "agent:a/b", "agent:../secret", "agent:a\\b", "agent:a\x00b", "agent:a?x", "workspace:%2e%2e", "service:" + strings.Repeat("a", 257)} {
		if _, _, err := ParseTargetID(invalid); err == nil {
			t.Errorf("invalid target accepted: %q", invalid)
		}
	}
	if _, err := MakeTargetID(KindRuntime, "extra"); err == nil {
		t.Fatal("runtime local ID accepted")
	}
}

func healthyTarget() Target {
	trueValue := true
	return Target{
		ID: "service:tunnel", Kind: KindService, Owner: "tunnel.Client",
		Phase: PhaseReady, Health: HealthHealthy, Ready: true, Enabled: &trueValue,
		Configured: &trueValue, Generation: 3, Revision: 9, ObservedAt: time.Now().UTC(),
		Actions: []Eligibility{{Action: ActionRestart, Supported: true, Allowed: true}},
		Details: map[string]int64{"poll_failures": 0},
	}
}

func TestNotificationLifecycleReasonCodesAreSafeAndExplicit(t *testing.T) {
	for _, reason := range []string{"registration_failed", "worker_start_failed", "dependency_unavailable", "not_ready", "unsupported"} {
		target := healthyTarget()
		target.Ready = false
		target.Phase = PhaseFailed
		target.Health = HealthUnhealthy
		target.ReasonCode = reason
		if err := target.Validate(); err != nil {
			t.Fatalf("reason %q was not a valid sanitized status code: %v", reason, err)
		}
	}
}

func TestTargetStatusMustBeSafeAndConsistent(t *testing.T) {
	base := healthyTarget()
	if err := base.Validate(); err != nil {
		t.Fatal(err)
	}
	mutations := []struct {
		name   string
		change func(*Target)
	}{
		{"wrong kind", func(t *Target) { t.Kind = KindAgent }},
		{"raw reason", func(t *Target) { t.ReasonCode = "OAuth password: secret" }},
		{"raw details", func(t *Target) { t.Details["api_token"] = 1 }},
		{"negative count", func(t *Target) { t.Details["active_count"] = -1 }},
		{"not ready but advertised", func(t *Target) { t.Stale = true }},
		{"health conflict", func(t *Target) { t.Health = HealthDegraded }},
		{"phase conflict", func(t *Target) { t.Phase = PhaseStarting }},
		{"disabled but ready", func(t *Target) { disabled := false; t.Enabled = &disabled }},
		{"unconfigured but ready", func(t *Target) { configured := false; t.Configured = &configured }},
		{"unsupported action", func(t *Target) { t.Actions = []Eligibility{{Action: ActionReset, Allowed: true}} }},
		{"unknown action", func(t *Target) { t.Actions = []Eligibility{{Action: "shutdown", Supported: true}} }},
		{"duplicate action", func(t *Target) { t.Actions = append(t.Actions, t.Actions[0]) }},
		{"operation payload", func(t *Target) { t.OperationID = "bad\nsecret" }},
		{"missing observation", func(t *Target) { t.ObservedAt = time.Time{} }},
	}
	for _, mutation := range mutations {
		t.Run(mutation.name, func(t *testing.T) {
			copy := cloneTarget(base)
			mutation.change(&copy)
			if err := copy.Validate(); err == nil {
				t.Fatal("unsafe projection accepted")
			}
		})
	}
}

func TestExplicitUnsupportedAndDisabledStatusNeverClaimReadiness(t *testing.T) {
	for _, test := range []struct {
		phase  Phase
		health Health
		reason string
	}{
		{PhaseUnsupported, HealthUnsupported, "unsupported"},
		{PhaseStopped, HealthDisabled, "disabled"},
		{PhaseUnknown, HealthUnknown, "unavailable"},
	} {
		item := healthyTarget()
		item.Ready = false
		item.Phase = test.phase
		item.Health = test.health
		item.ReasonCode = test.reason
		if err := item.Validate(); err != nil {
			t.Fatalf("explicit %s state was rejected: %v", test.health, err)
		}
	}
}

func TestStatusWireSchemaNoRawErrorsOrSecrets(t *testing.T) {
	response := Response{
		SchemaVersion: SchemaVersion, RunID: "run_1", Revision: 12, Cursor: "opaque:token",
		Mode: ModeFull, Changed: true, Targets: []Target{healthyTarget()}, Removed: []TargetID{}, Errors: []StatusError{},
	}
	if err := response.Validate(); err != nil {
		t.Fatal(err)
	}
	bytes, err := json.Marshal(response)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{`"schema_version":1`, `"run_id":"run_1"`, `"revision":12`, `"targets":`, `"removed":`, `"errors":`, `"observed_at":`, `"reason_code"`} {
		if field == `"reason_code"` {
			continue /* optional and absent */
		}
		if !strings.Contains(string(bytes), field) {
			t.Errorf("missing status wire field %s", field)
		}
	}
	for _, forbidden := range []string{`"bearer"`, `"token"`, `"prompt"`, `"log"`, `"result_markdown"`, `"last_error"`, `"raw_error"`} {
		if strings.Contains(string(bytes), forbidden) {
			t.Errorf("unsafe field in status wire: %s", forbidden)
		}
	}
	var decoded Response
	if err := json.Unmarshal(bytes, &decoded); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded.Targets[0].Actions, response.Targets[0].Actions) || decoded.SchemaVersion != 1 {
		t.Fatal("status wire round-trip drift")
	}
	bad := response
	bad.SchemaVersion++
	if err := bad.Validate(); err == nil {
		t.Fatal("unknown schema accepted")
	}
	bad = response
	bad.Errors = []StatusError{{Code: "Bearer abc"}}
	if err := bad.Validate(); err == nil {
		t.Fatal("raw error code accepted")
	}
	bad = response
	bad.Cursor = "secret\nheader"
	if err := bad.Validate(); err == nil {
		t.Fatal("unsafe cursor accepted")
	}
	bad = response
	bad.Targets = append([]Target(nil), response.Targets...)
	bad.Targets = append(bad.Targets, response.Targets[0])
	if err := bad.Validate(); err == nil {
		t.Fatal("duplicated target accepted")
	}
	bad = response
	bad.Removed = []TargetID{"service:tunnel"}
	if err := bad.Validate(); err == nil {
		t.Fatal("simultaneously updated and removed target accepted")
	}
	bad = response
	bad.Errors = nil
	if err := bad.Validate(); err == nil {
		t.Fatal("null error array accepted")
	}
}
