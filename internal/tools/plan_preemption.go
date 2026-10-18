package tools

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	gitpkg "go.mewis.me/codemcp/internal/git"
	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
)

type PlanResumeAssessment = projectcontext.PlanResumeSummary

type deferredPlan struct {
	binding     plandoc.ExecutionBinding
	urgent      string
	sourceHead  string
	cooperative bool
}

type preemptionState struct {
	mu         sync.Mutex
	displaced  map[string]deferredPlan
	lastSignal map[string]string
}

func preemptionKey(workspace, worktree, name string) string {
	return workspace + "\x00" + worktree + "\x00" + name
}

func (r *Runtime) preemptionDecision(binding plandoc.ExecutionBinding, closed bool) (projectcontext.PhasePreemption, error) {
	if r == nil || r.Workspaces == nil {
		return projectcontext.PhasePreemption{}, errors.New("plan runtime unavailable")
	}
	item, err := r.Workspaces.Get(binding.WorkspaceID)
	if err != nil {
		return projectcontext.PhasePreemption{}, err
	}
	preview, err := projectcontext.PreviewPlanQueue(item.Path, binding.WorktreeID, binding.PlanName, nil)
	if err != nil {
		return projectcontext.PhasePreemption{}, err
	}
	return projectcontext.AssessPhasePreemption(preview, binding.PlanName, closed)
}

func (r *Runtime) gitSourceSnapshot(ctx context.Context, workspaceID, worktreeID string) (string, error) {
	if r == nil || r.Workspaces == nil {
		return "", errors.New("workspace source is unavailable")
	}
	item, err := r.Workspaces.Get(workspaceID)
	if err != nil {
		return "", err
	}
	path := item.Path
	if r.Shell != nil {
		if shell, readErr := r.Shell.Status(workspaceID); readErr == nil && strings.TrimSpace(shell.CWD) != "" {
			path = shell.CWD
		}
	}
	worktree, err := plandoc.ResolveWorktree(ctx, item.Path, path)
	if err != nil {
		return "", err
	}
	if worktree.ID != worktreeID {
		return "", errors.New("git source is not the bound worktree; cannot transfer execution authority")
	}
	status, err := gitpkg.Run(ctx, worktree.Root, "status", "--porcelain=v1", "--untracked-files=normal")
	if err != nil || status.ExitCode != 0 {
		return "", fmt.Errorf("cannot verify clean Git source for safe phase transfer: %w", errors.Join(err, errors.New(strings.TrimSpace(status.Stderr))))
	}
	if strings.TrimSpace(status.Stdout) != "" {
		return "", errors.New("source contains uncommitted or untracked changes; commit or explicitly reconcile them before priority handoff")
	}
	head, err := gitpkg.Run(ctx, worktree.Root, "rev-parse", "HEAD")
	if err != nil || head.ExitCode != 0 || strings.TrimSpace(head.Stdout) == "" {
		return "", fmt.Errorf("source revision cannot be verified before plan preemption: %w", err)
	}
	return strings.TrimSpace(head.Stdout), nil
}

func (r *Runtime) guardPreemptionTerminal(_ context.Context, binding plandoc.ExecutionBinding, status string) error {
	if binding.SchemaVersion != plandoc.V2SchemaVersion {
		return nil
	}
	decision, err := r.preemptionDecision(binding, binding.Closed)
	if err != nil {
		return err
	}
	if !decision.RequiredAtBoundary {
		return nil
	}
	if !binding.Closed {
		return fmt.Errorf("urgent plan %q is ready, but active phase %s cannot be released before a verified safe boundary; mid-phase interruption is not enabled", decision.UrgentPlan, binding.Phase.ID)
	}
	if status != "completed" {
		return fmt.Errorf("urgent plan %q requires agent_complete(status=completed) after canonical phase closure; partial/blocked/cancelled cannot bypass safe handoff", decision.UrgentPlan)
	}
	return nil
}

func (r *Runtime) verifyPhasePreemptionHandoff(ctx context.Context, binding plandoc.ExecutionBinding) error {
	if binding.SchemaVersion != plandoc.V2SchemaVersion || !binding.Closed {
		return nil
	}
	decision, err := r.preemptionDecision(binding, true)
	if err != nil {
		return err
	}
	if !decision.RequiredAtBoundary {
		return nil
	}
	provider, ok := r.planAuthoringProvider().(interface {
		VerifyBoundPhaseHandoffEvidence(context.Context, plandoc.ExecutionBinding) error
	})
	if !ok {
		return errors.New("canonical handoff evidence verifier unavailable")
	}
	if err := provider.VerifyBoundPhaseHandoffEvidence(ctx, binding); err != nil {
		return err
	}
	_, err = r.gitSourceSnapshot(ctx, binding.WorkspaceID, binding.WorktreeID)
	return err
}

func (r *Runtime) recordAcceptedPreemption(ctx context.Context, binding plandoc.ExecutionBinding) {
	if r == nil || binding.SchemaVersion != plandoc.V2SchemaVersion || !binding.Closed {
		return
	}
	defer r.observePreemptionRefresh(binding.WorkspaceID, binding.WorktreeID)
	decision, err := r.preemptionDecision(binding, true)
	if err != nil || !decision.RequiredAtBoundary {
		return
	}
	head, err := r.gitSourceSnapshot(ctx, binding.WorkspaceID, binding.WorktreeID)
	if err != nil {
		return
	}
	key := preemptionKey(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	r.phasePreemptions.mu.Lock()
	if r.phasePreemptions.displaced == nil {
		r.phasePreemptions.displaced = make(map[string]deferredPlan)
	}
	r.phasePreemptions.displaced[key] = deferredPlan{binding: binding, urgent: decision.UrgentPlan, sourceHead: head}
	r.phasePreemptions.mu.Unlock()
	if r.InstructionChanges != nil {
		r.InstructionChanges.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: binding.WorkspaceID, WorktreeID: binding.WorktreeID,
			Name: binding.PlanName, Operation: "phase_preemption_handoff",
			PreviousContentID: binding.BaselineContentID, TargetContentID: decision.UrgentContentID,
			Rationale: "Verified canonical phase completion and clean source; urgent " + decision.UrgentPlan + " receives next admission.",
		})
	}
}

