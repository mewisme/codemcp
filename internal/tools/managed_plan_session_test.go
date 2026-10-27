package tools

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestCancelledManagedPlanSessionCanBeRecoveredWithoutClosingTransport(t *testing.T) {
	for _, directClaim := range []bool{false, true} {
		t.Run(map[bool]string{false: "claim-tool", true: "trusted-claim"}[directClaim], func(t *testing.T) {
			runtime, workspaceID, _, spawned, credential := newClaimToolRuntime(t)
			t.Cleanup(func() { _ = cleanupBootstrapRuntime(runtime) })
			ctx := WithMCPSessionID(context.Background(), "cancelled-plan-owner")
			if directClaim {
				if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(ctx)); err != nil {
					t.Fatal(err)
				}
				result, err := runtime.Call(ctx, "shell_status", map[string]any{"workspace_id": workspaceID})
				if err != nil || result.IsError {
					t.Fatalf("claimed tool: %v %#v", err, result)
				}
			} else {
				result, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{"agent_id": string(spawned.ID), "token": credential.Token()})
				if err != nil || result.IsError {
					t.Fatalf("claim: %v %#v", err, result)
				}
			}
			state := t.TempDir()
			binding := plandoc.ExecutionBinding{
				WorkspaceID: workspaceID, WorktreeID: plandoc.MainWorktreeID,
				PlanName: "interrupted-work", SchemaVersion: plandoc.V2SchemaVersion,
				BaselineContentID: "sha256:" + strings.Repeat("a", 64),
				Phase:             plandoc.Phase{ID: "1", Title: "Pending work"},
			}
			if _, err := runtime.PlanExecutions.BindScoped(RuntimeStateKey(ctx), binding, state); err != nil {
				t.Fatal(err)
			}
			finish, err := runtime.PlanExecutions.BeginMutation(RuntimeStateKey(ctx), workspaceID, plandoc.MainWorktreeID)
			if err != nil {
				t.Fatal(err)
			}
			defer finish()
			if _, err := runtime.Agents.Cancel(t.Context(), managedagent.OperatorController(), spawned.ID); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(5 * time.Second)
			for runtime.PlanExecutions.AssertWorktreeLease(RuntimeStateKey(ctx), workspaceID, plandoc.MainWorktreeID) == nil {
				if time.Now().After(deadline) {
					t.Fatal("cancelled managed attempt retained plan execution authority")
				}
				time.Sleep(time.Millisecond)
			}
			if err := runtime.PlanExecutions.RecoverUncertainLease(state, workspaceID, plandoc.MainWorktreeID, func() error { return nil }); !errors.Is(err, plandoc.ErrExecutionBindingConflict) {
				t.Fatalf("recovery bypassed pending mutation: %v", err)
			}
			finish()
			if _, err := runtime.PlanExecutions.BindScoped("replacement", binding, state); !errors.Is(err, plandoc.ErrExecutionRecoveryRequired) {
				t.Fatalf("replacement bypassed operator recovery: %v", err)
			}
			if err := runtime.PlanExecutions.RecoverUncertainLease(state, workspaceID, plandoc.MainWorktreeID, func() error { return errors.New("denied") }); !errors.Is(err, plandoc.ErrExecutionBindingConflict) {
				t.Fatalf("operator denial bypassed: %v", err)
			}
			if err := runtime.PlanExecutions.RecoverUncertainLease(state, workspaceID, plandoc.MainWorktreeID, func() error { return nil }); err != nil {
				t.Fatalf("approved recovery without transport close: %v", err)
			}
			if _, err := runtime.PlanExecutions.BindScoped("replacement", binding, state); err != nil {
				t.Fatalf("replacement bind: %v", err)
			}
			runtime.PlanExecutions.EndSession("replacement")
		})
	}
}
