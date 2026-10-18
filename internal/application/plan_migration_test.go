package application

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestLegacyPlanMigrationRequiresPreviewCASAndOptIn(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	body, order := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "legacy-transition",
		PlanContent: body, ImplementationOrder: order,
	})
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	req := PlanMigrationRequest{WorkspaceID: workspace.ID, Name: "legacy-transition", ExpectedContentID: created.ContentID, DryRun: true}
	preview, err := service.MigrateV1(t.Context(), req)
	if err != nil || !preview.DryRun || preview.ContentID == created.ContentID || preview.CompletedPhaseCount != created.CompletedPhaseCount {
		t.Fatalf("migration preview=%#v, err=%v", preview, err)
	}
	if current, err := os.ReadFile(created.Path); err != nil || !bytes.Equal(current, original) {
		t.Fatalf("dry-run changed original: %v", err)
	}
	req.DryRun = false
	if _, err = service.MigrateV1(t.Context(), req); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("migration without opt-in: %v", err)
	}
	req.AcknowledgeMigration = true
	req.PreviewContentID = preview.ContentID
	req.ExpectedContentID = "sha256:" + string(bytes.Repeat([]byte("0"), 64))
	if _, err = service.MigrateV1(t.Context(), req); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("migration with stale revision: %v", err)
	}
	req.ExpectedContentID = created.ContentID
	converted, err := service.MigrateV1(t.Context(), req)
	if err != nil || converted.DryRun || converted.ContentID != preview.ContentID {
		t.Fatalf("opt-in conversion=%#v, err=%v", converted, err)
	}
	stored, err := os.ReadFile(converted.Path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(stored, []byte("# Implementation order")) || !bytes.Contains(stored, []byte("schema_version: 2")) {
		t.Fatalf("converted V2 retains legacy structure: %s", stored)
	}
	parsed, err := plandoc.ParseVersioned(stored)
	if err != nil || parsed.SchemaVersion() != 2 || parsed.ContentID() != converted.ContentID {
		t.Fatalf("converted plan invalid: %v", err)
	}
	if _, err := service.MigrateV1(t.Context(), req); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("replayed migration: %v", err)
	}
}

func TestLegacyPlanMigrationRejectsBindingsAndHistory(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	body, order := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "protected-transition",
		PlanContent: body, ImplementationOrder: order,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := PlanMigrationRequest{WorkspaceID: workspace.ID, Name: "protected-transition", ExpectedContentID: created.ContentID, DryRun: true}
	service.SchedulingLeaseActive = func(_, _, _ string) bool { return true }
	if _, err = service.MigrateV1(t.Context(), req); !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("bound migration allowed: %v", err)
	}
	service.SchedulingLeaseActive = nil
	completedBody, completedOrder := planAuthoringFixture(true)
	archived, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: req.Name,
		ExpectedContentID: created.ContentID, PlanContent: completedBody, ImplementationOrder: completedOrder,
	})
	if err != nil || !archived.Archived {
		t.Fatalf("archive source: %v", err)
	}
	req.ExpectedContentID = archived.ContentID
	if _, err = service.MigrateV1(t.Context(), req); !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("archived plan migration allowed: %v", err)
	}
}

func TestLegacyPlanMigrationReportsAmbiguityWithoutModifyingSource(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	body, order := planAuthoringFixture(false)
	body = strings.Replace(body, "- [ ] Persist the state.", "- [ ] Persist the state.\n- [X] Ambiguous checkbox.", 1)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "ambiguous-source",
		PlanContent: body, ImplementationOrder: order,
	})
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	req := PlanMigrationRequest{WorkspaceID: workspace.ID, Name: "ambiguous-source", ExpectedContentID: created.ContentID, DryRun: true}
	preview, err := service.MigrateV1(t.Context(), req)
	if err != nil || preview.Ready || len(preview.Report.Blockers) == 0 || len(preview.Report.Ambiguities) == 0 {
		t.Fatalf("ambiguous preview did not explain blockers: %#v %v", preview, err)
	}
	updated, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(updated, original) {
		t.Fatalf("ambiguous preview mutated source: %v", err)
	}
	req.DryRun = false
	req.AcknowledgeMigration = true
	req.PreviewContentID = preview.ContentID
	if _, err = service.MigrateV1(t.Context(), req); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("ambiguous conversion unexpectedly activated: %v", err)
	}
}

func TestLegacyPlanMigrationRollbackRetainsSource(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	body, order := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "rollback-source",
		PlanContent: body, ImplementationOrder: order,
	})
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	req := PlanMigrationRequest{WorkspaceID: workspace.ID, Name: "rollback-source", ExpectedContentID: created.ContentID, DryRun: true}
	preview, err := service.MigrateV1(t.Context(), req)
	if err != nil || !preview.Ready {
		t.Fatalf("preview: %#v %v", preview, err)
	}
	req.DryRun = false
	req.AcknowledgeMigration = true
	req.PreviewContentID = preview.ContentID
	service.activationHook = func(point string) error {
		if point == "after-backup" {
			return errors.New("injected activation failure")
		}
		return nil
	}
	if _, err := service.MigrateV1(t.Context(), req); err == nil {
		t.Fatal("migration activation failure was not propagated")
	}
	current, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(current, original) {
		t.Fatalf("rollback did not restore legacy document: %v", err)
	}
}
