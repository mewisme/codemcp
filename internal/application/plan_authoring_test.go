package application

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

type canonicalAuthoringTestHarness struct {
	*PlanAuthoringService
}

func (s *canonicalAuthoringTestHarness) Write(ctx context.Context, request PlanAuthoringRequest) (PlanAuthoringResult, error) {
	if request.PlanTree == nil && request.PlanContent != "" && request.ImplementationOrder != "" {
		legacy, err := plandoc.ParseParts(request.PlanContent, request.ImplementationOrder)
		if err != nil {
			return PlanAuthoringResult{}, fmt.Errorf("%w: invalid fixture: %v", ErrPlanInvalid, err)
		}
		worktreeID := plandoc.WorktreeIDFromContext(ctx)
		if worktreeID == "" {
			worktreeID = plandoc.MainWorktreeID
		}
		tree, details, _, err := plandoc.ConvertLegacyPlan(legacy, request.Name, worktreeID)
		if err != nil {
			return PlanAuthoringResult{}, fmt.Errorf("%w: invalid fixture: %v", ErrPlanInvalid, err)
		}
		request.SchemaVersion = plandoc.V2SchemaVersion
		request.PlanTree = &tree
		request.Details = details
		request.PlanContent = ""
		request.ImplementationOrder = ""
	}
	return s.PlanAuthoringService.Write(ctx, request)
}

func newPlanAuthoringHarness(t *testing.T) (*canonicalAuthoringTestHarness, *workspace.Manager, workspace.Workspace) {
	t.Helper()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return &canonicalAuthoringTestHarness{PlanAuthoringService: NewPlanAuthoringService(manager)}, manager, item
}

func TestPlanAuthoringCreateUpdateDryRunAndBoundedResult(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	changes := instructioncontext.NewChangeStream()
	service.Changes = changes
	subscription, _ := changes.Subscribe(0)
	defer changes.Unsubscribe(subscription)

	planBody, orderBody := planAuthoringFixture(false)
	dry, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "oauth-redesign",
		PlanContent: planBody, ImplementationOrder: orderBody, DryRun: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !dry.DryRun || dry.Status != plandoc.StatusPending || dry.PhaseCount != 1 || dry.CompletedPhaseCount != 0 ||
		dry.NextPhase == nil || dry.NextPhase.ID != "1A" {
		t.Fatalf("dry result=%#v", dry)
	}
	if _, err := os.Stat(workspacestate.New(item.Path).PlansRoot()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry run mutated plans root: %v", err)
	}
	select {
	case change := <-subscription.Events:
		t.Fatalf("dry run emitted change=%#v", change)
	default:
	}

	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "oauth-redesign",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.DryRun || created.ContentID != dry.ContentID {
		t.Fatalf("created=%#v dry=%#v", created, dry)
	}
	data, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	document, err := plandoc.ParseVersioned(data)
	if err != nil || document.ContentID() != created.ContentID {
		t.Fatalf("document id=%q result=%q err=%v", document.ContentID(), created.ContentID, err)
	}
	change := <-subscription.Events
	if change.Kind != "plan" || change.Scope != "workspace" || change.WorkspaceID != item.ID ||
		change.Name != "oauth-redesign" || change.Operation != "create" {
		t.Fatalf("change=%#v", change)
	}

	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "oauth-redesign",
		PlanContent: planBody, ImplementationOrder: orderBody,
	}); err == nil || !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("duplicate create error=%v", err)
	}
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "oauth-redesign",
		PlanContent: planBody, ImplementationOrder: orderBody,
	}); err == nil || !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("missing expected id error=%v", err)
	}

	completedPlan, completedOrder := planAuthoringFixture(true)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "oauth-redesign",
		PlanContent: completedPlan, ImplementationOrder: completedOrder,
		ExpectedContentID: "sha256:stale", DryRun: true,
	}); err == nil || !errors.Is(err, ErrPlanStale) {
		t.Fatalf("stale dry-run error=%v", err)
	}
	updated, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "oauth-redesign",
		PlanContent: completedPlan, ImplementationOrder: completedOrder,
		ExpectedContentID: created.ContentID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Status != plandoc.StatusCompleted || updated.CompletedPhaseCount != 1 || updated.NextPhase != nil || !updated.Archived {
		t.Fatalf("updated=%#v", updated)
	}
	if _, err := os.Stat(created.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("completed plan remained active: %v", err)
	}
	archivedData, err := os.ReadFile(updated.Path)
	if err != nil {
		t.Fatal(err)
	}
	archivedDocument, err := plandoc.ParseVersioned(archivedData)
	if err != nil || archivedDocument.ContentID() != updated.ContentID {
		t.Fatalf("archived document id=%q result=%q err=%v", archivedDocument.ContentID(), updated.ContentID, err)
	}
	metadata, ok := archivedDocument.Metadata()
	if !ok || metadata.Name != "oauth-redesign" || metadata.Status != plandoc.StatusCompleted || metadata.Worktree != plandoc.MainWorktreeID || metadata.CompletedPhaseCount != 1 {
		t.Fatalf("archived metadata=%#v ok=%v", metadata, ok)
	}
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "oauth-redesign",
		PlanContent: planBody, ImplementationOrder: orderBody,
		ExpectedContentID: updated.ContentID, DryRun: true,
	}); err == nil || !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("completed plan regression error=%v", err)
	}
	encoded, err := json.Marshal(updated)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encoded, []byte("Implementation order")) || bytes.Contains(encoded, []byte("Persist the state")) ||
		bytes.Contains(encoded, []byte("plan_content")) || bytes.Contains(encoded, []byte("implementation_order")) {
		t.Fatalf("result leaked plan body: %s", encoded)
	}
}

