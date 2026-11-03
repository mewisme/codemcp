package projectcontext

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	gitpkg "go.mewis.me/codemcp/internal/git"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/instructionpolicy"
	"go.mewis.me/codemcp/internal/memory"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestServiceBuildIgnoresLegacyGlobalPolicyAndUsesSelectedSubproject(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := t.TempDir()
	sub := filepath.Join(root, "packages", "app")
	if err := os.MkdirAll(sub, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "AGENTS.md"), []byte("subproject instruction"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "CLAUDE.md"), []byte("disabled user context"), 0644); err != nil {
		t.Fatal(err)
	}
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	disabled := false
	policy := instructionpolicy.DefaultConfig()
	policy.Context = "managed context"
	policy.Sources["claude"] = instructionpolicy.SourcePolicy{Context: &disabled}
	policyStore := instructionpolicy.DefaultStore()
	if err := policyStore.Save(policy); err != nil {
		t.Fatal(err)
	}
	service := New(manager, func() instructioncontext.ToolProfile { return instructioncontext.ToolProfile{Name: "full", Count: 77} })
	service.MemoryStore = memory.NewStore(t.TempDir())
	result, err := service.Build(context.Background(), item.ID, Options{Path: "packages/app", IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	resultRootInfo, err := os.Stat(result.Root)
	if err != nil {
		t.Fatal(err)
	}
	subInfo, err := os.Stat(sub)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(resultRootInfo, subInfo) || result.WorkspaceID != item.ID || result.InstructionContext.ToolProfile.Count != 77 {
		t.Fatalf("result = %#v", result)
	}
	if strings.Contains(result.InstructionContext.InstructionsText, "managed context") || !strings.Contains(result.InstructionContext.InstructionsText, "subproject instruction") || strings.Contains(result.InstructionContext.InstructionsText, "disabled user context") {
		t.Fatalf("instructions = %q", result.InstructionContext.InstructionsText)
	}
}

func TestServiceBuildRejectsFilePath(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "file.txt")
	if err := os.WriteFile(file, []byte("x"), 0644); err != nil {
		t.Fatal(err)
	}
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	if _, err := service.Build(context.Background(), item.ID, Options{Path: "file.txt", IncludeMemory: true, IncludeSkills: true}); err == nil {
		t.Fatal("expected file path to fail")
	}
}

func TestDefaultOptionsMatchInstructionContextDefaults(t *testing.T) {
	options := DefaultOptions()
	if options.MaxMemoryEntries != DefaultMemoryEntries || options.MaxMemoryBytes != DefaultMemoryBytes || options.MaxInstructionBytes != instructioncontext.DefaultInstructionMaxBytes || options.MaxSectionBytes != instructioncontext.DefaultSectionMaxBytes || options.MaxLinesPerSection != instructioncontext.DefaultSectionMaxLines {
		t.Fatalf("defaults=%#v", options)
	}
	if !options.IncludeGit || !options.IncludeMemory || !options.IncludeSkills {
		t.Fatalf("collector defaults=%#v", options)
	}
}

