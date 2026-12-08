package app

import (
	"errors"
	"time"

	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/upstream"
)

// ReadComponentStatuses is an explicitly authorized read of freshly projected
// canonical owner snapshots. It must only be called with a server-created
// Scope and the active runtime's authenticated run ID, never request-authored
// identity fields. The runtime-control HTTP route authenticates its bearer
// separately and constructs the scope server-side, never from client data.
func (a *App) ReadComponentStatuses(scope statussync.Scope, runID, workspaceFilter string, requested []statussync.TargetID) ([]statussync.Target, error) {
	if a == nil {
		return nil, errors.New("runtime status owner is unavailable")
	}
	// Deny invalid/unauthorized selectors before reading any domain owner.
	if err := scope.ValidateQuery(runID, workspaceFilter, requested); err != nil {
		return nil, err
	}
	candidates, err := a.componentStatusCandidates(runID)
	if err != nil {
		return nil, err
	}
	return scope.Select(runID, workspaceFilter, requested, candidates)
}

func (a *App) componentStatusCandidates(runID string) ([]statussync.BoundTarget, error) {
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		return nil, err
	}
	at := time.Now().UTC()
	observations := make(map[statussync.TargetID]ownerObservation, len(descriptors))
	phase, generation, runtimeCtx := a.lifecycleSnapshot()
	running := phase == lifecycleReady && runtimeCtx != nil && runtimeCtx.Err() == nil
	runtimeObserved := ownerObservation{known: true, running: running, ready: running, generation: generation}
	switch phase {
	case lifecycleStarting:
		runtimeObserved.running, runtimeObserved.ready, runtimeObserved.phase = true, false, statussync.PhaseStarting
	case lifecycleStopping:
		runtimeObserved.running, runtimeObserved.ready, runtimeObserved.phase = true, false, statussync.PhaseStopping
	case lifecycleFailed:
		runtimeObserved.phase = statussync.PhaseFailed
	case lifecycleStopped:
		runtimeObserved.phase = statussync.PhaseStopped
	}
	observations["runtime"] = runtimeObserved
	if a.Config != nil {
		observations["service:configuration"] = ownerObservation{known: true, running: true}
	}
	if a.OAuth != nil {
		observations["service:oauth"] = ownerObservation{known: true, running: true}
	}
	if a.Tools != nil {
		if a.Tools.Workspaces != nil {
			observations["service:workspace-containers"] = ownerObservation{known: true, running: true}
		}
		if a.Tools.Shell != nil {
			observations["service:shell-sessions"] = ownerObservation{known: true, running: true}
		}
	}
	if a.Tunnel != nil {
		value := a.Tunnel.Snapshot()
		observations["service:tunnel"] = ownerObservation{
			known: true, running: value.Status.Running, ready: value.Status.Ready && !value.Status.Restarting,
			degraded:   value.Status.Running && (value.Status.PollFailures > 0 || value.Status.Restarting),
			generation: value.Generation,
			details:    map[string]int64{"poll_failures": cappedUint(value.Status.PollFailures)},
		}
	}
	if a.Telegram != nil {
		value := a.Telegram.Health()
		observations["service:telegram"] = ownerObservation{
			known: true, running: value.Running,
			ready:    value.Running && value.PollingHealthy && value.AuthorizationConfigured,
			degraded: value.Running && (!value.PollingHealthy || value.DeliveryDegraded),
			details:  map[string]int64{"retry_count": cappedUint(value.ReconnectCount)},
		}
		observations["service:telegram-topics"] = ownerObservation{
			known: true, running: value.Running && value.TopicsSupported,
			ready:    value.Running && value.PollingHealthy && value.TopicsSupported && value.TopicsEffective && value.TopicStoreHealthy && !value.TopicReconcilePending,
			degraded: value.Running && value.TopicsSupported && (!value.TopicStoreHealthy || value.TopicReconcilePending),
		}
		if !value.TopicsSupported && value.Running && value.TopicsConfigured {
			observations["service:telegram-topics"] = ownerObservation{known: true, reason: "unsupported"}
		} else if value.TopicsConfigured && !value.TokenConfigured {
			observations["service:telegram-topics"] = ownerObservation{known: true, reason: "dependency_unavailable"}
		} else if value.TopicsConfigured && !value.AuthorizationConfigured {
			observations["service:telegram-topics"] = ownerObservation{known: true, reason: "dependency_unavailable"}
		}
		observations["service:telegram-logs-mini-app"] = ownerObservation{
			known: true, running: value.LogsMiniApp.TunnelRunning,
			ready:      value.LogsMiniApp.DependencyAvailable && value.LogsMiniApp.ListenerReady && value.LogsMiniApp.PublicIngressReady && value.LogsMiniApp.TunnelRunning,
			degraded:   value.LogsMiniApp.TunnelRunning && !value.LogsMiniApp.PublicIngressReady,
			generation: value.LogsMiniApp.Generation,
		}
		if !value.LogsMiniApp.DependencyAvailable && value.LogsMiniApp.Enabled {
			observations["service:telegram-logs-mini-app"] = ownerObservation{known: true, reason: "dependency_unavailable"}
		}
	}
	if a.TelegramPairing != nil {
		observations["service:telegram-pairing"] = ownerObservation{known: true}
	}
	if a.Upstream != nil {
		// ListStatuses(false) calls CheckHealth/Tools and can CONNECT. This
		// inspect API sees only existing persisted/cache state, with no probes.
		statuses, err := a.Upstream.InspectStatuses()
		if err != nil {
			return nil, errors.New("upstream status inventory is unavailable")
		}
		for _, status := range statuses {
			id, err := statussync.MakeTargetID(statussync.KindUpstream, status.ID)
			if err != nil {
				return nil, errors.New("invalid upstream status identity")
			}
			observations[id] = ownerObservation{
				known: true, running: status.Connected, ready: status.Connected,
				degraded: status.Enabled && status.Health == upstream.HealthUnreachable,
			}
		}
	}
	if a.Tools != nil {
		if a.Tools.Agents != nil {
			observations["service:agent-manager"] = ownerObservation{
				known: true, running: true,
				details: map[string]int64{"event_sequence": cappedUint(a.Tools.Agents.LatestEventSequence())},
			}
		}
		if a.Tools.Completions != nil {
			observations["service:completion-manager"] = ownerObservation{
				known: true, running: true,
				details: map[string]int64{"event_sequence": cappedUint(a.Tools.Completions.LatestSequence())},
			}
		}
		if a.Tools.Approvals != nil {
			value := a.Tools.Approvals.Diagnostics()
			observations["service:approval-manager"] = ownerObservation{
				known: true, running: value.Available,
				details: map[string]int64{"pending_count": int64(value.Pending)},
			}
		}
		if a.Tools.Executions != nil {
			value := a.Tools.Executions.Diagnostics()
			observations["service:execution-hub"] = ownerObservation{
				known: true, running: true,
				details: map[string]int64{"active_count": int64(value.Running)},
			}
		}
		if a.Tools.Processes != nil {
			value := a.Tools.Processes.Diagnostics()
			observations["service:process-manager"] = ownerObservation{
				known: true, running: true,
				details: map[string]int64{"process_count": int64(value.Running)},
			}
		}
	}
	if a.Notifications != nil {
		// Diagnostic events are already committed by the coordinator. We do
		// not invoke individual provider Availability callbacks on a read.
		observations["service:notifications"] = ownerObservation{known: true, running: true}
	}
	if a.chatGPTWeb != nil {
		if a.chatGPTWeb.OwnedManager != nil {
			value := a.chatGPTWeb.OwnedManager.Snapshot()
			observations["integration:browser"] = ownerObservation{
				known: true, running: value.Running, generation: value.Generation,
				details: map[string]int64{"active_count": int64(value.ActiveLeases)},
			}
			observations["integration:chatgpt-web"] = ownerObservation{
				known: true, running: value.Running, generation: value.Generation,
				details: map[string]int64{"active_count": int64(value.ActiveLeases)},
			}
		}
		profile := a.chatGPTWeb.PassiveDesktopProfile()
		if profile.Available {
			observations["integration:chatgpt-web"] = ownerObservation{
				known: true, running: profile.Available,
				details: map[string]int64{
					"active_count":  int64(max(0, profile.ActiveAgents)),
					"capacity":      int64(max(0, profile.Capacity)),
					"profile_ready": boolCounter(profile.Ready),
				},
			}
		}
	}
	if a.ApprovalNotifications != nil {
		active, dependencies, draining := a.ApprovalNotifications.Snapshot()
		observations["service:approval-notifications"] = notificationBridgeObservation(active, dependencies, draining, a.approvalNotificationsReady.Load(), running)
	}
	if a.BackgroundNotifications != nil {
		active, dependencies, draining := a.BackgroundNotifications.Snapshot()
		observations["service:background-notifications"] = notificationBridgeObservation(active, dependencies, draining, a.backgroundNotificationsReady.Load(), running)
	}
	if a.CompletionNotifications != nil {
		ready := running && a.completionNotificationsReady.Load() && a.Tools != nil && a.Tools.CompletionHooks != nil && a.Tools.CompletionHooks.Registered("notification") && a.Notifications != nil
		observation := ownerObservation{known: true, running: ready, ready: ready}
		if a.Tools == nil || a.Tools.CompletionHooks == nil || a.Notifications == nil {
			observation.reason = "dependency_unavailable"
		} else if !a.Tools.CompletionHooks.Registered("notification") {
			observation.reason = "registration_failed"
		}
		observations["service:completion-notifications"] = observation
	}
	if a.ProductTelemetry != nil {
		observations["service:telemetry"] = ownerObservation{known: true, running: running}
	}
	a.componentActionMu.Lock()
	actionRunValid := a.componentActionLedger != nil && a.componentActionRun == runID
	a.componentActionMu.Unlock()
	results := make([]statussync.BoundTarget, 0, len(descriptors))
	for _, descriptor := range descriptors {
		status, err := componentStatus(descriptor, observations[descriptor.ID], at)
		if err != nil {
			return nil, err
		}
		if running && actionRunValid {
			status.Actions = projectComponentActionPermissions(descriptor, status)
		}
		if operation, ok := a.componentOperation(runID, descriptor.ID); ok {
			status.OperationID = operation.ID
			status.OperationStep = string(operation.Step)
		}
		results = append(results, statussync.BoundTarget{Target: status, RunID: runID, WorkspaceID: descriptor.WorkspaceID})
	}
	return results, nil
}

func notificationBridgeObservation(active, dependencies, draining, started, runtimeReady bool) ownerObservation {
	value := ownerObservation{known: true, running: active && !draining, ready: active && !draining && started && runtimeReady && dependencies}
	switch {
	case !dependencies:
		value.reason = "dependency_unavailable"
	case draining:
		value.reason = "not_ready"
	case !active && runtimeReady:
		value.reason = "worker_start_failed"
	}
	return value
}

func cappedUint(value uint64) int64 {
	const maxInt64 = uint64(1<<63 - 1)
	if value > maxInt64 {
		return int64(maxInt64)
	}
	return int64(value)
}

func boolCounter(value bool) int64 {
	if value {
		return 1
	}
	return 0
}