func TestPlanAuthoringScopesSameNameAndProgressByWorktree(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, orderBody := planAuthoringFixture(false)
	const linkedWorktreeID = "wt_0123456789abcdef0123456789abcdef"

	mainCreated, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "shared-plan",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	linkedContext := plandoc.WithWorktreeID(t.Context(), linkedWorktreeID)
	linkedCreated, err := service.Write(linkedContext, PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "shared-plan",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	linkedScope, err := plandoc.ScopeDirectory(linkedWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	wantMainPath := filepath.Join(workspacestate.New(item.Path).Root(), "plans", "shared-plan.md")
	wantLinkedPath := filepath.Join(workspacestate.New(item.Path).Root(), linkedScope, "shared-plan.md")
	if mainCreated.Path != wantMainPath || linkedCreated.Path != wantLinkedPath {
		t.Fatalf("paths main=%q linked=%q, want main=%q linked=%q", mainCreated.Path, linkedCreated.Path, wantMainPath, wantLinkedPath)
	}
	if mainCreated.WorktreeID != plandoc.MainWorktreeID || linkedCreated.WorktreeID != linkedWorktreeID {
		t.Fatalf("worktree ids main=%q linked=%q", mainCreated.WorktreeID, linkedCreated.WorktreeID)
	}

	completedPlan, completedOrder := planAuthoringFixture(true)
	linkedUpdated, err := service.Write(linkedContext, PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "shared-plan",
		PlanContent: completedPlan, ImplementationOrder: completedOrder,
		ExpectedContentID: linkedCreated.ContentID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if linkedUpdated.Status != plandoc.StatusCompleted || !linkedUpdated.Archived {
		t.Fatalf("linked update status = %q", linkedUpdated.Status)
	}
	if _, err := os.Stat(wantLinkedPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("linked completed plan remained active: %v", err)
	}

	mainData, err := os.ReadFile(mainCreated.Path)
	if err != nil {
		t.Fatal(err)
	}
	mainDocument, err := plandoc.ParseVersioned(mainData)
	if err != nil {
		t.Fatal(err)
	}
	if mainDocument.ContentID() != mainCreated.ContentID || mainDocument.Status() != plandoc.StatusPending {
		t.Fatalf("linked progress changed main plan: id=%q status=%q", mainDocument.ContentID(), mainDocument.Status())
	}
}

func TestPlanAuthoringUpdateFailureRestoresPreviousPlan(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, orderBody := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "rollback-plan",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	service.activationHook = func(point string) error {
		if point == "after-backup" {
			return errors.New("injected activation failure")
		}
		return nil
	}
	completedPlan, completedOrder := planAuthoringFixture(true)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "rollback-plan",
		PlanContent: completedPlan, ImplementationOrder: completedOrder,
		ExpectedContentID: created.ContentID,
	}); err == nil || !strings.Contains(err.Error(), "injected activation failure") {
		t.Fatalf("update error=%v", err)
	}
	after, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("failed update did not restore previous plan")
	}
	entries, err := os.ReadDir(filepath.Dir(created.Path))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "rollback-plan.md" {
		t.Fatalf("failed update left staging residue: %#v", entries)
	}
}

