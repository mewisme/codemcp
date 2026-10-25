package application

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	mcpnetwork "go.mewis.me/codemcp/internal/network"
	"go.mewis.me/codemcp/internal/notification"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/runtime/activity"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/tunnel"
	"go.mewis.me/codemcp/internal/upstream"
)

type CompletionWorkspaceInput struct {
	WorkspaceID string `json:"workspace_id,omitempty"`
	Limit       int    `json:"limit,omitempty"`
}

type ConfigPatchInput struct {
	Changes []SettingChange `json:"changes"`
}

type HealthStatus struct {
	OK bool `json:"ok"`
}

type ProcessInput struct {
	WorkspaceID string `json:"workspace_id"`
	ID          string `json:"id,omitempty"`
}

type ExecutionOperatorInput struct {
	WorkspaceID string `json:"workspace_id"`
	ExecutionID string `json:"execution_id,omitempty"`
	Limit       int    `json:"limit,omitempty"`
}

type CompletionDetailInput struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
}

type ProcessClearResult struct {
	Deleted bool `json:"deleted"`
}

type RuntimeGrantInput struct {
	WorkspaceID string `json:"workspace_id,omitempty"`
	ID          string `json:"id,omitempty"`
}

type ManagedTunnelGetInput struct {
	ID string `json:"id"`
}

type ManagedTunnelUseInput struct {
	ID                     string `json:"id"`
	RuntimeAPIKey          string `json:"runtime_api_key,omitempty"`
	AutoGenerateRuntimeKey bool   `json:"auto_generate_runtime_key,omitempty"`
	ProjectID              string `json:"project_id,omitempty"`
}

type ManagedTunnelCreateInput struct {
	Request tunnel.CreateRequest `json:"request"`
}

type ManagedTunnelUpdateInput struct {
	ID      string               `json:"id"`
	Request tunnel.UpdateRequest `json:"request"`
}

type ManagedTunnelDeleteInput struct {
	ID          string `json:"id"`
	ClearConfig bool   `json:"clear_config,omitempty"`
}

type UpstreamOAuthInput struct {
	ID                 string `json:"id"`
	RedirectOrigin     string `json:"redirect_origin,omitempty"`
	RedirectURI        string `json:"redirect_uri,omitempty"`
	Issuer             string `json:"issuer,omitempty"`
	ClientID           string `json:"client_id,omitempty"`
	ClientSecretEnvVar string `json:"client_secret_env_var,omitempty"`
	ClientMetadataURL  string `json:"client_metadata_url,omitempty"`
	Scope              string `json:"scope,omitempty"`
}

// CallbackURL is transient authorization material and must never be returned
// from the operation or included in logs, errors, or persisted UI state.
type UpstreamOAuthCompleteInput struct {
	ID          string `json:"id"`
	SessionID   string `json:"session_id"`
	CallbackURL string `json:"callback_url"`
}

type RemoteOperatorServices struct {
	Activity       *activity.Stream
	ActiveToolCall func(workspaceID, callID string) bool
	CancelToolCall func(workspaceID, callID string) (ToolCallCancelResult, error)
	Processes      *shellruntime.ProcessManager
	Executions     *shellruntime.ExecutionHub
	Completions    *agentcompletion.Service
	Notifications  *notification.Coordinator
	// NotificationConfig is the live config store used by the notification bridges.
	// When unavailable, notification.status falls back to persisted configuration.
	NotificationConfig *config.RuntimeStore
	OAuth              *mcpoauth.Store
	OAuthFlows         *mcpoauth.FlowManager
	Upstream           *upstream.Manager
}

type ActivityViewInput struct {
	CallID      string `json:"call_id"`
	WorkspaceID string `json:"workspace_id"`
}

type ToolCallCancelResult struct {
	CallID   string `json:"call_id"`
	State    string `json:"state"`
	Accepted bool   `json:"accepted"`
}

