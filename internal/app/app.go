package app

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/explain"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/mcp"
	"go.mewis.me/codemcp/internal/notification"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/telegram"
	producttelemetry "go.mewis.me/codemcp/internal/telemetry/product"
	"go.mewis.me/codemcp/internal/tools"
	tracepkg "go.mewis.me/codemcp/internal/trace"
	"go.mewis.me/codemcp/internal/tunnel"
	"go.mewis.me/codemcp/internal/upstream"
)

type App struct {
	Config                    *config.RuntimeStore
	MCP                       *mcp.HTTPRuntime
	Upstream                  *upstream.Manager
	Tools                     *tools.Runtime
	Activity                  *activity.Stream
	Tunnel                    *tunnel.Client
	Logger                    *logger.Logger
	OAuth                     *mcpoauth.Store
	OAuthFlows                *mcpoauth.FlowManager
	Notifications             *notification.Coordinator
	ApprovalNotifications     *notification.ApprovalBridge
	Explain                   *explain.Service
	ApprovalExplain           *application.ApprovalExplainService
	CompletionNotifications   *notification.CompletionHook
	BackgroundNotifications   *notification.BackgroundJobBridge
	ProductTelemetry          productTelemetryRuntime
	ProductLifecycleTelemetry *productLifecycleTelemetry
	Operations                *application.Dispatcher
	CFTunnel                  *application.CFTunnelService
	chatGPTWeb                *application.ChatGPTWebService
	Telegram                  *telegram.Runtime
	TelegramPairing           *telegram.PairingStore
	TelegramUI                *telegram.Interface
	// lifecycleTurn is an exclusive operation lane, not a data mutex. It
	// serializes Start/Stop/Reload/Restart including owner I/O without blocking
	// status snapshots behind long-running owner network calls.
	lifecycleTurnOnce            sync.Once
	lifecycleTurn                chan struct{}
	lifecycleStateMu             sync.RWMutex
	lifecycleGeneration          uint64
	lifecyclePhase               lifecyclePhase
	lifecycleCancel              context.CancelFunc
	lifecycleWorkers             sync.WaitGroup
	statusHubMu                  sync.Mutex
	statusHub                    *statussync.Hub
	statusHubAttaching           bool
	componentActionMu            sync.Mutex
	componentActionRun           string
	componentActionLedger        *componentActionLedger
	targetLifecycleGates         [64]sync.Mutex
	typeSafeMu                   sync.Mutex
	typeSafeFingerprint          string
	typeSafeHTTPClient           *http.Client
	typeSafeBaseURL              string
	runtimeCtx                   context.Context
	trace                        tracepkg.Observer
	running                      bool
	approvalNotificationsReady   atomic.Bool
	completionNotificationsReady atomic.Bool
	backgroundNotificationsReady atomic.Bool
	bootstrap                    sync.Once
	bootstrapErr                 error
}

type productTelemetryRuntime interface {
	Record(context.Context, producttelemetry.EventName, producttelemetry.Usage) bool
	SetEnabled(bool)
	Close(context.Context)
}

func (a *App) PrepareChatGPTWebLogin(ctx context.Context) error {
	if a == nil || a.chatGPTWeb == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	release, err := a.enterLifecycle(ctx)
	if err != nil {
		return err
	}
	defer release()
	phase, _, _ := a.lifecycleSnapshot()
	if phase == lifecycleStopping || phase == lifecycleStopped || phase == lifecycleFailed {
		return errors.New("runtime lifecycle is unavailable for ChatGPT Web login preparation")
	}
	return a.chatGPTWeb.PrepareDesktopLogin(ctx)
}

func (a *App) BindChatGPTWebDesktopRuntime(runtime chatgptweb.DesktopRuntime) error {
	if a == nil || a.chatGPTWeb == nil {
		return errors.New("ChatGPT Web integration service is unavailable")
	}
	release, err := a.enterLifecycle(context.Background())
	if err != nil {
		return err
	}
	defer release()
	phase, _, _ := a.lifecycleSnapshot()
	if phase == lifecycleStopping || phase == lifecycleStopped || phase == lifecycleFailed {
		return errors.New("runtime lifecycle is unavailable for Desktop WebView binding")
	}
	a.chatGPTWeb.SetDesktopRuntime(runtime)
	return nil
}

func New(cfg config.Config) (*App, error) {
	return NewWithLoggerContext(context.Background(), cfg, nil)
}

func NewWithLogger(cfg config.Config, appLogger *logger.Logger) (*App, error) {
	return NewWithLoggerContext(context.Background(), cfg, appLogger)
}

