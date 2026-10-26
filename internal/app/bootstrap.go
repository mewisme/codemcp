package app

import (
	"context"
	"fmt"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/explain"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/mcp"
	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/telegram"
	"go.mewis.me/codemcp/internal/telemetry"
	"go.mewis.me/codemcp/internal/tools"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

func (a *App) Bootstrap() error {
	span := tracepkg.StartObserver(a.trace, "APP", "app.bootstrap", "Bootstrapping application runtime")
	didBootstrap := false
	a.bootstrap.Do(func() {
		didBootstrap = true
		if a.Config == nil {
			a.Config = config.NewRuntimeStore(config.Default())
		}
		if a.Tools == nil {
			cfg := a.Config.Snapshot()
			toolRuntime, err := tools.NewRuntimeWithAccessChecked(cfg.Integrations.Runtime(), cfg.Permissions.AllowDirs, func() (bool, int) { return false, 0 })
			if err != nil {
				a.bootstrapErr = fmt.Errorf("initialize tool runtime: %w", err)
				return
			}
			a.Tools = toolRuntime
		}
		configProvider := application.NewMCPConfigReadService()
		a.Tools.SetConfigReadProvider(configProvider)
		a.Tools.SetConfigSetApprovalProvider(configProvider)
		a.Tools.SetConfigSetApplyProvider(configProvider)
		a.Tools.SetInstructionAuthoringProvider(application.NewAgentInstructionAuthoringProvider(a.Tools.Workspaces, a.Tools.InstructionChanges))
		a.Tools.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(a.Tools.Workspaces, a.Tools.InstructionChanges))
		a.Tools.SetPromptProvider(application.NewAgentPromptProvider(a.Tools.Workspaces))
		if a.Activity == nil {
			a.Activity = activity.NewStream()
		}
		if a.Logger == nil {
			a.Logger = logger.New(logger.Info)
		}
		if a.Operations == nil {
			a.Operations = application.NewDispatcher()
		}
		a.Operations.SetObserver(application.ProductOperationObserver(a.ProductTelemetry))
		if err := application.ConfigureManagedAgentRuntime(a.Tools.Agents, a.Config.Snapshot()); err != nil {
			a.bootstrapErr = err
			return
		}
		chatGPTWebService := application.NewChatGPTWebService()
		chatGPTWebService.LoadConfig = func() (config.Config, error) { return a.Config.Snapshot(), nil }
		a.Tools.SetBrowserScreenshotProvider(chatGPTWebService)
		a.chatGPTWeb = chatGPTWebService
		if err := application.RegisterChatGPTWebAgentBackend(a.Tools.Agents, chatGPTWebService); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindStatusOperations(a.Operations, a.telegramStatusOverview); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindRuntimeStatusSyncOperations(a.Operations, a.telegramGlobalStatusTargets); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindAuthOperations(a.Operations); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindWorkspaceOperations(a.Operations, application.NewDefaultWorkspaceService(a.Tools.Workspaces)); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindManagedAgentOperations(a.Operations, application.NewManagedAgentService(a.Tools.Agents, a.Tools.Workspaces)); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindRequestOperations(a.Operations); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindUpstreamOperations(a.Operations, application.NewUpstreamService(a.Tools.Upstream, func(ctx context.Context) error {
			return a.Tools.RefreshUpstreams(ctx, false)
		})); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindTunnelOperations(a.Operations); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindCFTunnelOperations(a.Operations, a.CFTunnel); err != nil {
			a.bootstrapErr = err
			return
		}
		llmService := application.NewLLMService(config.RootPath())
		if err := application.BindSettingOperations(a.Operations, application.NewSettingService(llmService)); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindTelegramOperations(a.Operations); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindLLMOperations(a.Operations, llmService); err != nil {
			a.bootstrapErr = err
			return
		}
		if a.Explain == nil {
			a.Explain = explain.NewService(explain.Options{
				Inference: llmService.InferenceFacade(),
				StructuredOutput: func(ctx context.Context) bool {
					provider, err := llmService.ActiveProvider(ctx)
					return err == nil && provider.Capabilities != nil && provider.Capabilities.StructuredOutput
				},
			})
		}
		a.ApprovalExplain = application.NewApprovalExplainService(a.Tools.Approvals, llmService, func() config.ExplainMode {
			return a.Config.Snapshot().Explain.Mode
		}, a.Explain)
		if err := application.BindApprovalExplainOperations(a.Operations, a.ApprovalExplain); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindSystemOperations(a.Operations, application.SystemOperationServices{
			ProjectContext: application.NewApplicationProjectContextService(a.Tools.Workspaces, a.Tools),
			Tools:          application.NewToolInventoryServiceWithRuntime(a.Tools),
			Prompts: &application.PromptService{
				Workspaces:          a.Tools.Workspaces,
				AllowGlobalMutation: func(context.Context) bool { return true },
			},
			Skills: application.NewSkillManagementService(a.Tools.Workspaces),
		}); err != nil {
			a.bootstrapErr = err
			return
		}
		telemetry.AttachTools(a.Tools, a.Activity, a.Logger)
		telemetry.AttachApprovals(a.Tools.Approvals, a.Activity, a.Logger)
		telemetry.AttachBackground(a.Tools.Processes, a.Activity, a.Logger)
		if a.Notifications == nil {
			a.Notifications = notification.NewCoordinator(notification.CoordinatorOptions{})
			a.Notifications.Register(notification.NewDesktopProvider())
			a.Notifications.Register(notification.NewShellProviderWithPolicy(a.shellNotificationAllowed))
		}
		if err := application.BindRemoteOperatorOperations(a.Operations, application.RemoteOperatorServices{
			Activity:       a.Activity,
			ActiveToolCall: a.Tools.ActiveToolCall,
			CancelToolCall: func(workspaceID, callID string) (application.ToolCallCancelResult, error) {
				result, err := a.Tools.CancelToolCall(workspaceID, callID)
				return application.ToolCallCancelResult{CallID: result.CallID, State: result.State, Accepted: result.Accepted}, err
			},
			Processes: a.Tools.Processes, Executions: a.Tools.Executions, Completions: a.Tools.Completions,
			Notifications: a.Notifications, NotificationConfig: a.Config,
			OAuth: a.OAuth, OAuthFlows: a.OAuthFlows, Upstream: a.Tools.Upstream,
		}); err != nil {
			a.bootstrapErr = err
			return
		}
		if a.Telegram != nil {
			a.Notifications.Register(notification.NewTelegramProvider(a.Telegram))
			a.Tools.SetScreenshotAssetPublisher(func(ctx context.Context, workspaceID, target string, data []byte, mimeType string) error {
				if !a.Telegram.Available() || !a.Telegram.Health().TopicsEffective {
					return nil
				}
				return a.Telegram.PublishScreenshot(ctx, workspaceID, target, data, mimeType)
			})
			if a.TelegramPairing == nil {
				a.TelegramPairing = telegram.NewPairingStore(config.RootPath())
			}
			a.Telegram.SetSetupHandler(a.handleTelegramPairingUpdate)
			telegramUI, err := telegram.NewInterface(telegram.InterfaceOptions{Runtime: a.Telegram, Dispatcher: a.Operations, OAuthCancel: a.OAuthFlows.Cancel})
			if err != nil {
				a.bootstrapErr = err
				return
			}
			a.TelegramUI = telegramUI
			a.Telegram.SetHandler(telegramUI.Handle)
		}
		if a.ApprovalNotifications == nil && a.Tools.Approvals != nil {
			a.ApprovalNotifications = notification.NewApprovalBridge(a.Tools.Approvals.Events(), a.Notifications, notification.ApprovalBridgeOptions{
				Policy: func() notification.ApprovalPolicy {
					cfg := a.Config.Snapshot().Notifications.Approval
					return notification.ApprovalPolicy{
						Enabled: cfg.Enabled, Pending: cfg.Pending, Resolved: cfg.Resolved,
						Providers: map[string]bool{
							notification.ProviderDesktop:  cfg.Enabled,
							notification.ProviderShell:    cfg.Shell,
							notification.ProviderTelegram: cfg.Telegram,
						},
					}
				},
			})
		}
		if a.CompletionNotifications == nil && a.Tools.CompletionHooks != nil {
			hook := notification.NewCompletionHook(a.Notifications, notification.CompletionHookOptions{
				Policy: func() notification.CompletionPolicy {
					cfg := a.Config.Snapshot().Notifications.Completion
					return notification.CompletionPolicy{
						Enabled: cfg.Enabled,
						Providers: map[string]bool{
							notification.ProviderDesktop:  cfg.Enabled,
							notification.ProviderShell:    cfg.Shell,
							notification.ProviderTelegram: cfg.Telegram,
						},
					}
				},
			})
			if err := a.Tools.CompletionHooks.Register(hook); err != nil {
				if a.Logger != nil {
					a.Logger.Warning("NOTIFICATION", "notification.completion.register.failed", "Completion notification hook could not be registered", err)
				}
			} else {
				a.CompletionNotifications = hook
			}
		}
		if a.BackgroundNotifications == nil && a.Tools.Processes != nil {
			a.BackgroundNotifications = notification.NewBackgroundJobBridge(a.Tools.Processes, a.Notifications, notification.BackgroundJobBridgeOptions{
				Explainer: a.Explain,
				Policy: func() notification.BackgroundJobPolicy {
					snapshot := a.Config.Snapshot()
					cfg := snapshot.Notifications.BackgroundJob
					return notification.BackgroundJobPolicy{
						Enabled: cfg.Enabled, Explain: snapshot.Explain.Mode == config.ExplainAuto,
						Providers: map[string]bool{
							notification.ProviderDesktop:  cfg.Enabled,
							notification.ProviderShell:    cfg.Shell,
							notification.ProviderTelegram: cfg.Telegram,
						},
					}
				},
			})
		}
		a.Upstream = a.Tools.Upstream
		browserDoctorService := application.NewBrowserIntegrationService()
		browserDoctorService.LoadConfig = func() (config.Config, error) { return a.Config.Snapshot(), nil }
		doctorDeps := application.DoctorDependencies{
			Workspaces:           a.Tools.Workspaces,
			Checkpoints:          a.Tools.Checkpoints,
			Completions:          a.Tools.Completions,
			Approvals:            a.Tools.Approvals,
			BackgroundDeliveries: a.Tools.BackgroundDeliveries,
			Notifications:        a.Notifications,
			Upstream:             a.Upstream,
			OAuth:                a.OAuth,
			Tunnel:               a.Tunnel,
			LLM:                  llmService,
			BrowserStatus:        browserDoctorService.Status,
			ChatGPTWebStatus:     chatGPTWebService.Status,
		}
		if a.Telegram != nil {
			doctorDeps.TelegramHealth = func() application.TelegramHealthSnapshot {
				health := a.Telegram.Diagnostics()
				return application.TelegramHealthSnapshot{
					Enabled: health.Enabled, TokenConfigured: health.TokenConfigured,
					AuthorizationConfigured: health.AuthorizationConfigured, Running: health.Running,
					PollingHealthy: health.PollingHealthy, Reconnecting: health.Reconnecting,
					ReconnectCount:   health.ReconnectCount,
					DeliveryDegraded: health.DeliveryDegraded, DeliveryRateLimited: health.DeliveryRateLimited,
					DeliveryFailures: health.DeliveryFailures, DeliveryRetryAfterMS: health.DeliveryRetryAfterMS,
					RichMessageSupported: health.RichMessageSupported, RichMessageFallback: health.RichMessageFallback,
					TopicsConfigured: health.TopicsConfigured, TopicsSupported: health.TopicsSupported, TopicsEffective: health.TopicsEffective,
					TopicStoreHealthy: health.TopicStoreHealthy, TopicReconcilePending: health.TopicReconcilePending,
					TopicCount: health.TopicCount, TopicLastError: health.TopicLastError,
					CommandsPublished: health.CommandsPublished, CommandDrift: health.CommandDrift,
					CommandCount: health.CommandCount, MenuReconciled: health.MenuReconciled, MenuDriftCount: health.MenuDriftCount,
					AllowedUpdateCount: len(health.AllowedUpdates), MaxFileTransferBytes: health.MaxFileTransferBytes,
					LogsMiniAppEnabled: health.LogsMiniApp.Enabled, LogsMiniAppState: string(health.LogsMiniApp.State),
					LogsMiniAppDependency: health.LogsMiniApp.DependencyAvailable, LogsMiniAppGeneration: health.LogsMiniApp.Generation,
					LogsMiniAppListenerReady: health.LogsMiniApp.ListenerReady, LogsMiniAppTunnelRunning: health.LogsMiniApp.TunnelRunning,
					LogsMiniAppIngressReady: health.LogsMiniApp.PublicIngressReady,
				}
			}
		}
		doctorService, err := application.NewDoctorService(doctorDeps)
		if err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindDoctorOperations(a.Operations, doctorService); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindTelemetryOperations(a.Operations, application.NewTelemetryService()); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindRTKOperations(a.Operations, application.NewRTKService()); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindCodeGraphOperations(a.Operations, application.NewCodeGraphService(a.Tools.Workspaces)); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindTypeSafeOperations(a.Operations, application.NewTypeSafeService()); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindBrowserIntegrationOperations(a.Operations, application.NewBrowserIntegrationService()); err != nil {
			a.bootstrapErr = err
			return
		}
		if err := application.BindChatGPTWebOperations(a.Operations, chatGPTWebService); err != nil {
			a.bootstrapErr = err
			return
		}
		a.syncMCPHTTP(mcpHTTPRuntimeRequired(a.Config.Snapshot()))
		a.attachTunnelLifecycle()
	})
	if a.bootstrapErr != nil {
		span.FailMessage("Application runtime bootstrap failed", a.bootstrapErr)
		return a.bootstrapErr
	}
	span.EndMessage("Application runtime bootstrapped", tracepkg.Bool("performed", didBootstrap), tracepkg.Bool("mcp_http_enabled", a.MCP != nil), tracepkg.Bool("tunnel_configured", a.Tunnel != nil), tracepkg.Int("tool_count", len(a.Tools.List())))
	return nil
}

func (a *App) syncMCPHTTP(enabled bool) {
	a.lifecycleStateMu.Lock()
	if !enabled {
		previous := a.MCP
		a.MCP = nil
		a.lifecycleStateMu.Unlock()
		if previous != nil {
			previous.CloseSubscriptions()
		}
		return
	}
	if a.MCP == nil {
		a.MCP = mcp.NewHTTPRuntimeWithTools(a.Tools)
	} else if a.MCP.Server == nil {
		a.MCP.Server = mcp.NewRuntimeWithTools(a.Tools)
	} else {
		a.MCP.Server.Tools = a.Tools
	}
	a.MCP.Activity = a.Activity
	a.lifecycleStateMu.Unlock()
}

func mcpHTTPRuntimeRequired(cfg config.Config) bool {
	return cfg.HTTP.MCP.Enabled || cfg.Integrations.Cloudflare.Quick.Enabled || cfg.Integrations.Cloudflare.Managed.Enabled
}