func BindRemoteOperatorOperations(dispatcher *Dispatcher, services RemoteOperatorServices) error {
	if dispatcher == nil {
		return errors.New("operation dispatcher is nil")
	}
	settings := NewSettingService()
	bindings := []struct {
		id      capability.ID
		handler OperationHandler
	}{
		{capability.ExecutionList, typedOperation[ExecutionOperatorInput](capability.ExecutionList, func(_ context.Context, input ExecutionOperatorInput) (any, error) {
			if services.Executions == nil {
				return nil, errors.New("execution history is unavailable")
			}
			if strings.TrimSpace(input.WorkspaceID) == "" {
				return nil, errors.New("workspace_id is required")
			}
			if input.Limit < 0 || input.Limit > 500 {
				return nil, errors.New("execution list limit must be between 0 and 500")
			}
			limit := input.Limit
			if limit == 0 {
				limit = 100
			}
			return services.Executions.List(strings.TrimSpace(input.WorkspaceID), limit), nil
		})},
		{capability.ExecutionView, typedOperation[ExecutionOperatorInput](capability.ExecutionView, func(_ context.Context, input ExecutionOperatorInput) (any, error) {
			if services.Executions == nil {
				return nil, errors.New("execution history is unavailable")
			}
			if strings.TrimSpace(input.WorkspaceID) == "" || strings.TrimSpace(input.ExecutionID) == "" {
				return nil, errors.New("workspace_id and execution_id are required")
			}
			return services.Executions.Get(strings.TrimSpace(input.WorkspaceID), strings.TrimSpace(input.ExecutionID))
		})},
		{capability.ExecutionFeed, typedOperation[ExecutionOperatorInput](capability.ExecutionFeed, func(_ context.Context, input ExecutionOperatorInput) (any, error) {
			if services.Executions == nil {
				return nil, errors.New("execution history is unavailable")
			}
			if strings.TrimSpace(input.WorkspaceID) == "" {
				return nil, errors.New("workspace_id is required")
			}
			if input.Limit < 0 || input.Limit > 500 {
				return nil, errors.New("execution feed limit must be between 0 and 500")
			}
			limit := input.Limit
			if limit == 0 {
				limit = 100
			}
			subscription, snapshot := services.Executions.SubscribeFeed(strings.TrimSpace(input.WorkspaceID))
			services.Executions.UnsubscribeFeed(subscription)
			if len(snapshot.Events) > limit {
				snapshot.Events = snapshot.Events[len(snapshot.Events)-limit:]
			}
			if len(snapshot.Executions) > limit {
				snapshot.Executions = snapshot.Executions[:limit]
			}
			return snapshot, nil
		})},
		{capability.CompletionList, typedOperation[CompletionWorkspaceInput](capability.CompletionList, func(_ context.Context, input CompletionWorkspaceInput) (any, error) {
			if services.Completions == nil {
				return nil, errors.New("completion history is unavailable")
			}
			if strings.TrimSpace(input.WorkspaceID) == "" {
				return nil, errors.New("workspace_id is required")
			}
			if input.Limit < 0 || input.Limit > 500 {
				return nil, errors.New("completion list limit must be between 0 and 500")
			}
			limit := input.Limit
			if limit == 0 {
				limit = 100
			}
			records, err := services.Completions.RecentWorkspace(strings.TrimSpace(input.WorkspaceID), limit)
			if records == nil && err == nil {
				records = []agentcompletion.Record{}
			}
			return records, err
		})},
		{capability.CompletionView, typedOperation[CompletionDetailInput](capability.CompletionView, func(_ context.Context, input CompletionDetailInput) (any, error) {
			if services.Completions == nil {
				return nil, errors.New("completion history is unavailable")
			}
			if strings.TrimSpace(input.ID) == "" || strings.TrimSpace(input.WorkspaceID) == "" {
				return nil, errors.New("completion id and workspace_id are required")
			}
			record, exists, err := services.Completions.Get(strings.TrimSpace(input.ID))
			if err != nil {
				return nil, err
			}
			if !exists || record.WorkspaceID != strings.TrimSpace(input.WorkspaceID) {
				return nil, errors.New("completion not found in workspace")
			}
			return record, nil
		})},
		{capability.ActivityView, typedOperation[ActivityViewInput](capability.ActivityView, func(_ context.Context, input ActivityViewInput) (any, error) {
			id := strings.TrimSpace(input.CallID)
			workspaceID := strings.TrimSpace(input.WorkspaceID)
			if id == "" || workspaceID == "" {
				return nil, operationError(capability.ActivityView, ErrorInvalidArgument, errors.New("call_id and workspace_id are required"))
			}
			if services.Activity == nil {
				return nil, operationError(capability.ActivityView, ErrorUnavailable, errors.New("activity stream unavailable"))
			}
			detail, ok := services.Activity.FindWorkspaceCallDetail(id, workspaceID)
			if !ok {
				return nil, operationError(capability.ActivityView, ErrorNotFound, errors.New("tool call not found"))
			}
			eligible := services.ActiveToolCall != nil && services.ActiveToolCall(workspaceID, id) && detail.Phase != "finish"
			return struct {
				activity.ToolCallDetail
				CancelEligible bool `json:"cancel_eligible"`
			}{ToolCallDetail: activity.PublicToolCallDetail(detail), CancelEligible: eligible}, nil
		})},
		{capability.ActivityCancel, typedOperation[ActivityViewInput](capability.ActivityCancel, func(ctx context.Context, input ActivityViewInput) (any, error) {
			workspaceID := strings.TrimSpace(input.WorkspaceID)
			callID := strings.TrimSpace(input.CallID)
			if workspaceID == "" || callID == "" {
				return nil, operationError(capability.ActivityCancel, ErrorInvalidArgument, errors.New("call_id and workspace_id are required"))
			}
			if OperationInterfaceFromContext(ctx) != OperationInterfaceDesktop {
				return nil, operationError(capability.ActivityCancel, ErrorUnsupported, errors.New("tool call cancellation requires authenticated Desktop operator transport"))
			}
			if services.CancelToolCall == nil {
				return nil, operationError(capability.ActivityCancel, ErrorUnavailable, errors.New("tool call cancellation is unavailable"))
			}
			result, err := services.CancelToolCall(workspaceID, callID)
			if err != nil {
				return nil, operationError(capability.ActivityCancel, ErrorNotFound, errors.New("active tool call not found in workspace"))
			}
			if !result.Accepted || result.CallID != callID || result.State != "cancelling" && result.State != "cancellation_requested" {
				return nil, operationError(capability.ActivityCancel, ErrorUnavailable, errors.New("tool call cancellation was not accepted"))
			}
			result.State = "cancellation_requested"
			return result, nil
		})},
		{capability.CompletionCurrent, typedOperation[CompletionWorkspaceInput](capability.CompletionCurrent, func(ctx context.Context, input CompletionWorkspaceInput) (any, error) {
			if services.Completions != nil {
				if strings.TrimSpace(input.WorkspaceID) == "" {
					return nil, errors.New("workspace_id is required")
				}
				record, ok, err := services.Completions.CurrentWorkspace(strings.TrimSpace(input.WorkspaceID))
				if err != nil {
					return nil, err
				}
				if !ok {
					return nil, errors.New("no current completion in workspace")
				}
				return record, nil
			}
			return CurrentCompletion(ctx, input.WorkspaceID)
		})},
		{capability.CompletionDoctor, typedOperation[CompletionWorkspaceInput](capability.CompletionDoctor, func(ctx context.Context, input CompletionWorkspaceInput) (any, error) {
			if services.Completions != nil {
				if strings.TrimSpace(input.WorkspaceID) == "" {
					return nil, errors.New("workspace_id is required")
				}
				return services.Completions.Diagnose(strings.TrimSpace(input.WorkspaceID)), nil
			}
			return CompletionHealth(ctx, input.WorkspaceID)
		})},
		{capability.CompletionFeed, typedOperation[CompletionWorkspaceInput](capability.CompletionFeed, func(ctx context.Context, input CompletionWorkspaceInput) (any, error) {
			if services.Completions != nil {
				workspaceID := strings.TrimSpace(input.WorkspaceID)
				if workspaceID == "" {
					return nil, errors.New("workspace_id is required")
				}
				if input.Limit < 0 || input.Limit > 500 {
					return nil, errors.New("completion feed limit must be between 0 and 500")
				}
				limit := input.Limit
				if limit == 0 {
					limit = 100
				}
				sub, events := services.Completions.SubscribeSnapshot(0)
				services.Completions.Unsubscribe(sub)
				records, err := services.Completions.RecentWorkspace(workspaceID, limit)
				if err != nil {
					return nil, err
				}
				if records == nil {
					records = []agentcompletion.Record{}
				}
				return map[string]any{"records": records, "latest_sequence": events.LatestSequence}, nil
			}
			subscription, snapshot, err := SubscribeCompletions(ctx, input.WorkspaceID, input.Limit)
			if subscription != nil {
				_ = subscription.Close()
			}
			return snapshot, err
		})},
		{capability.ConfigSnapshotRead, func(ctx context.Context, _ any) (any, error) {
			if OperationInterfaceFromContext(ctx) == OperationInterfaceDesktop {
				return desktopConfigSnapshot(ctx, settings)
			}
			return settings.List(ctx, "")
		}},
		{capability.ConfigPatch, typedOperation[ConfigPatchInput](capability.ConfigPatch, func(ctx context.Context, input ConfigPatchInput) (any, error) {
			if len(input.Changes) == 0 {
				return nil, errors.New("configuration patch requires at least one change")
			}
			return settings.Apply(ctx, input.Changes)
		})},
		{capability.ConfigPath, func(ctx context.Context, _ any) (any, error) {
			if OperationInterfaceFromContext(ctx) == OperationInterfaceDesktop {
				return desktopConfigSource(ctx)
			}
			return ConfigSource(ctx)
		}},
		{capability.ConfigVerify, func(ctx context.Context, _ any) (any, error) { return VerifyConfigContext(ctx) }},
		{capability.HealthRead, func(ctx context.Context, _ any) (any, error) {
			if _, err := config.Load(); err != nil {
				return HealthStatus{}, err
			}
			return HealthStatus{OK: true}, nil
		}},
		{capability.LogsClear, func(ctx context.Context, _ any) (any, error) {
			if err := ClearLogs(ctx); err != nil {
				return nil, err
			}
			return LoadLogsInfoContext(ctx)
		}},
		{capability.LogsPath, func(ctx context.Context, _ any) (any, error) { return LoadLogsInfoContext(ctx) }},
		{capability.NetworkInterfacesList, func(context.Context, any) (any, error) { return mcpnetwork.Discover() }},
		{capability.NotificationStatus, func(_ context.Context, _ any) (any, error) {
			if services.Notifications == nil {
				return notification.StatusSnapshot{}, nil
			}
			var cfg config.Config
			if services.NotificationConfig != nil {
				cfg = services.NotificationConfig.Snapshot()
			} else {
				var err error
				cfg, err = config.Load()
				if err != nil {
					return notification.StatusSnapshot{}, err
				}
			}
			enabled := notificationEnabledMap(cfg)
			enabled[notification.ProviderDesktop] = cfg.Notifications.Approval.Enabled ||
				cfg.Notifications.Completion.Enabled || cfg.Notifications.BackgroundJob.Enabled
			return services.Notifications.Status(enabled), nil
		}},
		{capability.ProcessList, typedOperation[ProcessInput](capability.ProcessList, func(_ context.Context, input ProcessInput) (any, error) {
			if services.Processes == nil {
				return nil, ErrProcessServiceUnavailable
			}
			if strings.TrimSpace(input.WorkspaceID) == "" {
				return nil, errors.New("workspace_id is required")
			}
			records, err := services.Processes.Status(strings.TrimSpace(input.WorkspaceID), "")
			if records == nil && err == nil {
				records = []shellruntime.ProcessInfo{}
			}
			return records, err
		})},
		{capability.ProcessView, typedOperation[ProcessInput](capability.ProcessView, func(_ context.Context, input ProcessInput) (any, error) {
			if services.Processes == nil {
				return nil, ErrProcessServiceUnavailable
			}
			if strings.TrimSpace(input.WorkspaceID) == "" || strings.TrimSpace(input.ID) == "" {
				return nil, errors.New("workspace_id and id are required")
			}
			values, err := services.Processes.Status(strings.TrimSpace(input.WorkspaceID), strings.TrimSpace(input.ID))
			if err != nil {
				return nil, err
			}
			if len(values) != 1 {
				return nil, fmt.Errorf("process %q was not found", strings.TrimSpace(input.ID))
			}
			return values[0], nil
		})},
		{capability.ProcessClear, typedOperation[ProcessInput](capability.ProcessClear, func(_ context.Context, input ProcessInput) (any, error) {
			if strings.TrimSpace(input.WorkspaceID) == "" || strings.TrimSpace(input.ID) == "" {
				return nil, errors.New("workspace_id and id are required")
			}
			if err := NewProcessService(services.Processes).ClearFinished(strings.TrimSpace(input.WorkspaceID), strings.TrimSpace(input.ID)); err != nil {
				return nil, err
			}
			return ProcessClearResult{Deleted: true}, nil
		})},
		{capability.RequestGrantList, typedOperation[RuntimeGrantInput](capability.RequestGrantList, func(ctx context.Context, input RuntimeGrantInput) (any, error) {
			return ListRuntimeGrants(ctx, input.WorkspaceID)
		})},
		{capability.RequestGrantRevoke, typedOperation[RuntimeGrantInput](capability.RequestGrantRevoke, func(ctx context.Context, input RuntimeGrantInput) (any, error) {
			if strings.TrimSpace(input.ID) == "" || strings.TrimSpace(input.WorkspaceID) == "" {
				return nil, operationError(capability.RequestGrantRevoke, ErrorInvalidArgument, errors.New("grant revoke requires request ID and workspace ID"))
			}
			return revokeRuntimeGrantInWorkspace(ctx, input.ID, input.WorkspaceID)
		})},
		{capability.RequestStream, func(ctx context.Context, _ any) (any, error) {
			subscription, snapshot, err := SubscribeApprovalRequests(ctx)
			if subscription != nil {
				_ = subscription.Close()
			}
			return snapshot, err
		}},
		{capability.TunnelConfigRead, func(context.Context, any) (any, error) {
			status, err := TunnelStatus()
			if err != nil {
				return TunnelView{}, err
			}
			return safeTunnelView(status), nil
		}},
		{capability.TunnelList, func(ctx context.Context, _ any) (any, error) { return RefreshManagedTunnels(ctx) }},
		{capability.TunnelGet, typedOperation[ManagedTunnelGetInput](capability.TunnelGet, func(ctx context.Context, input ManagedTunnelGetInput) (any, error) {
			return GetManagedTunnel(ctx, input.ID, ManagedTunnelOptions{})
		})},
		{capability.TunnelUse, typedOperation[ManagedTunnelUseInput](capability.TunnelUse, func(ctx context.Context, input ManagedTunnelUseInput) (any, error) {
			return UseManagedTunnel(ctx, input.ID, ManagedTunnelUseOptions{RuntimeAPIKey: input.RuntimeAPIKey, AutoGenerateRuntimeKey: input.AutoGenerateRuntimeKey, ProjectID: input.ProjectID})
		})},
		{capability.TunnelCreate, typedOperation[ManagedTunnelCreateInput](capability.TunnelCreate, func(ctx context.Context, input ManagedTunnelCreateInput) (any, error) {
			return CreateManagedTunnel(ctx, input.Request, ManagedTunnelOptions{})
		})},
		{capability.TunnelUpdate, typedOperation[ManagedTunnelUpdateInput](capability.TunnelUpdate, func(ctx context.Context, input ManagedTunnelUpdateInput) (any, error) {
			return UpdateManagedTunnel(ctx, input.ID, input.Request, ManagedTunnelOptions{})
		})},
		{capability.TunnelDelete, typedOperation[ManagedTunnelDeleteInput](capability.TunnelDelete, func(ctx context.Context, input ManagedTunnelDeleteInput) (any, error) {
			return DeleteManagedTunnel(ctx, input.ID, input.ClearConfig)
		})},
		{capability.UpstreamAuthStatus, typedOperation[UpstreamOAuthInput](capability.UpstreamAuthStatus, func(_ context.Context, input UpstreamOAuthInput) (any, error) {
			if services.OAuth == nil {
				return nil, errors.New("OAuth store is unavailable")
			}
			return services.OAuth.Status(strings.TrimSpace(input.ID))
		})},
		{capability.UpstreamAuthLogin, typedOperation[UpstreamOAuthInput](capability.UpstreamAuthLogin, func(ctx context.Context, input UpstreamOAuthInput) (any, error) {
			return beginUpstreamOAuth(ctx, services, input)
		})},
		{capability.UpstreamAuthComplete, typedOperation[UpstreamOAuthCompleteInput](capability.UpstreamAuthComplete, func(ctx context.Context, input UpstreamOAuthCompleteInput) (any, error) {
			return completeUpstreamOAuth(ctx, services, input)
		})},
		{capability.UpstreamAuthLogout, typedOperation[UpstreamOAuthInput](capability.UpstreamAuthLogout, func(_ context.Context, input UpstreamOAuthInput) (any, error) {
			id := strings.TrimSpace(input.ID)
			if services.OAuth == nil {
				return nil, errors.New("OAuth store is unavailable")
			}
			if err := services.OAuth.Delete(id); err != nil {
				return nil, err
			}
			if services.Upstream != nil {
				_ = services.Upstream.Disconnect(id)
			}
			return services.OAuth.Status(id)
		})},
	}
	for _, binding := range bindings {
		if err := dispatcher.Register(binding.id, binding.handler); err != nil {
			return err
		}
	}
	return nil
}

