package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func negotiatedRulesFixtureContext(f rulesBootstrapFixture, session string) context.Context {
	return WithEffectiveToolSnapshot(WithMCPSessionID(context.Background(), session), "full", f.runtime.List())
}

func TestRulesBootstrapNegotiatedInventoryRequiresBothTools(t *testing.T) {
	for _, tc := range []struct {
		name    string
		schemas []Schema
		want    bool
	}{
		{"both", []Schema{{Name: loadRulesToolName}, {Name: ackRulesToolName}}, true},
		{"load only", []Schema{{Name: loadRulesToolName}}, false},
		{"ack only", []Schema{{Name: ackRulesToolName}}, false},
		{"filtered", []Schema{{Name: "project_context"}, {Name: "write_file"}}, false},
		{"empty", []Schema{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := WithEffectiveToolSnapshot(context.Background(), "filtered", tc.schemas)
			if got := rulesBootstrapNegotiated(ctx); got != tc.want {
				t.Fatalf("negotiated=%t want=%t", got, tc.want)
			}
		})
	}
	if rulesBootstrapNegotiated(context.Background()) {
		t.Fatal("direct internal context unexpectedly negotiated rules")
	}
}

func TestRulesNegotiationBlocksUntilLoadAndAck(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := negotiatedRulesFixtureContext(f, "negotiated-receipt")
	full := f.call(t, ctx, "project_context", map[string]any{"response_mode": "full", "strict_rules": false, "include_git": false, "include_memory": false, "include_skills": false})
	if full.IsError {
		t.Fatalf("full project context failed: %+v", full)
	}
	manifest, ok := full.Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if !ok || !manifest.Strict || manifest.Status != "not_loaded" {
		t.Fatalf("negotiated full context did not enable strict rules: %+v", full.Meta)
	}
	for _, name := range []string{"native_mutation_probe", "write_file"} {
		args := map[string]any{}
		if name == "write_file" {
			args = map[string]any{"path": "denied.ts", "content": "blocked"}
		}
		result := f.call(t, ctx, name, args)
		if !result.IsError || !strings.Contains(result.Content[0].Text, "rules acknowledgement required") {
			t.Fatalf("%s bypassed negotiated rules gate: %+v", name, result)
		}
	}
	if _, err := os.Stat(filepath.Join(f.root, "denied.ts")); !os.IsNotExist(err) {
		t.Fatalf("blocked mutation created a file: %v", err)
	}
	for _, name := range []string{"native_read_probe", "load_path_rules"} {
		args := map[string]any{}
		if name == "load_path_rules" {
			args["path"] = "denied.ts"
		}
		if result := f.call(t, ctx, name, args); result.IsError {
			t.Fatalf("bootstrap/read-only tool %s blocked: %+v", name, result)
		}
	}
	snapshot := f.load(t, ctx, "")
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("acknowledgement rejected: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("acknowledged mutation blocked: %+v", result)
	}
	if result := f.call(t, ctx, "write_file", map[string]any{"path": "allowed.ts", "content": "ok"}); result.IsError {
		t.Fatalf("acknowledged file write blocked: %+v", result)
	}
}

