package tools

import (
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/instructioncontext"
)

func TestExpiredCooperativeInterruptIsAuditedButNeverTransfersLease(t *testing.T) {
	runtime := &Runtime{InstructionChanges: instructioncontext.NewChangeStream()}
	record := PlanInterruptReceipt{
		ID: "0123456789abcdef0123456789abcdef", WorkspaceID: "workspace", WorktreeID: "main",
		Name: "current-owner", UrgentPlan: "incident", State: "requested", Deadline: time.Now().Add(-time.Minute),
	}
	runtime.planInterrupts.byWorktree = map[string]PlanInterruptReceipt{interruptScope("workspace", "main"): record}
	first := runtime.inspectedInterrupt("workspace", "main", "current-owner")
	if first == nil || first.State != "expired" {
		t.Fatalf("unacknowledged expiry not surfaced: %#v", first)
	}
	next := runtime.inspectedInterrupt("workspace", "main", "current-owner")
	if next == nil || next.State != "expired" {
		t.Fatalf("expired status was cleared: %#v", next)
	}
	_, snapshot := runtime.InstructionChanges.Subscribe(64)
	count := 0
	for _, event := range snapshot.Events {
		if event.Operation == "plan_interrupt_expired" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("expected one bounded expiry audit, got %d", count)
	}
	if runtime.planInterrupts.byWorktree[interruptScope("workspace", "main")].State != "expired" {
		t.Fatal("expired request was incorrectly acknowledged or released")
	}
}