func TestServiceBuildInstructionResponseModes(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	opts := Options{IncludeGit: false, IncludeMemory: false, IncludeSkills: false}
	full, err := service.Build(context.Background(), item.ID, opts)
	if err != nil {
		t.Fatal(err)
	}
	if full.InstructionContext.Manifest != nil || full.InstructionContext.InstructionsText == "" || full.InstructionContext.ResponseMode != "" {
		t.Fatal("default response mode changed")
	}
	opts.ResponseMode = instructioncontext.ResponseDelta
	seed, err := service.Build(context.Background(), item.ID, opts)
	if err != nil {
		t.Fatal(err)
	}
	cache := map[string]string{}
	known := map[string]string{}
	for _, block := range seed.InstructionContext.Manifest.Blocks {
		cache[block.Title], known[block.Title] = block.Content, block.Revision
	}
	if err := instructioncontext.RestoreResponse(&seed.InstructionContext, nil); err != nil || seed.InstructionContext.InstructionsText != full.InstructionContext.InstructionsText {
		t.Fatalf("uncached delta restore failed: %v", err)
	}
	opts.KnownBlockRevisions = known
	delta, err := service.Build(context.Background(), item.ID, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, block := range delta.InstructionContext.Manifest.Blocks {
		if !block.Unchanged {
			t.Fatalf("known block was resent: %#v", block)
		}
	}
	if err := instructioncontext.RestoreResponse(&delta.InstructionContext, cache); err != nil || delta.InstructionContext.InstructionsText != full.InstructionContext.InstructionsText {
		t.Fatalf("cached delta restore failed: %v", err)
	}
	opts.ResponseMode = instructioncontext.ResponseManifest
	opts.KnownBlockRevisions = nil
	manifest, err := service.Build(context.Background(), item.ID, opts)
	if err != nil {
		t.Fatal(err)
	}
	if err := instructioncontext.RestoreResponse(&manifest.InstructionContext, nil); err != nil || manifest.InstructionContext.InstructionsText != full.InstructionContext.InstructionsText {
		t.Fatalf("structured-only manifest restore failed: %v", err)
	}
	opts.ResponseMode = "unknown"
	if _, err := service.Build(context.Background(), item.ID, opts); err == nil {
		t.Fatal("invalid response mode accepted")
	}
}

func TestServiceBuildLazyRulesOptionAndSeparateRetrieval(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if err := os.WriteFile(filepath.Join(os.Getenv("CM_CONFIG_DIR"), "config.json"), []byte(`{"integrations":{"karpathy":{"enabled":false}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := t.TempDir()
	path := filepath.Join(root, ".agents", "rules", "always.md")
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	content := "LAZY_RULE_UNIQUE_CORPUS_BODY_" + strings.TrimSpace(strings.Repeat("Keep rule retrieval explicit. ", 256))
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	options := Options{IncludeGit: false, IncludeMemory: false, IncludeSkills: false}
	full, err := service.Build(context.Background(), item.ID, options)
	if err != nil {
		t.Fatal(err)
	}
	if len(full.InstructionContext.Rules) != 1 || full.InstructionContext.Rules[0].Content != content {
		t.Fatal("full service response did not retain the original structured rule body")
	}
	options.ResponseMode = instructioncontext.ResponseLazyRules
	lazy, err := service.Build(context.Background(), item.ID, options)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(lazy)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), content) || strings.Contains(string(encoded), "LAZY_RULE_UNIQUE_CORPUS_BODY_") {
		t.Fatal("service JSON includes a lazy rule body")
	}
	if lazy.InstructionContext.ResponseMode != instructioncontext.ResponseLazyRules || lazy.Summary.InstructionBytes != len(lazy.InstructionContext.InstructionsText) || lazy.InstructionContext.Manifest == nil || len(lazy.InstructionContext.Manifest.RuleMetadata) != 1 || !lazy.InstructionContext.Manifest.RuleMetadata[0].Required {
		t.Fatal("service did not expose lazy rule option contract")
	}
	if !strings.Contains(lazy.InstructionContext.InstructionsText, instructioncontext.LazyRulesReminder) || lazy.InstructionContext.Manifest.RuleMetadata[0].Bytes != len(content) {
		t.Fatal("service did not emit required handshake or rule metadata")
	}
	corpus, err := instructioncontext.LoadUnconditionalRules(root)
	if err != nil || len(corpus) != 1 || corpus[0].Content != content {
		t.Fatalf("separately loaded server-side corpus was changed: %v", err)
	}
}

func TestServiceBuildProjectsInventoryAndPreservesDetachedFallback(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := NewService(ServiceOptions{
		Workspaces: manager,
		ToolInventory: func(context.Context) instructioncontext.ToolInventory {
			return instructioncontext.ToolInventory{
				Profile: instructioncontext.ToolProfile{Name: "filtered-test", Count: 2},
				Capabilities: &instructioncontext.ToolCapabilities{
					Groups:     []instructioncontext.ToolCapabilityGroup{{Domain: "git", Tools: []string{"git_log", "git_push"}}},
					TotalTools: 2, IncludedTools: 2,
				},
			}
		},
	})
	result, err := service.Build(context.Background(), item.ID, Options{IncludeGit: false, IncludeMemory: false, IncludeSkills: false})
	if err != nil {
		t.Fatal(err)
	}
	if result.InstructionContext.ToolProfile.Name != "filtered-test" || result.InstructionContext.ToolProfile.Count != 2 {
		t.Fatalf("tool profile=%#v", result.InstructionContext.ToolProfile)
	}
	capabilities := result.InstructionContext.ToolCapabilities
	if capabilities == nil || capabilities.TotalTools != 2 || capabilities.IncludedTools != 2 || len(capabilities.Groups) != 1 || capabilities.Groups[0].Tools[1] != "git_push" {
		t.Fatalf("tool capabilities=%#v", capabilities)
	}

	empty := NewService(ServiceOptions{
		Workspaces: manager,
		ToolInventory: func(context.Context) instructioncontext.ToolInventory {
			return instructioncontext.ToolInventory{
				Profile:      instructioncontext.ToolProfile{Name: "empty", Count: 0},
				Capabilities: &instructioncontext.ToolCapabilities{Groups: []instructioncontext.ToolCapabilityGroup{}},
			}
		},
	})
	emptyResult, err := empty.Build(context.Background(), item.ID, Options{IncludeGit: false, IncludeMemory: false, IncludeSkills: false})
	if err != nil {
		t.Fatal(err)
	}
	if emptyResult.InstructionContext.ToolProfile.Count != 0 || emptyResult.InstructionContext.ToolCapabilities == nil || len(emptyResult.InstructionContext.ToolCapabilities.Groups) != 0 {
		t.Fatalf("empty inventory=%#v/%#v", emptyResult.InstructionContext.ToolProfile, emptyResult.InstructionContext.ToolCapabilities)
	}

	fallback := New(manager, func() instructioncontext.ToolProfile {
		return instructioncontext.ToolProfile{Name: "full", Count: 77}
	})
	fallbackResult, err := fallback.Build(context.Background(), item.ID, Options{IncludeGit: false, IncludeMemory: false, IncludeSkills: false})
	if err != nil {
		t.Fatal(err)
	}
	if fallbackResult.InstructionContext.ToolProfile.Count != 77 || fallbackResult.InstructionContext.ToolCapabilities != nil {
		t.Fatalf("detached fallback fabricated inventory=%#v/%#v", fallbackResult.InstructionContext.ToolProfile, fallbackResult.InstructionContext.ToolCapabilities)
	}
}

func TestServiceIncludesIntegrationInstructionsInProviderOrder(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	provider := func(id, content string) IntegrationInstructionProvider {
		return func(_ context.Context, workspaceID, projectRoot string) ([]instructioncontext.IntegrationInstruction, error) {
			if workspaceID != item.ID || projectRoot != item.Path {
				t.Fatalf("provider args workspace=%q root=%q", workspaceID, projectRoot)
			}
			return []instructioncontext.IntegrationInstruction{{ID: id, Source: "test", Content: content}}, nil
		}
	}
	service := NewService(ServiceOptions{
		Workspaces: manager,
		IntegrationProviders: []IntegrationInstructionProvider{
			provider("Alpha", "alpha guidance"),
			provider("Beta", "beta guidance"),
		},
	})
	result, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	values := result.InstructionContext.IntegrationInstructions
	if len(values) != 2 || values[0].ID != "Alpha" || values[1].ID != "Beta" {
		t.Fatalf("integration instructions=%#v", values)
	}
	text := result.InstructionContext.InstructionsText
	if !strings.Contains(text, "alpha guidance") || strings.Index(text, "beta guidance") < strings.Index(text, "alpha guidance") {
		t.Fatalf("integration order changed: %s", text)
	}
}

func TestServiceIncludesIntegrationProjectionDiagnosticsWithoutRenderingThem(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := NewService(ServiceOptions{
		Workspaces: manager,
		IntegrationProjectionProviders: []IntegrationProjectionProvider{
			func(_ context.Context, workspaceID, projectRoot string) (IntegrationProjection, error) {
				if workspaceID != item.ID || projectRoot != item.Path {
					t.Fatalf("provider args workspace=%q root=%q", workspaceID, projectRoot)
				}
				return IntegrationProjection{
					Instructions: []instructioncontext.IntegrationInstruction{{ID: "CodeGraph", Source: "test", Content: "use codegraph guidance"}},
					Diagnostics:  []instructioncontext.IntegrationDiagnostic{{ID: "CodeGraph", Source: "test", State: "stale", Message: "stale graph diagnostic"}},
				}, nil
			},
		},
	})
	result, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	if values := result.InstructionContext.IntegrationInstructions; len(values) != 1 || values[0].ID != "CodeGraph" {
		t.Fatalf("integration instructions=%#v", values)
	}
	if values := result.InstructionContext.IntegrationDiagnostics; len(values) != 1 || values[0].State != "stale" {
		t.Fatalf("integration diagnostics=%#v", values)
	}
	text := result.InstructionContext.InstructionsText
	if !strings.Contains(text, "use codegraph guidance") {
		t.Fatalf("projection guidance missing from instructions: %s", text)
	}
	if strings.Contains(text, "stale graph diagnostic") {
		t.Fatalf("structured diagnostic leaked into rendered instructions: %s", text)
	}
}

func TestServiceRejectsDuplicateIntegrationInstructionIDs(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := NewService(ServiceOptions{
		Workspaces: manager,
		IntegrationProviders: []IntegrationInstructionProvider{
			func(context.Context, string, string) ([]instructioncontext.IntegrationInstruction, error) {
				return []instructioncontext.IntegrationInstruction{{ID: "same", Content: "first"}}, nil
			},
			func(context.Context, string, string) ([]instructioncontext.IntegrationInstruction, error) {
				return []instructioncontext.IntegrationInstruction{{ID: "same", Content: "second"}}, nil
			},
		},
	})
	if _, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true}); err == nil || !strings.Contains(err.Error(), "duplicate project context integration instruction id") {
		t.Fatalf("duplicate integration error=%v", err)
	}
}

func TestServiceBuildSurfacesBoundedPlanSummariesAndInference(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	secret := "FULL_PLAN_BODY_SECRET"
	writeProjectContextPlan(t, root, "zeta-plan", false, secret)
	doneRoot, err := plandoc.DoneDirectory(plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	writeProjectContextPlanAt(t, filepath.Join(workspacestate.New(root).Root(), doneRoot), "alpha-plan", true, "completed body")

	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	result, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	plans := result.Summary.Plans
	if plans.View != PlanViewActive || len(plans.Summaries) != 1 || plans.Summaries[0].Name != "zeta-plan" || plans.Summaries[0].Archived {
		t.Fatalf("plan summaries=%#v", plans.Summaries)
	}
	if plans.Inferred == nil || plans.Inferred.Name != "zeta-plan" || plans.NonCompletedCount != 1 || !plans.ScanComplete {
		t.Fatalf("plan inference=%#v", plans)
	}
	if plans.Inferred.NextPhase == nil || plans.Inferred.NextPhase.ID != "1A" {
		t.Fatalf("inferred next phase=%#v", plans.Inferred)
	}
	if plans.Inferred.Path != ".cm/plans/zeta-plan.md" || plans.Inferred.ContentID == "" ||
		plans.Inferred.PhaseCount != 1 || plans.Inferred.CompletedPhaseCount != 0 {
		t.Fatalf("inferred summary=%#v", plans.Inferred)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), secret) || strings.Contains(string(encoded), "# Persisted plan") ||
		strings.Contains(string(encoded), "## Implementation order") {
		t.Fatalf("project context leaked full plan body: %s", encoded)
	}
	doneResult, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true, PlanView: PlanViewDone, PlanName: "alpha-plan"})
	if err != nil {
		t.Fatal(err)
	}
	archived := doneResult.Summary.Plans.Selected
	if doneResult.Summary.Plans.View != PlanViewDone || archived == nil || archived.Name != "alpha-plan" || !archived.Archived || archived.Status != plandoc.StatusCompleted {
		t.Fatalf("archived plan summary=%#v", doneResult.Summary.Plans)
	}
}

func TestServiceBuildNeverInfersAmongMultipleUnfinishedPlans(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	writeProjectContextPlan(t, root, "first-plan", false, "first")
	writeProjectContextPlan(t, root, "second-plan", false, "second")
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())

	result, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Summary.Plans.Inferred != nil || result.Summary.Plans.NonCompletedCount != 2 {
		t.Fatalf("ambiguous plan state was inferred: %#v", result.Summary.Plans)
	}
}

func TestServiceBuildExactPlanSelectionSurvivesDefaultBounds(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	for index := 0; index < MaxPlanScanCount+8; index++ {
		writeProjectContextPlan(t, root, fmt.Sprintf("a-%03d", index), true, "bounded")
	}
	targetDocument := writeProjectContextPlan(t, root, "z-target", false, "selected body secret")
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())

	defaultResult, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	defaultPlans := defaultResult.Summary.Plans
	if defaultPlans.ScanComplete || defaultPlans.Inferred != nil || defaultPlans.TotalEntries != MaxPlanScanCount+9 ||
		defaultPlans.ScannedEntries != MaxPlanScanCount || len(defaultPlans.Summaries) > MaxPlanSummaryCount ||
		defaultPlans.SummaryBytes > MaxPlanSummaryBytes {
		t.Fatalf("default bounded plans=%#v", defaultPlans)
	}
	for _, summary := range defaultPlans.Summaries {
		if summary.Name == "z-target" {
			t.Fatalf("target unexpectedly fell inside default summary window: %#v", defaultPlans.Summaries)
		}
	}

	selectedResult, err := service.Build(context.Background(), item.ID, Options{
		IncludeMemory: true, IncludeSkills: true, PlanName: "z-target",
	})
	if err != nil {
		t.Fatal(err)
	}
	selected := selectedResult.Summary.Plans.Selected
	if selected == nil || selected.Name != "z-target" || selected.ContentID != targetDocument.ContentID() ||
		selected.NextPhase == nil || selected.NextPhase.ID != "1A" {
		t.Fatalf("selected plan=%#v", selected)
	}
	found := false
	for _, summary := range selectedResult.Summary.Plans.Summaries {
		found = found || summary.Name == "z-target"
	}
	if !found || len(selectedResult.Summary.Plans.Summaries) > MaxPlanSummaryCount ||
		selectedResult.Summary.Plans.SummaryBytes > MaxPlanSummaryBytes {
		t.Fatalf("selected summary was not bounded/included: %#v", selectedResult.Summary.Plans)
	}
}

func TestServiceBuildExactPlanSelectionReturnsTypedNotFound(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())

	_, err = service.Build(context.Background(), item.ID, Options{
		IncludeMemory: true, IncludeSkills: true, PlanName: "missing-plan",
	})
	if !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("missing plan error=%v", err)
	}
	var notFound *PlanNotFoundError
	if !errors.As(err, &notFound) || notFound.Name != "missing-plan" {
		t.Fatalf("typed missing plan error=%#v", notFound)
	}
}

func TestServiceBuildSurfacesCorruptPlanDiagnosticsWithoutDroppingValidPlans(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	writeProjectContextPlan(t, root, "valid-plan", false, "valid")
	plansRoot := workspacestate.New(root).PlansRoot()
	const corruptSecret = "CORRUPT_PLAN_BODY_SECRET"
	if err := os.WriteFile(filepath.Join(plansRoot, "bad-plan.md"), []byte("# malformed "+corruptSecret+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())

	result, err := service.Build(context.Background(), item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	plans := result.Summary.Plans
	if plans.DiagnosticCount != 1 || len(plans.Diagnostics) != 1 || plans.Diagnostics[0].Name != "bad-plan" ||
		len([]rune(plans.Diagnostics[0].Message)) > maxPlanDiagnosticRunes+1 {
		t.Fatalf("plan diagnostics=%#v", plans)
	}
	if strings.Contains(plans.Diagnostics[0].Message, corruptSecret) {
		t.Fatalf("plan diagnostic leaked authored content: %#v", plans.Diagnostics[0])
	}
	if plans.Inferred != nil || len(plans.Summaries) != 1 || plans.Summaries[0].Name != "valid-plan" {
		t.Fatalf("corrupt state should remain visible without unsafe inference: %#v", plans)
	}
}

func TestServiceBuildScopesPlansToGitWorktree(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	mustProjectContextGit(t, ctx, root, "init")
	mustProjectContextGit(t, ctx, root, "config", "user.email", "test@example.com")
	mustProjectContextGit(t, ctx, root, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(root, "seed.txt"), []byte("seed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	mustProjectContextGit(t, ctx, root, "add", "seed.txt")
	mustProjectContextGit(t, ctx, root, "commit", "-m", "seed")

	linkedRoot := filepath.Join(root, ".cm", "worktree", "feature")
	if err := os.MkdirAll(filepath.Dir(linkedRoot), 0o700); err != nil {
		t.Fatal(err)
	}
	mustProjectContextGit(t, ctx, root, "worktree", "add", "-b", "feature", linkedRoot, "HEAD")

	writeProjectContextPlan(t, root, "main-plan", false, "main only")
	linkedWorktree, err := plandoc.ResolveWorktree(ctx, root, linkedRoot)
	if err != nil {
		t.Fatal(err)
	}
	linkedScope, err := plandoc.ScopeDirectory(linkedWorktree.ID)
	if err != nil {
		t.Fatal(err)
	}
	writeProjectContextPlanAt(t, filepath.Join(workspacestate.New(root).Root(), linkedScope), "linked-plan", false, "linked only")

	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	mainResult, err := service.Build(ctx, item.ID, Options{IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	if mainResult.Summary.Plans.WorktreeID != plandoc.MainWorktreeID ||
		len(mainResult.Summary.Plans.Summaries) != 1 ||
		mainResult.Summary.Plans.Summaries[0].Name != "main-plan" {
		t.Fatalf("main plans = %#v", mainResult.Summary.Plans)
	}

	linkedResult, err := service.Build(ctx, item.ID, Options{Path: linkedRoot, IncludeMemory: true, IncludeSkills: true})
	if err != nil {
		t.Fatal(err)
	}
	if linkedResult.Summary.Plans.WorktreeID != linkedWorktree.ID ||
		len(linkedResult.Summary.Plans.Summaries) != 1 ||
		linkedResult.Summary.Plans.Summaries[0].Name != "linked-plan" {
		t.Fatalf("linked plans = %#v", linkedResult.Summary.Plans)
	}
	if _, err := service.Build(ctx, item.ID, Options{Path: linkedRoot, PlanName: "main-plan", IncludeMemory: true, IncludeSkills: true}); err == nil {
		t.Fatal("main worktree plan was selectable from linked worktree")
	}
}

func writeProjectContextPlan(t *testing.T, root, name string, completed bool, bodyMarker string) plandoc.Document {
	t.Helper()
	return writeProjectContextPlanAt(t, workspacestate.New(root).PlansRoot(), name, completed, bodyMarker)
}

func writeProjectContextPlanAt(t *testing.T, plansRoot, name string, completed bool, bodyMarker string) plandoc.Document {
	t.Helper()
	mark := " "
	if completed {
		mark = "x"
	}
	planContent := "# Persisted plan\n\n## Goal\n" + bodyMarker +
		"\n\n## Phase 1A - Persist state\n\n- [" + mark + "] Persist the state.\n\n## Acceptance\nState is durable."
	orderContent := "## Execution rules\nComplete the phase.\n\n## Why this order\nPersistence comes first.\n\n## Ordered phases\n\n- [" +
		mark + "] Phase 1A - Persist state\n\n## Terminal acceptance\n\n- [" + mark + "] Durable-state validation passes."
	document, err := plandoc.ParseParts(planContent, orderContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(plansRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(plansRoot, name+".md"), document.Render(), 0o600); err != nil {
		t.Fatal(err)
	}
	return document
}

func mustProjectContextGit(t *testing.T, ctx context.Context, cwd string, args ...string) {
	t.Helper()
	result, err := gitpkg.OrThrow(ctx, cwd, args...)
	if err != nil {
		t.Fatalf("git %v: %v\nstdout=%s\nstderr=%s", args, err, result.Stdout, result.Stderr)
	}
}
