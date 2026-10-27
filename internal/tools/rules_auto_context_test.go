package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/instructioncontext"
)

func TestProjectContextNegotiatedDefaultLazyRulesKeepsTextCompatibility(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithEffectiveToolSnapshot(WithMCPSessionID(context.Background(), "auto-lazy"), "negotiated", f.runtime.Registry.ListSchemas())
	args := map[string]any{"include_git": false, "include_memory": false, "include_skills": false, "strict_rules": false}
	result := f.call(t, ctx, "project_context", args)
	if result.IsError || len(result.Content) != 1 || result.Content[0].Type != "text" || result.Content[0].Text == "" {
		t.Fatalf("auto-selected lazy rules must return text-compatible JSON: %+v", result)
	}
	project, ok := result.StructuredContent.(ProjectContextResult)
	if !ok || project.InstructionContext.ResponseMode != instructioncontext.ResponseLazyRules || project.InstructionContext.Manifest == nil {
		t.Fatalf("auto-selected response mode=%+v", result.StructuredContent)
	}
	if len(project.InstructionContext.Manifest.RuleMetadata) != 1 || len(project.InstructionContext.Rules) != 1 {
		t.Fatalf("lazy rules manifest lost rule metadata: %+v", project.InstructionContext.Manifest)
	}
	if !strings.Contains(result.Content[0].Text, "load_rules") || !strings.Contains(result.Content[0].Text, "ack_rules") {
		t.Fatal("text-only client received no rules bootstrap instructions")
	}
	for _, secret := range []string{"Always read the full policy", "TypeScript policy", "Go policy"} {
		if strings.Contains(result.Content[0].Text, secret) {
			t.Fatalf("text-only payload leaked rule body %q", secret)
		}
	}
	for _, rule := range project.InstructionContext.Rules {
		if rule.Content != "" {
			t.Fatalf("lazy response retained rule body: %+v", rule)
		}
	}
	var textProject ProjectContextResult
	if err := json.Unmarshal([]byte(result.Content[0].Text), &textProject); err != nil {
		t.Fatalf("text representation is not JSON: %v", err)
	}
	if textProject.InstructionContext.ResponseMode != instructioncontext.ResponseLazyRules ||
		textProject.InstructionContext.Manifest == nil ||
		!strings.Contains(textProject.InstructionContext.InstructionsText, "load_rules") {
		t.Fatal("text-only client cannot read the lazy rules reminder and manifest")
	}
	manifest, ok := result.Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if !ok || !manifest.Strict || manifest.Status != "not_loaded" {
		t.Fatalf("negotiated default did not activate strict rules: %+v", result.Meta)
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); !probe.IsError {
		t.Fatal("negotiated default allowed mutation before receipt")
	}
	snapshot := f.load(t, ctx, "")
	if ack := f.ack(t, ctx, snapshot); ack.IsError {
		t.Fatalf("rules acknowledgement failed: %+v", ack)
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); probe.IsError {
		t.Fatalf("negotiated default blocked mutation after receipt: %+v", probe)
	}
}

func TestProjectContextNegotiatedStatelessAutoLazyRulesReadOnly(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithEffectiveToolSnapshot(context.Background(), "stateless", f.runtime.Registry.ListSchemas())
	args := map[string]any{"include_git": false, "include_memory": false, "include_skills": false}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError || !strings.Contains(result.Content[0].Text, "trusted session identity") {
		t.Fatalf("anonymous negotiated mutation passed without a receipt: %+v", result)
	}
	result := f.call(t, ctx, "project_context", args)
	if result.IsError || len(result.Content) != 1 || result.Content[0].Type != "text" {
		t.Fatalf("anonymous negotiated context must remain text-compatible: %+v", result)
	}
	project, ok := result.StructuredContent.(ProjectContextResult)
	if !ok || project.InstructionContext.ResponseMode != instructioncontext.ResponseLazyRules || project.InstructionContext.Manifest == nil {
		t.Fatalf("anonymous negotiated response lost lazy rules: %+v", result.StructuredContent)
	}
	if len(project.InstructionContext.Manifest.RuleMetadata) != 1 || len(project.InstructionContext.Rules) != 1 {
		t.Fatalf("anonymous rules metadata missing: %+v", project.InstructionContext)
	}
	manifest, ok := result.Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if !ok || manifest.Strict || manifest.Status != "not_loaded" || manifest.Revision == "" || manifest.Count != 3 {
		t.Fatalf("anonymous bootstrap must advertise rules without a session receipt: %+v", result.Meta)
	}
	if f.runtime.RulesBootstrap.strict(ctx, f.workspaceID) {
		t.Fatal("anonymous read unexpectedly activated strict session state")
	}
	args["strict_rules"] = false
	if refresh := f.call(t, ctx, "project_context", args); refresh.IsError || refresh.Meta["rules_bootstrap"].(rulesBootstrapManifest).Strict {
		t.Fatalf("explicit strict_rules=false changed anonymous read-only negotiation: %+v", refresh)
	}
	var textProject ProjectContextResult
	if err := json.Unmarshal([]byte(result.Content[0].Text), &textProject); err != nil {
		t.Fatalf("anonymous context JSON: %v", err)
	}
	if textProject.InstructionContext.Manifest == nil || !strings.Contains(textProject.InstructionContext.InstructionsText, "load_rules") || !strings.Contains(textProject.InstructionContext.InstructionsText, "ack_rules") {
		t.Fatal("anonymous text client cannot discover the rules bootstrap instructions")
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, rule := range project.InstructionContext.Rules {
		if rule.Content != "" {
			t.Fatalf("anonymous lazy rules disclosed a body: %+v", rule)
		}
	}
	for _, body := range []string{"Always read the full policy", "TypeScript policy", "Go policy"} {
		if strings.Contains(string(data), body) {
			t.Fatalf("anonymous negotiated response leaked rules content %q", body)
		}
	}
	if read := f.call(t, ctx, "native_read_probe", nil); read.IsError {
		t.Fatalf("anonymous read-only tool was denied: %+v", read)
	}
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"native_mutation_probe", nil},
		{"write_file", map[string]any{"path": "denied.txt", "content": "denied"}},
		{"project_context", map[string]any{"plan_execution": true, "include_git": false}},
	} {
		if denied := f.call(t, ctx, tc.name, tc.args); !denied.IsError || !strings.Contains(denied.Content[0].Text, "trusted session identity") {
			t.Fatalf("stateless %s bypassed negotiated mutation gate: %+v", tc.name, denied)
		}
	}
	if _, err := os.Stat(filepath.Join(f.root, "denied.txt")); !os.IsNotExist(err) {
		t.Fatalf("anonymous write reached the filesystem: %v", err)
	}
}