func TestPlanAuthoringRejectsSymlinkRootsAndPathSwap(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	service, _, item := newPlanAuthoringHarness(t)
	store := workspacestate.New(item.Path)
	outside := t.TempDir()
	if err := os.Symlink(outside, store.PlansRoot()); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	planBody, orderBody := planAuthoringFixture(false)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "linked-plan",
		PlanContent: planBody, ImplementationOrder: orderBody,
	}); err == nil {
		t.Fatal("symlinked plans root was accepted")
	}
	if _, err := os.Stat(filepath.Join(outside, "linked-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("authoring escaped through symlink root: %v", err)
	}
	if err := os.Remove(store.PlansRoot()); err != nil {
		t.Fatal(err)
	}
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "swap-plan",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	realPlans := store.PlansRoot() + ".real"
	service.activationHook = func(point string) error {
		if point != "before-activate" {
			return nil
		}
		if err := os.Rename(store.PlansRoot(), realPlans); err != nil {
			return err
		}
		return os.Symlink(outside, store.PlansRoot())
	}
	completedPlan, completedOrder := planAuthoringFixture(true)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "swap-plan",
		PlanContent: completedPlan, ImplementationOrder: completedOrder,
		ExpectedContentID: created.ContentID,
	}); err == nil {
		t.Fatal("plans-root path swap was accepted")
	}
	if _, err := os.Stat(filepath.Join(outside, "swap-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("path swap wrote outside plans root: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(realPlans, "swap-plan.md"))
	if err != nil {
		t.Fatal(err)
	}
	document, err := plandoc.ParseVersioned(data)
	if err != nil || document.ContentID() != created.ContentID {
		t.Fatalf("original plan changed: id=%q want=%q err=%v", document.ContentID(), created.ContentID, err)
	}
}

func TestPlanAuthoringRejectsMalformedTargetInsteadOfOverwritingUntrustedData(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	body, order := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "manual-edit",
		PlanContent: body, ImplementationOrder: order,
	})
	if err != nil {
		t.Fatal(err)
	}
	malformed := []byte("# malformed\n")
	if err := os.WriteFile(created.Path, malformed, 0o600); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(malformed)
	rawID := "sha256:" + hex.EncodeToString(hash[:])
	for _, id := range []string{created.ContentID, rawID} {
		if _, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: item.ID, Mode: PlanUpdate, Name: "manual-edit",
			PlanContent: body, ImplementationOrder: order, ExpectedContentID: id,
		}); err == nil || !errors.Is(err, ErrPlanConflict) {
			t.Fatalf("malformed source was overwritten for %s: %v", id, err)
		}
	}
	after, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(after, malformed) {
		t.Fatalf("malformed source changed by rejected update: %v", err)
	}
}

