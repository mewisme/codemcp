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

func TestProjectContextResponseModeManifestDeltaReconstruction(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "response-mode-cache")
	options := map[string]any{"include_git": false, "include_memory": false, "include_skills": false}
	fullResult := f.call(t, ctx, "project_context", options)
	if fullResult.IsError || len(fullResult.Content) == 0 || fullResult.Content[0].Text == "" {
		t.Fatalf("legacy full result=%+v", fullResult)
	}
	full := fullResult.StructuredContent.(ProjectContextResult).InstructionContext

	manifestArgs := map[string]any{"response_mode": "manifest", "include_git": false, "include_memory": false, "include_skills": false}
	manifestResult := f.call(t, ctx, "project_context", manifestArgs)
	if manifestResult.IsError || len(manifestResult.Content) != 0 {
		t.Fatalf("manifest must be compact structured output: %+v", manifestResult)
	}
	manifest := manifestResult.StructuredContent.(ProjectContextResult).InstructionContext
	if manifest.Manifest == nil || manifest.ResponseMode != instructioncontext.ResponseManifest || manifest.InstructionsText != "" {
		t.Fatalf("manifest response=%+v", manifest)
	}
	for _, block := range manifest.Manifest.Blocks {
		if block.Title == "Always-on rules" {
			if block.Content == "" || block.Structured {
				t.Fatalf("rule block was not supplied for reconstruction: %+v", block)
			}
		} else if !block.Structured || block.Content != "" {
			t.Fatalf("non-rule block was not projected from structured context: %+v", block)
		}
	}
	if err := instructioncontext.RestoreResponse(&manifest, nil); err != nil {
		t.Fatalf("manifest reconstruction: %v", err)
	}
	if manifest.InstructionsText != full.InstructionsText || len(manifest.Rules) != len(full.Rules) {
		t.Fatal("manifest reconstruction differs from full instructions")
	}
	for index, rule := range full.Rules {
		if manifest.Rules[index].Content != rule.Content {
			t.Fatalf("rule %d reconstruction changed", index)
		}
	}

	deltaArgs := map[string]any{"response_mode": "delta", "include_git": false, "include_memory": false, "include_skills": false}
	initialResult := f.call(t, ctx, "project_context", deltaArgs)
	if initialResult.IsError || len(initialResult.Content) != 0 {
		t.Fatalf("initial delta must be compact structured output: %+v", initialResult)
	}
	initial := initialResult.StructuredContent.(ProjectContextResult).InstructionContext
	cache := make(map[string]string, len(initial.Manifest.Blocks))
	revisions := make(map[string]any, len(initial.Manifest.Blocks))
	for _, block := range initial.Manifest.Blocks {
		if block.Content == "" || block.Unchanged {
			t.Fatalf("initial delta missing canonical block: %+v", block)
		}
		cache[block.Title] = block.Content
		revisions[block.Title] = block.Revision
	}
	deltaArgs["known_block_revisions"] = revisions
	cachedResult := f.call(t, ctx, "project_context", deltaArgs)
	if cachedResult.IsError || len(cachedResult.Content) != 0 {
		t.Fatalf("cached delta response=%+v", cachedResult)
	}
	cached := cachedResult.StructuredContent.(ProjectContextResult).InstructionContext
	for _, block := range cached.Manifest.Blocks {
		if !block.Unchanged || block.Content != "" {
			t.Fatalf("cached block was not omitted: %+v", block)
		}
	}
	missing := cached
	if err := instructioncontext.RestoreResponse(&missing, map[string]string{}); err == nil {
		t.Fatal("missing client cache unexpectedly reconstructed")
	}
	corrupt := make(map[string]string, len(cache))
	for key, content := range cache {
		corrupt[key] = content
	}
	for key := range corrupt {
		corrupt[key] += "tampered"
		break
	}
	broken := cached
	if err := instructioncontext.RestoreResponse(&broken, corrupt); err == nil {
		t.Fatal("corrupt client cache unexpectedly reconstructed")
	}
	if err := instructioncontext.RestoreResponse(&cached, cache); err != nil || cached.InstructionsText != full.InstructionsText {
		t.Fatalf("cached delta restoration failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(f.rulesDir, "general.md"), []byte("Updated policy body"), 0644); err != nil {
		t.Fatal(err)
	}
	changed := f.call(t, ctx, "project_context", deltaArgs).StructuredContent.(ProjectContextResult).InstructionContext
	foundChangedRules := false
	for _, block := range changed.Manifest.Blocks {
		if block.Title == "Always-on rules" {
			foundChangedRules = !block.Unchanged && strings.Contains(block.Content, "Updated policy body")
		}
	}
	if !foundChangedRules {
		t.Fatal("stale cache hid modified rules")
	}
}

