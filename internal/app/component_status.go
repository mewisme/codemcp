package app

import (
	"errors"
	"time"

	"go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// ownerObservation contains only deliberately selected scalar information.
// Owner errors, credentials, paths, prompts, logs and response bodies cannot
// enter a status projection even when the source struct contains them.
type ownerObservation struct {
	known, running, ready, degraded bool
	generation                      uint64
	phase                           statussync.Phase
	reason                          string
	details                         map[string]int64
}

func componentStatus(desc ComponentDescriptor, observed ownerObservation, at time.Time) (statussync.Target, error) {
	target := statussync.Target{
		ID: desc.ID, Kind: desc.Kind, Owner: desc.Owner,
		Phase: statussync.PhaseUnknown, Health: statussync.HealthUnknown,
		Enabled: copyBool(desc.Enabled), Configured: copyBool(desc.Configured),
		Generation: observed.generation, ObservedAt: at.UTC(),
		Actions: make([]statussync.Eligibility, 0, len(desc.Actions)),
	}
	for _, action := range desc.Actions {
		// Permission to operate is never implied by a source-side capability.
		target.Actions = append(target.Actions, statussync.Eligibility{Action: action.Name, Supported: action.Supported})
	}
	switch desc.State {
	case ComponentDisabled:
		target.Phase, target.Health, target.ReasonCode = statussync.PhaseStopped, statussync.HealthDisabled, "disabled"
	case ComponentUnsupported:
		target.Phase, target.Health, target.ReasonCode = statussync.PhaseUnsupported, statussync.HealthUnsupported, "unsupported"
	case ComponentUnavailable:
		target.ReasonCode = "unavailable"
	default:
		if observed.known {
			switch {
			case observed.ready && !observed.degraded:
				target.Phase, target.Health, target.Ready = statussync.PhaseReady, statussync.HealthHealthy, true
			case observed.degraded:
				target.Phase, target.Health, target.ReasonCode = statussync.PhaseRunning, statussync.HealthDegraded, "not_ready"
			case observed.running:
				target.Phase, target.Health, target.ReasonCode = statussync.PhaseRunning, statussync.HealthUnknown, "not_ready"
			default:
				target.Phase, target.ReasonCode = statussync.PhaseStopped, "not_ready"
			}
		} else {
			target.ReasonCode = "unknown"
		}
	}
	if target.Ready && ((target.Enabled != nil && !*target.Enabled) || (target.Configured != nil && !*target.Configured)) {
		// Config state wins over an asynchronous owner observation.
		target.Ready, target.Phase, target.Health, target.ReasonCode = false, statussync.PhaseStopped, statussync.HealthDisabled, "disabled"
	}
	if (observed.reason == "dependency_unavailable" || observed.reason == "start_failed" || observed.reason == "registration_failed" || observed.reason == "worker_start_failed" || observed.reason == "unsupported") && !target.Ready && desc.State != ComponentDisabled && desc.State != ComponentUnsupported {
		target.ReasonCode = observed.reason
		if observed.reason == "unsupported" {
			target.Phase, target.Health = statussync.PhaseUnsupported, statussync.HealthUnsupported
		} else if observed.reason == "registration_failed" || observed.reason == "worker_start_failed" || observed.reason == "start_failed" {
			target.Phase, target.Health = statussync.PhaseFailed, statussync.HealthUnhealthy
		}
	}
	if !target.Ready && observed.phase != "" && desc.State != ComponentDisabled && desc.State != ComponentUnsupported && desc.State != ComponentUnavailable {
		target.Phase = observed.phase
		if observed.phase == statussync.PhaseFailed {
			target.Health, target.ReasonCode = statussync.HealthUnhealthy, "unavailable"
		}
	}
	for name, value := range observed.details {
		if value < 0 {
			return statussync.Target{}, errors.New("invalid status owner counter")
		}
		if target.Details == nil {
			target.Details = map[string]int64{}
		}
		target.Details[name] = value
	}
	if err := target.Validate(); err != nil {
		return statussync.Target{}, errors.New("invalid sanitized status owner projection")
	}
	return target, nil
}

func copyBool(value *bool) *bool {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

// The following instance adapters accept snapshots *already authorized and
// selected by their domain owners*. They do not enumerate agents, approvals or
// processes globally, refresh a browser backend or open a connection.
func ProjectAgentStatus(runID string, value agent.Snapshot, at time.Time) (statussync.BoundTarget, error) {
	id, err := statussync.MakeTargetID(statussync.KindAgent, string(value.ID))
	if err != nil {
		return statussync.BoundTarget{}, errors.New("invalid agent status identity")
	}
	phase := statussync.PhaseRunning
	switch string(value.State) {
	case "completed":
		phase = statussync.PhaseStopped
	case "failed", "expired", "blocked":
		phase = statussync.PhaseFailed
	case "cancelled":
		phase = statussync.PhaseStopped
	case "starting", "claiming":
		phase = statussync.PhaseStarting
	case "partial":
		phase = statussync.PhaseStopped
	}
	status := statussync.Target{
		ID: id, Kind: statussync.KindAgent, Owner: "agent.Manager", Phase: phase,
		Health: statussync.HealthUnknown, Generation: value.AttemptGeneration,
		Revision: value.Revision, ObservedAt: at.UTC(),
	}
	// Completion is terminal, not a live service readiness promise.
	if err := status.Validate(); err != nil {
		return statussync.BoundTarget{}, errors.New("invalid agent status projection")
	}
	return statussync.BoundTarget{Target: status, RunID: runID, WorkspaceID: value.WorkspaceID}, nil
}

func ProjectApprovalStatus(runID string, value approval.Request, at time.Time) (statussync.BoundTarget, error) {
	id, err := statussync.MakeTargetID(statussync.KindApproval, value.ID)
	if err != nil {
		return statussync.BoundTarget{}, errors.New("invalid approval status identity")
	}
	phase := statussync.PhaseRunning
	switch string(value.Status) {
	case "approved", "consumed", "denied", "cancelled":
		phase = statussync.PhaseStopped
	case "expired":
		phase = statussync.PhaseFailed
	}
	status := statussync.Target{ID: id, Kind: statussync.KindApproval, Owner: "approval.Manager", Phase: phase, Health: statussync.HealthUnknown, ObservedAt: at.UTC()}
	if err := status.Validate(); err != nil {
		return statussync.BoundTarget{}, errors.New("invalid approval status projection")
	}
	return statussync.BoundTarget{Target: status, RunID: runID, WorkspaceID: value.WorkspaceID}, nil
}

func ProjectExecutionStatus(runID string, value shell.ExecutionInfo, at time.Time) (statussync.BoundTarget, error) {
	id, err := statussync.MakeTargetID(statussync.KindExecution, value.ID)
	if err != nil {
		return statussync.BoundTarget{}, errors.New("invalid execution status identity")
	}
	phase := statussync.PhaseRunning
	switch value.Status {
	case shell.ExecutionStatusSuccess, shell.ExecutionStatusCancelled:
		phase = statussync.PhaseStopped
	case shell.ExecutionStatusFailed, shell.ExecutionStatusTimedOut, shell.ExecutionStatusInterrupted:
		phase = statussync.PhaseFailed
	}
	status := statussync.Target{ID: id, Kind: statussync.KindExecution, Owner: "runtime.shell.ExecutionHub", Phase: phase, Health: statussync.HealthUnknown, ObservedAt: at.UTC()}
	if err := status.Validate(); err != nil {
		return statussync.BoundTarget{}, errors.New("invalid execution status projection")
	}
	return statussync.BoundTarget{Target: status, RunID: runID, WorkspaceID: value.WorkspaceID}, nil
}

func ProjectProcessStatus(runID, workspaceID string, value shell.ProcessInfo, at time.Time) (statussync.BoundTarget, error) {
	id, err := statussync.MakeTargetID(statussync.KindProcess, value.ID)
	if err != nil {
		return statussync.BoundTarget{}, errors.New("invalid process status identity")
	}
	phase := statussync.PhaseStopped
	if value.Running {
		phase = statussync.PhaseRunning
	}
	status := statussync.Target{ID: id, Kind: statussync.KindProcess, Owner: "runtime.shell.ProcessManager", Phase: phase, Health: statussync.HealthUnknown, ObservedAt: at.UTC()}
	if err := status.Validate(); err != nil {
		return statussync.BoundTarget{}, errors.New("invalid process status projection")
	}
	return statussync.BoundTarget{Target: status, RunID: runID, WorkspaceID: workspaceID}, nil
}

// NativeWebViewObservation is a narrow advertisement from the Rust-owned,
// authenticated, run-bound surface controller. Go never guesses native
// WebView readiness from a browser integration or tunnel state.
type NativeWebViewObservation struct {
	RunID      string
	Generation uint64
	Running    bool
	Ready      bool
}

func ProjectNativeWebViewStatus(value NativeWebViewObservation, at time.Time) (statussync.BoundTarget, error) {
	if value.RunID == "" || (value.Ready && !value.Running) {
		return statussync.BoundTarget{}, errors.New("invalid native status advertisement")
	}
	desc := ComponentDescriptor{ID: "desktop:native-webviews", Kind: statussync.KindDesktop, Owner: "desktop.tauri.native", State: ComponentInspectOnly, NativeOwner: true}
	status, err := componentStatus(desc, ownerObservation{known: true, running: value.Running, ready: value.Ready, generation: value.Generation}, at)
	if err != nil {
		return statussync.BoundTarget{}, err
	}
	return statussync.BoundTarget{Target: status, RunID: value.RunID}, nil
}

// ComponentInvalidation is a non-revisioned post-commit hint. An all-target
// hint forces the future hub to re-enumerate the canonical descriptor catalog
// (e.g. after config commit). It carries no payload or unauthorized scope.
type ComponentInvalidation struct {
	Targets        []statussync.TargetID
	RefreshCatalog bool
}

// Existing committed activity events are translated into *hints* rather than
// revisions. The status hub will deduplicate and publish after re-reading
// actual owner snapshots. Never forward event Message/Raw/CallID fields.
func ComponentInvalidationForActivity(event activity.Event) ComponentInvalidation {
	switch {
	case event.Source == "tunnel" && len(event.Kind) >= len("tunnel.") && event.Kind[:len("tunnel.")] == "tunnel.":
		return ComponentInvalidation{Targets: []statussync.TargetID{"service:tunnel"}}
	case event.Source == "runtime" && (event.Kind == "runtime.lifecycle" || event.Kind == "runtime.config"):
		return ComponentInvalidation{Targets: []statussync.TargetID{"runtime"}, RefreshCatalog: true}
	case event.Source == "runtime" && event.Kind == "runtime.service":
		id := statussync.TargetID("service:" + event.Tool)
		if len(event.Tool) >= len("upstream:") && event.Tool[:len("upstream:")] == "upstream:" {
			id = statussync.TargetID(event.Tool)
		}
		if _, _, err := statussync.ParseTargetID(string(id)); err == nil {
			return ComponentInvalidation{Targets: []statussync.TargetID{id}}
		}
	case event.Source == "runtime" && event.Kind == "runtime.action":
		id, _, err := statussync.ParseTargetID(event.Tool)
		if err == nil {
			return ComponentInvalidation{Targets: []statussync.TargetID{id}}
		}
	default:
		return ComponentInvalidation{}
	}
	return ComponentInvalidation{}
}

func ComponentInvalidationFromActivity(event activity.Event) []statussync.TargetID {
	return ComponentInvalidationForActivity(event).Targets
}

// Domain streams already publish after their own state commit and provide
// workspace-filtered subscriptions. These pure mappers deliberately discard
// whole agent/approval/execution/process records; consumers must maintain the
// producer's workspace and actor authorization, including claim generation.
func ComponentInvalidationForAgentEvent(event agent.Event) ComponentInvalidation {
	if event.Agent.WorkspaceID == "" {
		return ComponentInvalidation{}
	}
	id, err := statussync.MakeTargetID(statussync.KindAgent, string(event.Agent.ID))
	if err != nil {
		return ComponentInvalidation{}
	}
	return ComponentInvalidation{Targets: []statussync.TargetID{id}}
}

func ComponentInvalidationForApprovalEvent(event approval.Event) ComponentInvalidation {
	if event.WorkspaceID == "" {
		return ComponentInvalidation{}
	}
	if event.Subject == approval.EventSubjectRequest {
		id, err := statussync.MakeTargetID(statussync.KindApproval, event.RequestID)
		if err == nil {
			return ComponentInvalidation{Targets: []statussync.TargetID{id}}
		}
	}
	return ComponentInvalidation{Targets: []statussync.TargetID{"service:approval-manager"}}
}

func ComponentInvalidationForExecutionEvent(event shell.ExecutionFeedEvent) ComponentInvalidation {
	// Output and progress events can contain unbounded stdout/stderr and are
	// intentionally NOT compact status invalidations.
	if event.WorkspaceID == "" || (event.Type != "started" && event.Type != "completed") {
		return ComponentInvalidation{}
	}
	id, err := statussync.MakeTargetID(statussync.KindExecution, event.ExecutionID)
	if err != nil {
		return ComponentInvalidation{}
	}
	return ComponentInvalidation{Targets: []statussync.TargetID{id}}
}

func ComponentInvalidationForProcessTerminal(event shell.BackgroundWorkTerminalEvent) ComponentInvalidation {
	if event.WorkspaceID == "" {
		return ComponentInvalidation{}
	}
	id, err := statussync.MakeTargetID(statussync.KindProcess, event.ProcessID)
	if err != nil {
		return ComponentInvalidation{}
	}
	return ComponentInvalidation{Targets: []statussync.TargetID{id}}
}

func (a *App) publishComponentStatusActivity(kind, service string) {
	if a != nil && a.Activity != nil {
		a.Activity.Publish(activity.Event{Kind: kind, Source: "runtime", Tool: service})
	}
}