func TestPlanAuthoringRepairStillFailsClosedForOtherMalformedPlan(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, orderBody := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "repair-target",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(filepath.Dir(created.Path), "other-plan.md")
	if err := os.WriteFile(other, []byte("# malformed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "repair-target",
		PlanContent: planBody, ImplementationOrder: orderBody,
		ExpectedContentID: created.ContentID,
	}); err == nil || !errors.Is(err, ErrPlanInvalid) || !strings.Contains(err.Error(), "other-plan") {
		t.Fatalf("other malformed plan error=%v", err)
	}
}

func TestPlanAuthoringRejectsNonWorkspaceAndPathLikeTargets(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, orderBody := planAuthoringFixture(false)
	for _, request := range []PlanAuthoringRequest{
		{Mode: PlanCreate, Name: "missing-workspace", PlanContent: planBody, ImplementationOrder: orderBody},
		{WorkspaceID: item.ID, Mode: PlanCreate, Name: "../rules/escape", PlanContent: planBody, ImplementationOrder: orderBody},
		{WorkspaceID: item.ID, Mode: PlanCreate, Name: ".cm-rules", PlanContent: planBody, ImplementationOrder: orderBody},
	} {
		if _, err := service.Write(t.Context(), request); err == nil || !errors.Is(err, ErrPlanInvalid) {
			t.Fatalf("unsafe target accepted: request=%#v err=%v", request, err)
		}
	}
	if _, err := os.Stat(filepath.Join(workspacestate.New(item.Path).RulesRoot(), "escape.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("path-like plan target escaped into rules: %v", err)
	}
}

func TestPlanAuthoringUpdateDetectsConcurrentCanonicalChange(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, orderBody := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "concurrent-plan",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}

	externalPlan := "# External plan\n\n## Goal\nPreserve external state.\n\n## Phase 1A - Persist state\n\n- [ ] Persist the state.\n\n## Acceptance\nState is durable."
	externalOrder := "## Execution rules\nComplete the phase.\n\n## Why this order\nPersistence comes first.\n\n## Ordered phases\n\n- [ ] Phase 1A - Persist state\n\n## Terminal acceptance\n\n- [ ] Durable-state validation passes."
	externalDocument, err := plandoc.ParseParts(externalPlan, externalOrder)
	if err != nil {
		t.Fatal(err)
	}
	externalBytes := externalDocument.Render()
	service.activationHook = func(point string) error {
		if point != "before-activate" {
			return nil
		}
		return os.WriteFile(created.Path, externalBytes, 0o600)
	}
	completedPlan, completedOrder := planAuthoringFixture(true)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "concurrent-plan",
		PlanContent: completedPlan, ImplementationOrder: completedOrder,
		ExpectedContentID: created.ContentID,
	}); err == nil || !errors.Is(err, ErrPlanStale) {
		t.Fatalf("concurrent plan change error=%v", err)
	}
	after, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, externalBytes) {
		t.Fatalf("concurrent plan was overwritten: %q", after)
	}
}