func beginUpstreamOAuth(ctx context.Context, services RemoteOperatorServices, input UpstreamOAuthInput) (mcpoauth.FlowSession, error) {
	if services.Upstream == nil || services.OAuthFlows == nil {
		return mcpoauth.FlowSession{}, errors.New("upstream OAuth flow is unavailable")
	}
	id := strings.TrimSpace(input.ID)
	server, ok := services.Upstream.Get(id)
	if !ok {
		return mcpoauth.FlowSession{}, fmt.Errorf("upstream server %q was not found", id)
	}
	if server.Transport != "http" {
		return mcpoauth.FlowSession{}, errors.New("OAuth login requires an HTTP upstream server")
	}
	if server.Auth.Type == "none" {
		return mcpoauth.FlowSession{}, errors.New("OAuth is disabled for this upstream server")
	}
	if strings.TrimSpace(server.BearerTokenEnvVar) != "" {
		return mcpoauth.FlowSession{}, errors.New("server uses a static credential; remove it before managed OAuth login")
	}
	for key := range server.Headers {
		if strings.EqualFold(key, "Authorization") {
			return mcpoauth.FlowSession{}, errors.New("server uses static Authorization; remove it before managed OAuth login")
		}
	}
	if strings.TrimSpace(input.RedirectOrigin) != "" {
		// Legacy redirect_origin created a callback served by Browser Admin.
		// With that listener retired, reject instead of returning an unusable
		// authorization link or silently changing a registered client redirect.
		return mcpoauth.FlowSession{}, errors.New("redirect_origin requires the retired Admin callback; use redirect_uri with an exact provider-approved URL or the manual loopback default")
	}
	flowCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	login := mcpoauth.LoginConfig{
		ServerID: id, ServerURL: server.URL, Scope: server.Auth.Scope, Issuer: input.Issuer,
		ClientID: input.ClientID, ClientSecretEnvVar: input.ClientSecretEnvVar, ClientMetadataURL: input.ClientMetadataURL,
	}
	redirectURI := mcpoauth.DefaultManualRedirectURI
	if strings.TrimSpace(input.RedirectURI) != "" {
		redirectURI = input.RedirectURI
	}
	redirectURI, err := mcpoauth.ValidateRedirectURI(redirectURI)
	if err != nil {
		return mcpoauth.FlowSession{}, err
	}
	return services.OAuthFlows.BeginManual(flowCtx, login, redirectURI, input.Scope)
}

