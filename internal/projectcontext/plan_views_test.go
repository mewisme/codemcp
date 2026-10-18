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
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/memory"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func writeDetailedContextPlan(t *testing.T, workspaceRoot, name string, tasks int, detail string) {
	t.Helper()
	worktree := plandoc.MainWorktreeID
	tree := plandoc.PlanTree{
		Name: name, Worktree: worktree, Title: "Owner and transport validation",
		Overview: strings.TrimSpace(strings.Repeat("Vận hành an toàn và ", 90)),
		Phases: []plandoc.TreePhase{{
			ID: "1A", Title: "Transport contract",
			Tasks:      make([]plandoc.TreeTask, 0, tasks),
			Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Owner sign-off", Status: plandoc.TaskPending}},
		}},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Final permission check", Status: plandoc.TaskPending}},
	}
	for i := 1; i <= tasks; i++ {
		task := plandoc.TreeTask{
			ID: fmt.Sprintf("1A.%d", i), Title: fmt.Sprintf("Validate transport operation %d", i),
			Status: plandoc.TaskPending,
		}
		if i == 1 {
			task.Status = plandoc.TaskBlocked
			task.BlockedReason = "Owner token not yet available."
		}
		if i == tasks {
			task.DetailsRef = "transport-recovery"
			task.ContentRef = "transport-recovery"
		}
		tree.Phases[0].Tasks = append(tree.Phases[0].Tasks, task)
	}
	canonical, err := plandoc.NewV2CanonicalDocument(tree, "## Transport recovery {#transport-recovery}\n\n"+detail)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(workspacestate.New(workspaceRoot).PlansRoot(), name+".md")
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, canonical.Render(), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSelectedV2PlanShowsCompactOverviewOrderedTaskTreeAndExplicitDetails(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	secret := "PRIVATE_DOMAIN_MARKDOWN_NOT_FOR_UNREQUESTED_CONTEXT"
	writeDetailedContextPlan(t, root, "transport-plan", 120, strings.Repeat("Đường truyền hợp lệ. ", 550)+secret)
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	opts := Options{PlanName: "transport-plan", IncludeGit: false}
	result, err := service.Build(context.Background(), item.ID, opts)
	if err != nil {
		t.Fatal(err)
	}
	plans := result.Summary.Plans
	if plans.Selected == nil || plans.Selected.SchemaVersion != 2 ||
		plans.Selected.TotalTasks != 120 || plans.Selected.CompletedTasks != 0 ||
		plans.Selected.BlockedTasks != 1 || plans.Selected.TotalAcceptance != 2 ||
		plans.Selected.NextAction == nil || plans.Selected.NextAction.TaskID != "1A.1" {
		t.Fatalf("V2 compact summary: %#v", plans.Selected)
	}
	if len(plans.Selected.Overview) > MaxPlanOverviewBytes || !utf8.ValidString(plans.Selected.Overview) ||
		!plans.Selected.OverviewTruncated || plans.SummaryBytes > MaxPlanSummaryBytes {
		t.Fatalf("overview/summaries exceeded budget: %#v", plans)
	}
	if plans.SelectedTree == nil || !plans.SelectedTree.Truncated ||
		plans.SelectedTree.TotalTasks != 120 || plans.SelectedTree.ShownTasks != MaxSelectedPlanTreeTasks ||
		len(plans.SelectedTree.Phases) != 1 || plans.SelectedTree.Phases[0].Status != plandoc.V2PhaseBlocked {
		t.Fatalf("task projection or truncation: %#v", plans.SelectedTree)
	}
	first := plans.SelectedTree.Phases[0].Tasks[0]
	if first.ID != "1A.1" || first.Status != plandoc.TaskBlocked ||
		first.BlockedReason != "Owner token not yet available." {
		t.Fatalf("task blocker missing: %#v", first)
	}
	encoded, err := json.Marshal(plans.SelectedTree)
	if err != nil || len(encoded) > MaxSelectedPlanTreeBytes {
		t.Fatalf("tree budget violated: %d bytes, %v", len(encoded), err)
	}
	all, err := json.Marshal(result)
	if err != nil || strings.Contains(string(all), secret) ||
		strings.Contains(string(all), "## Transport recovery") ||
		plans.RequestedTask != nil {
		t.Fatalf("unrequested details leaked: %v", err)
	}
	opts.PlanTaskID = "1A.120"
	selected, err := service.Build(context.Background(), item.ID, opts)
	if err != nil {
		t.Fatal(err)
	}
	task := selected.Summary.Plans.RequestedTask
	if task == nil || task.Task.ID != opts.PlanTaskID ||
		task.Task.ContentRef != "transport-recovery" || task.ContentID != plans.Selected.ContentID ||
		!task.Available || !task.Truncated || task.OriginalBytes <= MaxSelectedPlanDetailBytes ||
		len(task.Content) > MaxSelectedPlanDetailBytes || !utf8.ValidString(task.Content) ||
		task.Heading != "Transport recovery" {
		t.Fatalf("requested task detail = %#v", task)
	}
	if strings.Contains(task.Content, secret) {
		t.Fatal("bounded task details exposed suffix after configured cap")
	}
	if selected.Summary.Plans.SummaryBytes > MaxPlanSummaryBytes || len(selected.Summary.Plans.Summaries) > MaxPlanSummaryCount {
		t.Fatal("explicit task details expanded global summary budget")
	}
}