// NewWithLoggerContext constructs the runtime application. Runtime bootstrap
// failures are returned to the caller rather than terminating the process.
func NewWithLoggerContext(ctx context.Context, cfg config.Config, appLogger *logger.Logger) (*App, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	observer := tracepkg.ObserverFromContext(ctx)
	span := tracepkg.Start(ctx, "APP", "app.construct", "Constructing server runtime application", tracepkg.Bool("mcp_http_enabled", cfg.HTTP.MCP.Enabled), tracepkg.Bool("tunnel_enabled", cfg.Tunnel.Enabled))
	stream := activity.NewStream()
	configStore := config.NewRuntimeStore(cfg)
	cfg = configStore.Snapshot()
	effectiveTelemetry := config.ResolveTelemetryEnabled(cfg, true)
	productRecorder, err := producttelemetry.NewRecorder(producttelemetry.RecorderOptions{
		Enabled:  effectiveTelemetry.Enabled,
		Endpoint: producttelemetry.Endpoint,
	})
	if err != nil {
		productRecorder = nil
	}
	toolSpan := tracepkg.Start(ctx, "APP", "app.tools.bootstrap", "Bootstrapping tool runtime")
	toolRuntime, err := tools.NewRuntimeWithAccessChecked(cfg.Integrations.Runtime(), cfg.Permissions.AllowDirs, func() (bool, int) { return false, 0 })
	if err != nil {
		toolSpan.FailMessage("Tool runtime bootstrap failed", err)
		span.FailMessage("Server runtime application construction failed", err)
		return nil, err
	}
	configProvider := application.NewMCPConfigReadService()
	toolRuntime.SetConfigReadProvider(configProvider)
	toolRuntime.SetConfigSetApprovalProvider(configProvider)
	toolRuntime.SetConfigSetApplyProvider(configProvider)
	toolRuntime.SetInstructionAuthoringProvider(application.NewAgentInstructionAuthoringProvider(toolRuntime.Workspaces, toolRuntime.InstructionChanges))
	toolRuntime.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(toolRuntime.Workspaces, toolRuntime.InstructionChanges))
	toolRuntime.SetPromptProvider(application.NewAgentPromptProvider(toolRuntime.Workspaces))
	toolRuntime.SetCallObserver(productToolObserver(productRecorder))
	toolSpan.EndMessage("Tool runtime bootstrapped", tracepkg.Int("tool_count", len(toolRuntime.List())))
	if toolRuntime.Upstream != nil {
		toolRuntime.Upstream.SetTraceObserver(observer)
	}
	if toolRuntime.Semantic != nil {
		toolRuntime.Semantic.SetTraceObserver(observer)
	}
	workspaceSpan := tracepkg.Start(ctx, "APP", "app.workspaces.load", "Loading workspace registry")
	if workspaces, err := toolRuntime.Workspaces.List(); err != nil {
		workspaceSpan.FailMessage("Workspace registry load failed", err)
	} else {
		workspaceSpan.EndMessage("Workspace registry loaded", tracepkg.Int("workspace_count", len(workspaces)))
	}
	upstreamSpan := tracepkg.Start(ctx, "APP", "app.upstream.bootstrap", "Bootstrapping Upstream manager")
	upstreamCount := 0
	if toolRuntime.Upstream != nil {
		upstreamCount = len(toolRuntime.Upstream.List())
	}
	upstreamSpan.EndMessage("Upstream manager bootstrapped", tracepkg.Int("server_count", upstreamCount))
	workspaceShellPolicies, err := configuredWorkspaceShellPolicies(cfg.Shell)
	if err != nil {
		toolSpan.FailMessage("Workspace shell policy configuration failed", err)
		span.FailMessage("Server runtime application construction failed", err)
		return nil, err
	}
	if err := toolRuntime.ApplyShellPolicySnapshot(shellExecutionMode(cfg.Shell), configuredShellEnvironmentPolicy(cfg.Shell), workspaceShellPolicies, cfg.Shell.Path); err != nil {
		toolSpan.FailMessage("Shell policy snapshot installation failed", err)
		span.FailMessage("Server runtime application construction failed", err)
		return nil, err
	}
	toolRuntime.SetSemanticApprovalPolicy(semanticApprovalPolicy(cfg.Approval.Semantic))
	var mcpRuntime *mcp.HTTPRuntime
	if mcpHTTPRuntimeRequired(cfg) {
		mcpRuntime = mcp.NewHTTPRuntimeWithTools(toolRuntime)
		mcpRuntime.Activity = stream
	}
	oauthStore := mcpoauth.NewStore(mcpoauth.Path()).SetTraceObserver(observer)
	if appLogger == nil {
		appLogger = logger.New(logger.Info)
	}
	tunnelClient := tunnel.NewConfiguredWithLogger(cfg.Tunnel, toolRuntime, appLogger)
	seedSpan := tracepkg.Start(ctx, "APP", "app.tunnel.metadata-seed", "Seeding tunnel metadata cache", tracepkg.String("tunnel_id", cfg.Tunnel.ID))
	if metadata, err := config.LoadTunnelMetadata(cfg.Tunnel.ID); err == nil {
		if seedErr := tunnelClient.SeedMetadata(metadata); seedErr != nil {
			seedSpan.FailMessage("Tunnel metadata seed failed", seedErr)
		} else {
			seedSpan.EndMessage("Tunnel metadata cache seeded", tracepkg.Bool("seeded", true), tracepkg.String("tunnel_id", metadata.ID))
		}
	} else {
		seedSpan.EndMessage("Tunnel metadata cache unavailable", tracepkg.Bool("seeded", false), tracepkg.Bool("configured", cfg.Tunnel.ID != ""))
	}
	cfTunnel := application.NewCFTunnelService()
	app := &App{
		Config: configStore, MCP: mcpRuntime, Upstream: toolRuntime.Upstream, Tools: toolRuntime, Activity: stream,
		Tunnel: tunnelClient, Logger: appLogger,
		OAuth: oauthStore, OAuthFlows: mcpoauth.NewFlowManager(oauthStore), ProductTelemetry: productRecorder, trace: observer,
		Operations: application.NewDispatcher(), CFTunnel: cfTunnel,
		Telegram: telegram.NewRuntime(telegram.Options{Root: config.RootPath()}), TelegramPairing: telegram.NewPairingStore(config.RootPath()),
	}
	typeSafeCandidate, err := app.prepareTypeSafe(cfg)
	if err != nil {
		span.FailMessage("TypeSafe semantic runtime preparation failed", err)
		return nil, err
	}
	if err := app.commitTypeSafe(typeSafeCandidate); err != nil {
		span.FailMessage("TypeSafe semantic runtime configuration failed", err)
		return nil, err
	}
	app.ProductLifecycleTelemetry = newProductLifecycleTelemetry(productRecorder, toolRuntime.Approvals, toolRuntime.Processes)
	bootstrapStarted := time.Now()
	if err := app.Bootstrap(); err != nil {
		span.FailMessage("Server runtime application bootstrap failed", err, tracepkg.Int64("bootstrap_ms", time.Since(bootstrapStarted).Milliseconds()))
		return nil, err
	}
	span.EndMessage("Server runtime application constructed", tracepkg.Int("tool_count", len(app.Tools.List())), tracepkg.Int("upstream_count", upstreamCount), tracepkg.Int64("bootstrap_ms", time.Since(bootstrapStarted).Milliseconds()))
	return app, nil
}