func completeUpstreamOAuth(ctx context.Context, services RemoteOperatorServices, input UpstreamOAuthCompleteInput) (mcpoauth.Status, error) {
	const op = capability.UpstreamAuthComplete
	if services.OAuth == nil || services.OAuthFlows == nil || services.Upstream == nil {
		return mcpoauth.Status{}, operationError(op, ErrorUnavailable, errors.New("upstream OAuth flow is unavailable"))
	}
	if input.ID == "" || input.SessionID == "" || input.CallbackURL == "" {
		return mcpoauth.Status{}, operationError(op, ErrorInvalidArgument, errors.New("id, session_id and callback_url are required"))
	}
	server, ok := services.Upstream.Get(input.ID)
	if !ok || server.Transport != "http" || server.Auth.Type == "none" {
		return mcpoauth.Status{}, operationError(op, ErrorNotFound, errors.New("eligible upstream server was not found"))
	}
	credential, err := services.OAuthFlows.CompleteURL(ctx, input.SessionID, input.ID, server.URL, input.CallbackURL)
	if err != nil {
		// CompleteURL reports only safe, non-secret-bearing failures.
		return mcpoauth.Status{}, operationError(op, ErrorInvalidArgument, err)
	}
	if credential.ServerID != input.ID {
		return mcpoauth.Status{}, operationError(op, ErrorConflict, errors.New("OAuth upstream identity changed"))
	}
	if services.Upstream != nil {
		_ = services.Upstream.Disconnect(input.ID)
	}
	return services.OAuth.Status(input.ID)
}