func TestSelectedV2PlanReportsMissingTasksAndMalformedPlansWithoutLeakingBodies(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	writeDetailedContextPlan(t, root, "healthy-plan", 1, "Safe contract.")
	state := workspacestate.New(root)
	if err := os.WriteFile(filepath.Join(state.PlansRoot(), "broken-plan.md"),
		[]byte("---\nschema_version: 2\nname: [corrupt\n---\n\nSECRET_INVALID_BODY"), 0o600); err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	defaultResult, err := service.Build(context.Background(), item.ID, Options{})
	if err != nil {
		t.Fatal(err)
	}
	plans := defaultResult.Summary.Plans
	if plans.DiagnosticCount != 1 || plans.Inferred != nil || plans.SelectedTree != nil || plans.RequestedTask != nil ||
		!plans.ScanComplete || len(plans.Summaries) != 1 {
		t.Fatalf("invalid plan was hidden or inferred as safe: %#v", plans)
	}
	raw, err := json.Marshal(plans)
	if err != nil || strings.Contains(string(raw), "SECRET_INVALID_BODY") {
		t.Fatalf("diagnostics leaked malformed plan source: %v", err)
	}
	selected, err := service.Build(context.Background(), item.ID,
		Options{PlanName: "broken-plan", PlanTaskID: "1A.1"})
	if err != nil || selected.Summary.Plans.Selected != nil ||
		selected.Summary.Plans.RequestedTask != nil || selected.Summary.Plans.SelectedTree != nil ||
		selected.Summary.Plans.DiagnosticCount == 0 {
		t.Fatalf("corrupted selected V2 was treated as valid: %#v %v", selected.Summary.Plans, err)
	}
	missing, err := service.Build(context.Background(), item.ID,
		Options{PlanName: "healthy-plan", PlanTaskID: "1A.99"})
	if err != nil || missing.Summary.Plans.DiagnosticCount == 0 ||
		missing.Summary.Plans.RequestedTask != nil || missing.Summary.Plans.Selected != nil {
		t.Fatalf("unknown task was projected: %#v %v", missing.Summary.Plans, err)
	}
	_, err = service.Build(context.Background(), item.ID, Options{PlanTaskID: "1A.1"})
	if err == nil || !strings.Contains(err.Error(), "plan_name") {
		t.Fatalf("task lookup without a plan name accepted: %v", err)
	}
	_, err = service.Build(context.Background(), item.ID, Options{PlanName: "missing-plan"})
	if !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("missing plan regression: %v", err)
	}
}

func TestLargeVersionedCorpusPreservesExplicitSelectionAndMarksPartialDiscovery(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	for index := 0; index < MaxPlanScanCount+10; index++ {
		writeDetailedContextPlan(t, root, fmt.Sprintf("a-%03d", index), 1, "Validated contract.")
	}
	writeDetailedContextPlan(t, root, "z-selected", 1, "Explicitly requested domain details.")
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	baseline, err := service.Build(context.Background(), item.ID, Options{})
	if err != nil {
		t.Fatal(err)
	}
	plans := baseline.Summary.Plans
	if plans.ScanComplete || plans.Inferred != nil || plans.SelectedTree != nil ||
		plans.TotalEntries != MaxPlanScanCount+11 || plans.ScannedEntries != MaxPlanScanCount ||
		len(plans.Summaries) > MaxPlanSummaryCount || plans.SummaryBytes > MaxPlanSummaryBytes ||
		!plans.SummariesTruncated {
		t.Fatalf("large V2 corpus silently claimed complete discovery: %#v", plans)
	}
	selected, err := service.Build(context.Background(), item.ID,
		Options{PlanName: "z-selected", PlanTaskID: "1A.1"})
	if err != nil {
		t.Fatal(err)
	}
	summary := selected.Summary.Plans
	if summary.ScanComplete || summary.Inferred != nil || summary.Selected == nil ||
		summary.Selected.Name != "z-selected" || summary.SelectedTree == nil ||
		summary.RequestedTask == nil || summary.RequestedTask.Task.ID != "1A.1" ||
		!summary.RequestedTask.Available || summary.SummaryBytes > MaxPlanSummaryBytes {
		t.Fatalf("bounded explicit V2 selection lost integrity: %#v", summary)
	}
}

func TestSelectedV2TreeRejectsRevisionChangedBetweenSummaryAndDetailRead(t *testing.T) {
	root := t.TempDir()
	name := "changing-source"
	writeDetailedContextPlan(t, root, name, 1, "Initial valid owner context.")
	planRoot := workspacestate.New(root).PlansRoot()
	osRoot, err := os.OpenRoot(planRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer osRoot.Close()
	filename := name + ".md"
	summary, err := readPlanSummary(osRoot, "", filename, plandoc.MainWorktreeID, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadSelectedPlanViews(osRoot, filename, summary, "1A.1"); err != nil {
		t.Fatalf("unchanged selected read must succeed: %v", err)
	}
	writeDetailedContextPlan(t, root, name, 1, "New canonical owner context.")
	tree, task, err := loadSelectedPlanViews(osRoot, filename, summary, "1A.1")
	if err == nil || !strings.Contains(err.Error(), "revision changed") || tree != nil || task != nil {
		t.Fatalf("stale selected source gave fabricated task details: %#v %#v %v", tree, task, err)
	}
}