func TestPlanAuthoringConcurrentUpdateHasExactlyOneStaleWriter(t *testing.T) {
	_, manager, item := newPlanAuthoringHarness(t)
	initial := &canonicalAuthoringTestHarness{PlanAuthoringService: NewPlanAuthoringService(manager)}
	planBody, orderBody := planAuthoringFixture(false)
	created, err := initial.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "racing-update",
		PlanContent: planBody, ImplementationOrder: orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}

	changes := instructioncontext.NewChangeStream()
	left := &canonicalAuthoringTestHarness{PlanAuthoringService: NewPlanAuthoringService(manager, changes)}
	right := &canonicalAuthoringTestHarness{PlanAuthoringService: NewPlanAuthoringService(manager, changes)}
	ready := make(chan struct{}, 1)
	release := make(chan struct{})
	left.activationHook = func(point string) error {
		if point == "before-activate" {
			ready <- struct{}{}
			<-release
		}
		return nil
	}

	completedPlan, completedOrder := planAuthoringFixture(true)
	leftPlan := strings.Replace(completedPlan, "Persist safely.", "Persist safely for writer left.", 1)
	rightPlan := strings.Replace(completedPlan, "Persist safely.", "Persist safely for writer right.", 1)
	type outcome struct {
		result PlanAuthoringResult
		err    error
	}
	outcomes := make(chan outcome, 2)
	var writers sync.WaitGroup
	writers.Add(2)
	run := func(service *canonicalAuthoringTestHarness, content string) {
		defer writers.Done()
		result, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: item.ID, Mode: PlanUpdate, Name: "racing-update",
			PlanContent: content, ImplementationOrder: completedOrder, ExpectedContentID: created.ContentID,
		})
		outcomes <- outcome{result: result, err: err}
	}
	go run(left, leftPlan)
	waitForPlanAuthoringBarrier(t, ready, 1)
	go run(right, rightPlan)
	close(release)
	writers.Wait()
	close(outcomes)

	successes, stale := 0, 0
	var winner PlanAuthoringResult
	for value := range outcomes {
		switch {
		case value.err == nil:
			successes++
			winner = value.result
		case errors.Is(value.err, ErrPlanStale):
			stale++
		default:
			t.Fatalf("unexpected racing update error=%v", value.err)
		}
	}
	if successes != 1 || stale != 1 {
		t.Fatalf("racing update outcomes success=%d stale=%d", successes, stale)
	}
	data, err := os.ReadFile(winner.Path)
	if err != nil {
		t.Fatal(err)
	}
	document, err := plandoc.ParseVersioned(data)
	if err != nil || document.ContentID() != winner.ContentID {
		t.Fatalf("winning document id=%q want=%q err=%v", document.ContentID(), winner.ContentID, err)
	}
	assertPlanDirectoryEntries(t, filepath.Dir(winner.Path), "racing-update.md")
	subscription, snapshot := changes.Subscribe(10)
	changes.Unsubscribe(subscription)
	if len(snapshot.Events) != 1 || snapshot.Events[0].Name != "racing-update" || snapshot.Events[0].Operation != "update" {
		t.Fatalf("racing update changes=%#v", snapshot.Events)
	}
}

func TestPlanAuthoringConcurrentCreateHasExactlyOneConflict(t *testing.T) {
	_, manager, item := newPlanAuthoringHarness(t)
	changes := instructioncontext.NewChangeStream()
	left := &canonicalAuthoringTestHarness{PlanAuthoringService: NewPlanAuthoringService(manager, changes)}
	right := &canonicalAuthoringTestHarness{PlanAuthoringService: NewPlanAuthoringService(manager, changes)}
	ready := make(chan struct{}, 1)
	release := make(chan struct{})
	left.activationHook = func(point string) error {
		if point == "before-activate" {
			ready <- struct{}{}
			<-release
		}
		return nil
	}
	planBody, orderBody := planAuthoringFixture(false)

	errs := make(chan error, 2)
	var writers sync.WaitGroup
	writers.Add(2)
	run := func(service *canonicalAuthoringTestHarness) {
		defer writers.Done()
		_, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: item.ID, Mode: PlanCreate, Name: "racing-create",
			PlanContent: planBody, ImplementationOrder: orderBody,
		})
		errs <- err
	}
	go run(left)
	waitForPlanAuthoringBarrier(t, ready, 1)
	go run(right)
	close(release)
	writers.Wait()
	close(errs)

	successes, conflicts := 0, 0
	for err := range errs {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, ErrPlanConflict):
			conflicts++
		default:
			t.Fatalf("unexpected racing create error=%v", err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("racing create outcomes success=%d conflict=%d", successes, conflicts)
	}
	assertPlanDirectoryEntries(t, workspacestate.New(item.Path).PlansRoot(), "racing-create.md")
	subscription, snapshot := changes.Subscribe(10)
	changes.Unsubscribe(subscription)
	if len(snapshot.Events) != 1 || snapshot.Events[0].Name != "racing-create" || snapshot.Events[0].Operation != "create" {
		t.Fatalf("racing create changes=%#v", snapshot.Events)
	}
}