func TestProjectContextLazyRulesCannotBypassStrictAcknowledgement(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "lazy-response")
	args := map[string]any{"response_mode": "lazy_rules", "strict_rules": false, "include_git": false, "include_memory": false, "include_skills": false}
	if result := f.call(t, context.Background(), "project_context", args); !result.IsError || !strings.Contains(result.Content[0].Text, "trusted session identity") {
		t.Fatalf("anonymous lazy rules unexpectedly accepted: %+v", result)
	}
	bootstrapAttempt := map[string]any{"response_mode": "lazy_rules", "strict_rules": false, "plan_execution": true}
	if result := f.call(t, ctx, "project_context", bootstrapAttempt); !result.IsError || !strings.Contains(result.Content[0].Text, "first be enabled") {
		t.Fatalf("initial lazy plan binding unexpectedly allowed: %+v", result)
	}
	result := f.call(t, ctx, "project_context", args)
	if result.IsError || len(result.Content) != 0 {
		t.Fatalf("lazy mode must be compact structured output: %+v", result)
	}
	project := result.StructuredContent.(ProjectContextResult)
	if project.InstructionContext.ResponseMode != instructioncontext.ResponseLazyRules || project.InstructionContext.Manifest == nil || project.InstructionContext.Manifest.RulesRevision == "" {
		t.Fatalf("missing lazy rules manifest: %+v", project.InstructionContext)
	}
	manifest, ok := result.Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if !ok || !manifest.Strict || manifest.Status != "not_loaded" {
		t.Fatalf("lazy rules did not automatically enable strict gate: %+v", result.Meta)
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"Always read the full policy", "TypeScript policy", "Go policy"} {
		if strings.Contains(string(data), secret) {
			t.Fatalf("lazy response disclosed rule body %q", secret)
		}
	}
	for _, rule := range project.InstructionContext.Rules {
		if rule.Content != "" {
			t.Fatalf("lazy rules content not omitted: %+v", rule)
		}
	}
	if len(project.InstructionContext.Manifest.RuleMetadata) != len(project.InstructionContext.Rules) || !strings.Contains(project.InstructionContext.InstructionsText, "load_rules") {
		t.Fatal("lazy rules response lacks actionable manifest metadata")
	}
	if err := instructioncontext.RestoreResponse(&project.InstructionContext, nil); err == nil {
		t.Fatal("lazy rules were reconstructed without load_rules")
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); !probe.IsError {
		t.Fatal("mutation allowed before rules acknowledgement")
	}
	if probe := f.call(t, ctx, "write_file", map[string]any{"path": "blocked.txt", "content": "bad"}); !probe.IsError {
		t.Fatal("write_file allowed before acknowledgement")
	}
	if _, err := os.Stat(filepath.Join(f.root, "blocked.txt")); !os.IsNotExist(err) {
		t.Fatalf("blocked mutation reached filesystem: %v", err)
	}
	if other := f.call(t, ctx, "project_context", map[string]any{"response_mode": "delta", "strict_rules": false, "known_block_revisions": map[string]any{"Always-on rules": "sha256:" + strings.Repeat("a", 64)}, "include_git": false}); other.IsError {
		t.Fatalf("delta refresh failed: %+v", other)
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); !probe.IsError {
		t.Fatal("delta cache hints bypassed persisted strict gate")
	}
	snapshot := f.load(t, ctx, "")
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("acknowledgement failed: %+v", result)
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); probe.IsError {
		t.Fatalf("acknowledged mutation blocked: %+v", probe)
	}
	after := f.call(t, ctx, "project_context", args)
	if after.IsError || !after.Meta["rules_bootstrap"].(rulesBootstrapManifest).Strict || after.Meta["rules_bootstrap"].(rulesBootstrapManifest).Status != "acknowledged" {
		t.Fatalf("rules gate or receipts not preserved: %+v", after.Meta)
	}
	if err := os.WriteFile(filepath.Join(f.rulesDir, "general.md"), []byte("Changed policy body"), 0644); err != nil {
		t.Fatal(err)
	}
	if probe := f.call(t, ctx, "native_mutation_probe", nil); !probe.IsError {
		t.Fatal("stale acknowledgement unexpectedly allowed mutation")
	}
}