func (a *App) MCPHandler() http.Handler {
	return a.mcpHandler(false)
}

func (a *App) CloudflareMCPHandler() http.Handler {
	return a.mcpHandler(true)
}

func (a *App) mcpHandler(cloudflare bool) http.Handler {
	runtime := a.mcpSnapshot()
	if runtime == nil {
		return http.NotFoundHandler()
	}
	compatibleHandler, err := runtime.CompatibleHandler(cloudflare)
	if err != nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "MCP transport is unavailable", http.StatusServiceUnavailable)
		})
	}
	mux := http.NewServeMux()
	mcpHandler := auth.DynamicHashedMiddleware(func() (bool, string) {
		cfg := a.Config.Snapshot()
		if cloudflare {
			return cfg.Integrations.Cloudflare.Auth.Enabled, cfg.Integrations.Cloudflare.Auth.TokenHash
		}
		return cfg.HTTP.MCP.Auth.Enabled, cfg.HTTP.MCP.Auth.TokenHash
	}, compatibleHandler)
	mcpHandler = mcpQueryToken(mcpHandler)
	mux.Handle("/mcp", mcpHandler)
	mux.Handle("/mcp/", mcpHandler)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	return mux
}

func mcpQueryToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		provided, exists := query["token"]
		if !exists {
			next.ServeHTTP(w, r)
			return
		}
		request := r.Clone(r.Context())
		requestURL := *r.URL
		query.Del("token")
		requestURL.RawQuery = query.Encode()
		request.URL = &requestURL
		request.RequestURI = requestURL.RequestURI()
		if r.Header.Get("Authorization") == "" && r.Header.Get("X-MCP-Token") == "" && len(provided) == 1 {
			request.Header = r.Header.Clone()
			request.Header.Set("X-MCP-Token", provided[0])
		}
		next.ServeHTTP(w, request)
	})
}

func (a *App) Handler() http.Handler {
	return a.MCPHandler()
}