func TestProjectContextStatelessExplicitModesAndLegacyUnchanged(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithEffectiveToolSnapshot(context.Background(), "stateless", f.runtime.Registry.ListSchemas())
	for _, args := range []map[string]any{
		{"strict_rules": true},
		{"response_mode": "lazy_rules", "strict_rules": false},
		{"response_mode": "full", "strict_rules": false},
	} {
		result := f.call(t, ctx, "project_context", args)
		if !result.IsError || !strings.Contains(result.Content[0].Text, "trusted session identity") {
			t.Fatalf("explicit anonymous strict contract changed for %+v: %+v", args, result)
		}
	}
	legacy := f.call(t, context.Background(), "project_context", map[string]any{"include_git": false, "include_memory": false, "include_skills": false})
	if legacy.IsError || len(legacy.Content) != 1 || !strings.Contains(legacy.Content[0].Text, "Always read the full policy") {
		t.Fatalf("legacy stateless full response changed: %+v", legacy)
	}
	project := legacy.StructuredContent.(ProjectContextResult)
	if project.InstructionContext.ResponseMode != "" || project.InstructionContext.Manifest != nil || legacy.Meta["rules_bootstrap"].(rulesBootstrapManifest).Strict {
		t.Fatalf("legacy stateless mode unexpectedly enabled negotiation: %+v", legacy)
	}
}

func TestProjectContextFilteredAndLegacyDefaultRemainFull(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	args := map[string]any{"include_git": false, "include_memory": false, "include_skills": false}
	onlyLoad := []Schema{}
	onlyAck := []Schema{}
	for _, schema := range f.runtime.Registry.ListSchemas() {
		switch schema.Name {
		case "project_context":
			onlyLoad = append(onlyLoad, schema)
			onlyAck = append(onlyAck, schema)
		case loadRulesToolName:
			onlyLoad = append(onlyLoad, schema)
		case ackRulesToolName:
			onlyAck = append(onlyAck, schema)
		}
	}
	for _, name := range []string{"no-snapshot", "load-only", "ack-only", "nil-tools"} {
		t.Run(name, func(t *testing.T) {
			ctx := WithMCPSessionID(context.Background(), "legacy-"+name)
			switch name {
			case "load-only":
				ctx = WithEffectiveToolSnapshot(ctx, "filtered", onlyLoad)
			case "ack-only":
				ctx = WithEffectiveToolSnapshot(ctx, "filtered", onlyAck)
			case "nil-tools":
				ctx = WithEffectiveToolSnapshot(ctx, "filtered", nil)
			}
			result := f.call(t, ctx, "project_context", args)
			if result.IsError || len(result.Content) == 0 || result.Content[0].Text == "" {
				t.Fatalf("legacy full JSON missing: %+v", result)
			}
			project := result.StructuredContent.(ProjectContextResult)
			if project.InstructionContext.ResponseMode != "" || project.InstructionContext.Manifest != nil ||
				!strings.Contains(project.InstructionContext.InstructionsText, "Always read the full policy") {
				t.Fatalf("legacy response unexpectedly switched modes: %+v", project.InstructionContext)
			}
			if manifest := result.Meta["rules_bootstrap"].(rulesBootstrapManifest); manifest.Strict {
				t.Fatal("client missing a bootstrap tool was forced into strict mode")
			}
		})
	}
}

func TestProjectContextExplicitFullAvailableUnderNegotiation(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithEffectiveToolSnapshot(WithMCPSessionID(context.Background(), "negotiated-explicit-full"), "negotiated", f.runtime.Registry.ListSchemas())
	result := f.call(t, ctx, "project_context", map[string]any{
		"response_mode": "full", "strict_rules": false, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if result.IsError || len(result.Content) == 0 || !strings.Contains(result.Content[0].Text, "Always read the full policy") {
		t.Fatalf("explicit full did not preserve JSON rule bodies: %+v", result)
	}
	project := result.StructuredContent.(ProjectContextResult)
	if project.InstructionContext.ResponseMode != "" || project.InstructionContext.Manifest != nil {
		t.Fatalf("explicit full switched response shape: %+v", project.InstructionContext)
	}
	if manifest := result.Meta["rules_bootstrap"].(rulesBootstrapManifest); !manifest.Strict {
		t.Fatal("explicit full disabled negotiated rules acknowledgement")
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); !probe.IsError {
		t.Fatal("negotiated explicit full bypassed strict receipt")
	}
}