func TestProjectContextResponseModeInputValidationAndLegacy(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "response-validation")
	schema, ok := f.runtime.Registry.Schema("project_context")
	if !ok {
		t.Fatal("missing public project_context schema")
	}
	var input struct {
		Properties map[string]map[string]any `json:"properties"`
	}
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	mode := input.Properties["response_mode"]
	expected := []string{"full", "manifest", "delta", "lazy_rules"}
	values, ok := mode["enum"].([]any)
	if !ok || len(values) != len(expected) {
		t.Fatalf("response_mode enum=%+v", mode)
	}
	for index, value := range expected {
		if values[index] != value {
			t.Fatalf("enum[%d]=%v, expected %s", index, values[index], value)
		}
	}
	if input.Properties["known_block_revisions"]["type"] != "object" {
		t.Fatal("known block revision schema missing")
	}
	bad := []map[string]any{
		{"response_mode": "unknown"},
		{"response_mode": ""},
		{"response_mode": 1},
		{"response_mode": "delta", "known_block_revisions": "sha256:bad"},
		{"response_mode": "delta", "known_block_revisions": map[string]any{"Rules": 123}},
		{"response_mode": "delta", "known_block_revisions": map[string]any{"Rules": "sha256:xyz"}},
		{"response_mode": "delta", "known_block_revisions": map[string]any{"": "sha256:" + strings.Repeat("a", 64)}},
		{"response_mode": "lazy_rules", "known_block_revisions": map[string]any{"Rules": "sha256:" + strings.Repeat("a", 64)}},
		{"response_mode": "full", "known_block_revisions": map[string]any{"Rules": "sha256:" + strings.Repeat("a", 64)}},
	}
	for _, args := range bad {
		if result := f.call(t, ctx, "project_context", args); !result.IsError {
			t.Fatalf("invalid project_context input passed: %+v", args)
		}
	}
	legacy := f.call(t, ctx, "project_context", map[string]any{"include_git": false, "include_memory": false, "include_skills": false})
	explicit := f.call(t, ctx, "project_context", map[string]any{"response_mode": "full", "include_git": false, "include_memory": false, "include_skills": false})
	if legacy.IsError || explicit.IsError || len(legacy.Content) == 0 || len(explicit.Content) == 0 {
		t.Fatalf("full JSON backward compatibility broken: legacy=%+v explicit=%+v", legacy, explicit)
	}
	initial := legacy.StructuredContent.(ProjectContextResult)
	full := explicit.StructuredContent.(ProjectContextResult)
	if initial.InstructionContext.Manifest != nil || full.InstructionContext.Manifest != nil ||
		initial.InstructionContext.ResponseMode != "" || full.InstructionContext.ResponseMode != "" ||
		initial.InstructionContext.InstructionsText != full.InstructionContext.InstructionsText ||
		legacy.Meta["rules_bootstrap"] == nil || explicit.Meta["rules_bootstrap"] == nil {
		t.Fatal("legacy full response semantics changed")
	}
}