func TestPlanAuthoringFailsClosedWhenWorkspaceStateDisappearsDuringActivation(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	changes := instructioncontext.NewChangeStream()
	service.Changes = changes
	store := workspacestate.New(item.Path)
	service.activationHook = func(point string) error {
		if point == "before-activate" {
			return os.Remove(store.IdentityPath())
		}
		return nil
	}
	planBody, orderBody := planAuthoringFixture(false)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "deleted-state",
		PlanContent: planBody, ImplementationOrder: orderBody,
	}); err == nil || !errors.Is(err, ErrPlanStale) {
		t.Fatalf("deleted workspace state error=%v", err)
	}
	assertPlanDirectoryEntries(t, store.PlansRoot())
	subscription, snapshot := changes.Subscribe(10)
	changes.Unsubscribe(subscription)
	if len(snapshot.Events) != 0 {
		t.Fatalf("failed authoring emitted changes=%#v", snapshot.Events)
	}
}

func TestPlanAuthoringFailsClosedWhenWorkspaceRelocatesDuringActivation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not permit renaming the workspace while staged plan files remain open")
	}
	service, manager, item := newPlanAuthoringHarness(t)
	changes := instructioncontext.NewChangeStream()
	service.Changes = changes
	destination := filepath.Join(t.TempDir(), "relocated")
	service.activationHook = func(point string) error {
		if point != "before-activate" {
			return nil
		}
		if err := os.Rename(item.Path, destination); err != nil {
			return err
		}
		_, err := manager.Relocate(item.ID, destination)
		return err
	}
	planBody, orderBody := planAuthoringFixture(false)
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "relocated-state",
		PlanContent: planBody, ImplementationOrder: orderBody,
	}); err == nil || !errors.Is(err, ErrPlanStale) {
		t.Fatalf("relocated workspace error=%v", err)
	}
	assertPlanDirectoryEntries(t, workspacestate.New(destination).PlansRoot())
	subscription, snapshot := changes.Subscribe(10)
	changes.Unsubscribe(subscription)
	if len(snapshot.Events) != 0 {
		t.Fatalf("relocated failed authoring emitted changes=%#v", snapshot.Events)
	}
}

func waitForPlanAuthoringBarrier(t *testing.T, ready <-chan struct{}, count int) {
	t.Helper()
	for index := 0; index < count; index++ {
		select {
		case <-ready:
		case <-time.After(2 * time.Second):
			t.Fatalf("plan authoring writer %d did not reach activation barrier", index+1)
		}
	}
}

func assertPlanDirectoryEntries(t *testing.T, root string, expected ...string) {
	t.Helper()
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != len(expected) {
		t.Fatalf("plan directory entries=%#v want=%#v", entries, expected)
	}
	for index, name := range expected {
		if entries[index].Name() != name {
			t.Fatalf("plan directory entry[%d]=%q want=%q", index, entries[index].Name(), name)
		}
	}
}

func planAuthoringFixture(completed bool) (string, string) {
	mark := " "
	if completed {
		mark = "x"
	}
	return "# Persisted plan\n\n## Goal\nPersist safely.\n\n## Phase 1A - Persist state\n\n- [" + mark + "] Persist the state.\n\n## Acceptance\nState is durable.",
		"## Execution rules\nComplete the phase.\n\n## Why this order\nPersistence comes first.\n\n## Ordered phases\n\n- [" + mark + "] Phase 1A - Persist state\n\n## Terminal acceptance\n\n- [" + mark + "] Durable-state validation passes."
}