func TestRulesNegotiationStaleRevisionFailsClosed(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := negotiatedRulesFixtureContext(f, "negotiated-stale")
	snapshot := f.load(t, ctx, "")
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("initial ack failed: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("initial mutation denied: %+v", result)
	}
	if err := os.WriteFile(filepath.Join(f.rulesDir, "general.md"), []byte("Updated mandatory policy"), 0644); err != nil {
		t.Fatal(err)
	}
	result := f.call(t, ctx, "native_mutation_probe", nil)
	if !result.IsError || !strings.Contains(result.Content[0].Text, "rules acknowledgement required") {
		t.Fatalf("stale rules accepted: %+v", result)
	}
	if ack := f.ack(t, ctx, snapshot); !ack.IsError {
		t.Fatalf("stale acknowledgement accepted: %+v", ack)
	}
	current := f.load(t, ctx, "")
	if current.Revision == snapshot.Revision {
		t.Fatal("new rules revision unchanged")
	}
	if result := f.ack(t, ctx, current); result.IsError {
		t.Fatalf("new acknowledgement rejected: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("new receipt did not authorize mutation: %+v", result)
	}
}

func TestRulesNegotiationMissingIdentityFailsClosed(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithEffectiveToolSnapshot(context.Background(), "full", f.runtime.List())
	if result := f.call(t, ctx, "native_read_probe", nil); result.IsError {
		t.Fatalf("untrusted read-only tool rejected: %+v", result)
	}
	if result := f.call(t, ctx, "project_context", map[string]any{"response_mode": "full", "include_git": false, "include_memory": false, "include_skills": false}); !result.IsError || !strings.Contains(result.Content[0].Text, "trusted session identity") {
		t.Fatalf("untrusted negotiated full context was accepted: %+v", result)
	}
	result := f.call(t, ctx, "native_mutation_probe", nil)
	if !result.IsError || !strings.Contains(result.Content[0].Text, "trusted session identity") {
		t.Fatalf("untrusted negotiated mutation not rejected: %+v", result)
	}
	result = f.call(t, ctx, "project_context", map[string]any{"plan_execution": true, "include_git": false})
	if !result.IsError || !strings.Contains(result.Content[0].Text, "trusted session identity") {
		t.Fatalf("untrusted negotiated plan binding not rejected: %+v", result)
	}
}

func TestRulesNegotiationPlanBindingRequiresReceipt(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := negotiatedRulesFixtureContext(f, "negotiated-plan")
	result := f.call(t, ctx, "project_context", map[string]any{"response_mode": "full", "strict_rules": false, "plan_execution": true, "include_git": false})
	if !result.IsError || !strings.Contains(result.Content[0].Text, "rules acknowledgement required") {
		t.Fatalf("negotiated plan binding bypassed rules gate: %+v", result)
	}
}

func TestRulesNegotiationLegacyAndDirectCallsRemainCompatible(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	for _, tc := range []struct {
		name string
		ctx  context.Context
	}{
		{"direct", WithMCPSessionID(context.Background(), "legacy-direct")},
		{"filtered", WithEffectiveToolSnapshot(WithMCPSessionID(context.Background(), "legacy-filtered"), "filtered", []Schema{{Name: "project_context"}, {Name: "native_mutation_probe"}})},
		{"load-only", WithEffectiveToolSnapshot(WithMCPSessionID(context.Background(), "legacy-load-only"), "filtered", []Schema{{Name: loadRulesToolName}, {Name: "native_mutation_probe"}})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if result := f.call(t, tc.ctx, "native_mutation_probe", nil); result.IsError {
				t.Fatalf("legacy mutation unexpectedly gated: %+v", result)
			}
			if f.runtime.RulesBootstrap.strict(tc.ctx, f.workspaceID) {
				t.Fatal("legacy call enabled strict rules")
			}
		})
	}
}

func TestRulesNegotiationTrustedControllerReceipt(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithEffectiveToolSnapshot(WithTrustedControllerID(context.Background(), "openai:verified-controller"), "full", f.runtime.List())
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatalf("controller mutation did not require a receipt: %+v", result)
	}
	snapshot := f.load(t, ctx, "")
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("trusted controller acknowledgement failed: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("trusted controller receipt rejected: %+v", result)
	}
}

func TestRulesNegotiationUnavailableBootstrapFailsClosed(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := negotiatedRulesFixtureContext(f, "negotiated-no-store")
	f.runtime.RulesBootstrap = nil
	if result := f.call(t, ctx, "native_read_probe", nil); result.IsError {
		t.Fatalf("read-only call unexpectedly denied: %+v", result)
	}
	result := f.call(t, ctx, "native_mutation_probe", nil)
	if !result.IsError || !strings.Contains(result.Content[0].Text, "bootstrap unavailable") {
		t.Fatalf("mutation accepted without rules store: %+v", result)
	}
}
