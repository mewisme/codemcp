package application

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestPlanArchiveMovesWithoutCompleting(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, order := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: item.ID, Mode: PlanCreate, Name: "abandoned-work", PlanContent: planBody, ImplementationOrder: order})
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	request := PlanArchiveRequest{WorkspaceID: item.ID, Name: "abandoned-work", ExpectedContentID: created.ContentID}
	dry, err := service.Archive(t.Context(), PlanArchiveRequest{WorkspaceID: request.WorkspaceID, Name: request.Name, ExpectedContentID: request.ExpectedContentID, DryRun: true})
	if err != nil || !dry.DryRun {
		t.Fatalf("dry run: %#v %v", dry, err)
	}
	if _, err := os.Stat(created.Path); err != nil {
		t.Fatalf("dry-run moved file: %v", err)
	}
	archived, err := service.Archive(t.Context(), request)
	if err != nil || !archived.Archived {
		t.Fatalf("archive: %#v %v", archived, err)
	}
	if want := filepath.Join(filepath.Dir(created.Path), plandoc.ArchiveNamespace(), "abandoned-work.md"); archived.Path != want {
		t.Fatalf("archive path=%q want=%q", archived.Path, want)
	}
	if _, err := os.Stat(created.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("active plan still exists: %v", err)
	}
	after, err := os.ReadFile(archived.Path)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("archival changed plan content")
	}
	parsed, err := plandoc.ParseVersioned(after)
	if err != nil || parsed.Status() != plandoc.StatusPending {
		t.Fatalf("archived status=%q err=%v", parsed.Status(), err)
	}
	if _, err := service.Archive(t.Context(), request); !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("double archive=%v", err)
	}
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: item.ID, Mode: PlanCreate, Name: "abandoned-work", PlanContent: planBody, ImplementationOrder: order}); err == nil {
		t.Fatal("archived name allowed for new active plan")
	}
}

func TestPlanArchiveRejectsStaleAndCollision(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	planBody, order := planAuthoringFixture(false)
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: item.ID, Mode: PlanCreate, Name: "stale-archive", PlanContent: planBody, ImplementationOrder: order})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Archive(t.Context(), PlanArchiveRequest{WorkspaceID: item.ID, Name: "stale-archive", ExpectedContentID: "sha256:" + "0000000000000000000000000000000000000000000000000000000000000000"}); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("stale archive=%v", err)
	}
	if _, err := os.Stat(created.Path); err != nil {
		t.Fatalf("stale request moved source: %v", err)
	}
	dir := filepath.Join(filepath.Dir(created.Path), plandoc.ArchiveNamespace())
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "stale-archive.md"), []byte("collision"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Archive(t.Context(), PlanArchiveRequest{WorkspaceID: item.ID, Name: "stale-archive", ExpectedContentID: created.ContentID}); err == nil {
		t.Fatal("collision was accepted")
	}
	if _, err := os.Stat(created.Path); err != nil {
		t.Fatalf("collision moved active plan: %v", err)
	}
}