func (r *Runtime) assessPlanResume(ctx context.Context, binding plandoc.ExecutionBinding) (*PlanResumeAssessment, error) {
	key := preemptionKey(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	r.phasePreemptions.mu.Lock()
	state, exists := r.phasePreemptions.displaced[key]
	r.phasePreemptions.mu.Unlock()
	if !exists {
		durable, err := r.loadInterruptionHandoff(binding)
		if err != nil {
			return nil, err
		}
		if durable == nil {
			return nil, nil
		}
		state = *durable
	} else if state.cooperative {
		durable, err := r.loadInterruptionHandoff(binding)
		if err != nil {
			return nil, err
		}
		if durable == nil || durable.sourceHead != state.sourceHead {
			return nil, errors.New("cooperative handoff reference was removed or changed; explicit operator reconciliation required")
		}
	}
	if state.binding.BaselineContentID != binding.BaselineContentID ||
		state.binding.CompletedPhases != binding.CompletedPhases ||
		state.binding.PlanName != binding.PlanName {
		return nil, errors.New("displaced plan changed since safe handoff; inspect current canonical state before resuming")
	}
	head, err := r.gitSourceSnapshot(ctx, binding.WorkspaceID, binding.WorktreeID)
	if err != nil {
		return nil, err
	}
	return &PlanResumeAssessment{
		Name: binding.PlanName, ContentID: binding.BaselineContentID, PreviousPhase: state.binding.Phase.ID,
		CompletedPhases: binding.CompletedPhases, UrgentPlan: state.urgent,
		SourceHeadChanged: head != state.sourceHead, SourceReviewed: true,
		Reason: "Current canonical revision, task/phase checkpoint and clean source were revalidated; source HEAD change is reported without restoring or rewriting files.",
	}, nil
}

func (r *Runtime) markPlanResumed(binding plandoc.ExecutionBinding) {
	key := preemptionKey(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	r.phasePreemptions.mu.Lock()
	state, found := r.phasePreemptions.displaced[key]
	delete(r.phasePreemptions.displaced, key)
	r.phasePreemptions.mu.Unlock()
	if !found {
		if persisted, err := r.loadInterruptionHandoff(binding); err == nil && persisted != nil {
			state = *persisted
			found = true
		}
	}
	if found && state.cooperative {
		r.clearInterruptionHandoff(binding)
	}
	if found && r.InstructionChanges != nil {
		r.InstructionChanges.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: binding.WorkspaceID, WorktreeID: binding.WorktreeID,
			Name: binding.PlanName, Operation: "phase_preemption_resumed",
			PreviousContentID: state.binding.BaselineContentID, NewContentID: binding.BaselineContentID,
			Rationale: "Canonical next phase admitted after urgent work; original task progress and priority preserved.",
		})
	}
}

func (r *Runtime) observePreemptionRefresh(workspaceID, worktreeID string) {
	if r == nil || r.Workspaces == nil || r.PlanExecutions == nil {
		return
	}
	item, err := r.Workspaces.Get(workspaceID)
	if err != nil {
		return
	}
	bindings := r.PlanExecutions.WorktreeBindings(workspaceID, worktreeID)
	leases := make([]projectcontext.PlanQueueLease, 0, len(bindings))
	for _, value := range bindings {
		leases = append(leases, projectcontext.PlanQueueLease{PlanName: value.PlanName, PhaseID: value.PhaseID, Closed: value.Closed})
	}
	preview, err := projectcontext.PreviewPlanQueue(item.Path, worktreeID, "", leases)
	if err != nil || !preview.ScanComplete {
		return
	}
	key := workspaceID + "\x00" + worktreeID
	current := ""
	if preview.Preemption != nil {
		current = preview.Preemption.Incumbent + "|" + preview.Preemption.UrgentPlan + "|" + preview.Preemption.UrgentContentID
	}
	r.phasePreemptions.mu.Lock()
	if r.phasePreemptions.lastSignal == nil {
		r.phasePreemptions.lastSignal = make(map[string]string)
	}
	previous := r.phasePreemptions.lastSignal[key]
	if current == previous {
		r.phasePreemptions.mu.Unlock()
		return
	}
	if current == "" {
		delete(r.phasePreemptions.lastSignal, key)
	} else {
		r.phasePreemptions.lastSignal[key] = current
	}
	r.phasePreemptions.mu.Unlock()
	if r.InstructionChanges == nil || previous == "" && current == "" {
		return
	}
	if current != "" {
		r.InstructionChanges.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: workspaceID, WorktreeID: worktreeID,
			Name: preview.Preemption.Incumbent, Operation: "priority_preemption_ready",
			TargetContentID: preview.Preemption.UrgentContentID, Rationale: preview.Preemption.Reason,
		})
	} else {
		r.InstructionChanges.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: workspaceID, WorktreeID: worktreeID,
			Name: "execution-queue", Operation: "priority_preemption_resolved",
			Rationale: "A current complete queue no longer has an eligible higher-priority urgent handoff.",
		})
	}
}
