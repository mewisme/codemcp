package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/backgrounddelivery"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/checkpoint"
	"go.mewis.me/codemcp/internal/controlguard"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/integrations"
	"go.mewis.me/codemcp/internal/integrations/caveman"
	"go.mewis.me/codemcp/internal/integrations/codegraph"
	"go.mewis.me/codemcp/internal/integrations/fanout"
	"go.mewis.me/codemcp/internal/integrations/ponytail"
	"go.mewis.me/codemcp/internal/integrations/semantic"
	mcpconfigwire "go.mewis.me/codemcp/internal/mcpconfig/wire"
	plandoc "go.mewis.me/codemcp/internal/plan"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/upstream"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const (
	tunnelToolBudget         = 100 * time.Second
	tunnelResponseReserveMax = 5 * time.Second
)

var errTunnelResponseBudgetExceeded = errors.New("tunnel response budget exhausted")

type Runtime struct {
	Registry                       *Registry
	Workspaces                     *workspace.Manager
	Checkpoints                    *checkpoint.Store
	Upstream                       *upstream.Manager
	CallObserver                   CallObserver
	activeToolCalls                activeToolCallRegistry
	SessionAccess                  *SessionWorkspaceAccessManager
	Agents                         *managedagent.Manager
	SessionReasoning               *SessionReasoningStore
	Approvals                      *approval.Manager
	Completions                    *agentcompletion.Service
	CompletionHooks                *agentcompletion.CompletionHookBus
	CodeGraphCompletion            *codegraph.CompletionHook
	Executions                     *shellruntime.ExecutionHub
	Shell                          *shellruntime.Manager
	Processes                      *shellruntime.ProcessManager
	BackgroundDeliveries           *backgrounddelivery.Broker
	LoopGuard                      *ToolLoopGuard
	toolAdmission                  *toolAdmission
	managedResourceReaper          *managedResourceReaper
	InstructionChanges             *instructioncontext.ChangeStream
	RulesBootstrap                 *rulesBootstrapStore
	PlanExecutions                 *plandoc.ExecutionManager
	PlanWorktrees                  *plandoc.WorktreeManager
	PlanReadmission                plandoc.PhaseReadmission
	PlanOverrideAuthorization      PlanOverrideAuthorization
	PlanLeaseRecoveryAuthorization func(context.Context, string, string) (string, error)
	planOverrides                  planOverrideStore
	phasePreemptions               preemptionState
	PlanInterruptAuthorization     PlanInterruptAuthorization
	PlanInterruptSafetyProbe       PlanInterruptSafetyProbe
	planInterrupts                 planInterruptStore
	TempDirectories                *TempDirectoryManager
	Semantic                       *semantic.Manager
	semanticApproval               semanticApprovalSlot
	protocolFeatures               protocolFeatureSlot
	browserScreenshots             browserScreenshotSlot
	screenshotAssets               screenshotAssetSlot
	sessionMu                      sync.Mutex
	configReadMu                   sync.RWMutex
	configReads                    ConfigReadProvider
	configApprovalMu               sync.RWMutex
	configApprovals                ConfigSetApprovalProvider
	configApplyMu                  sync.RWMutex
	configApplies                  ConfigSetApplyProvider
	instructionAuthoring           instructionAuthoringSlot
	planAuthoring                  planAuthoringSlot
	prompts                        promptProviderSlot
	integrationMu                  sync.Mutex
	integrations                   integrations.Config
	ponytailManager                *ponytail.Manager
	cavemanManager                 *caveman.Manager
	fanoutManager                  *fanout.Manager
	codegraphRuntime               *codegraph.Runtime
	initErr                        error
}

func NewRuntime() *Runtime {
	runtime, err := NewRuntimeChecked()
	if err != nil {
		return &Runtime{initErr: err}
	}
	return runtime
}

func NewRuntimeWithIntegrations(integrationConfig integrations.Config) *Runtime {
	runtime, err := NewRuntimeWithIntegrationsChecked(integrationConfig)
	if err != nil {
		return &Runtime{initErr: err}
	}
	return runtime
}

func NewRuntimeWithAccess(integrationConfig integrations.Config, globalAllowDirs []string, environments ...ProjectContextEnvironment) *Runtime {
	runtime, err := NewRuntimeWithAccessChecked(integrationConfig, globalAllowDirs, environments...)
	if err != nil {
		return &Runtime{initErr: err}
	}
	return runtime
}

func NewRuntimeChecked() (*Runtime, error) {
	return NewRuntimeWithIntegrationsChecked(integrations.Default())
}

func NewRuntimeWithIntegrationsChecked(integrationConfig integrations.Config) (*Runtime, error) {
	return NewRuntimeWithAccessChecked(integrationConfig, nil)
}

func NewRuntimeWithAccessChecked(integrationConfig integrations.Config, globalAllowDirs []string, environments ...ProjectContextEnvironment) (*Runtime, error) {
	workspaces := workspace.NewManagerWithGlobalAllowDirs(workspace.DefaultStorePath(), globalAllowDirs)
	checkpoints := checkpoint.NewWorkspaceStore(checkpoint.DefaultRoot(), workspaces)
	upstreams := upstream.NewManager(upstream.NewStore(upstream.Path()))
	if err := upstreams.Load(); err != nil {
		return nil, fmt.Errorf("load upstream store: %w", err)
	}
	registry := NewRegistry()
	identity, err := workspaces.Instance()
	if err != nil {
		return nil, fmt.Errorf("load workspace runtime identity: %w", err)
	}
	if items, listErr := workspaces.List(); listErr == nil {
		for _, item := range items {
			if !item.Available() {
				continue
			}
			_ = plandoc.ReconcileWorkspacePlans(workspacestate.New(item.Path).PlansRoot())
		}
	}
	stateRoot := shellruntime.DefaultStateRoot()
	executions, err := shellruntime.NewPersistentExecutionHub(filepath.Join(stateRoot, "executions.json"))
	if err != nil {
		return nil, fmt.Errorf("load execution state: %w", err)
	}
	shell := shellruntime.NewManagerWithExecutions(workspaces, shellruntime.DefaultStateRoot(), executions)
	processes := shellruntime.NewProcessManagerWithExecutions(workspaces, shell, executions)
	backgroundDeliveries, err := backgrounddelivery.NewPersistent(processes, filepath.Join(stateRoot, "background-deliveries.json"))
	if err != nil {
		return nil, errors.Join(fmt.Errorf("load background delivery state: %w", err), executions.Close())
	}
	completionHooks := agentcompletion.NewCompletionHookBus(agentcompletion.HookBusOptions{Timeout: codegraph.SyncTimeout + 5*time.Second})
	completions, err := agentcompletion.NewWorkspaceService(workspaces, agentcompletion.Options{Hooks: completionHooks})
	if err != nil {
		backgroundDeliveries.Close()
		completionHooks.Stop()
		return nil, errors.Join(fmt.Errorf("initialize completion service: %w", err), executions.Close())
	}
	agents, err := managedagent.NewManager(managedagent.ManagerOptions{})
	if err != nil {
		backgroundDeliveries.Close()
		completions.Close()
		completionHooks.Stop()
		return nil, errors.Join(fmt.Errorf("initialize managed agent runtime: %w", err), executions.Close())
	}
	runtime := &Runtime{Registry: registry, Workspaces: workspaces, Checkpoints: checkpoints, Upstream: upstreams, SessionAccess: NewSessionWorkspaceAccessManager(), Agents: agents, SessionReasoning: NewSessionReasoningStore(), Approvals: approval.NewManager(identity.ID), Completions: completions, CompletionHooks: completionHooks, Executions: executions, Shell: shell, Processes: processes, BackgroundDeliveries: backgroundDeliveries, LoopGuard: NewToolLoopGuard(), InstructionChanges: instructioncontext.NewChangeStream(), RulesBootstrap: newRulesBootstrapStore(agents), PlanExecutions: plandoc.NewExecutionManager(), PlanWorktrees: plandoc.NewWorktreeManager(), TempDirectories: NewTempDirectoryManager(workspaces), Semantic: semantic.NewManager(semantic.ManagerOptions{}), ponytailManager: ponytail.NewManager(integrationConfig.Ponytail.Active, ponytail.Mode(integrationConfig.Ponytail.Mode)), cavemanManager: caveman.NewManager(integrationConfig.Caveman.Active, caveman.Mode(integrationConfig.Caveman.Mode)), fanoutManager: fanout.NewManager(integrationConfig.Fanout.Active, fanout.Mode(integrationConfig.Fanout.Mode))}
	runtime.PlanLeaseRecoveryAuthorization = runtime.authorizeApprovedLeaseRecovery
	runtime.managedResourceReaper = newManagedResourceReaper(func(snapshot managedagent.Snapshot) {
		runtime.cleanupManagedAttempt(shellruntime.AgentIdentity{ID: string(snapshot.ID), Generation: snapshot.AttemptGeneration})
	})
	runtime.managedResourceReaper.run(agents)
	if err := agents.SetWatchdogMaintenance(func() {
		_ = runtime.TempDirectories.CleanupInactiveManaged(agents)
	}); err != nil {
		return nil, errors.Join(fmt.Errorf("register managed agent temporary cleanup: %w", err), cleanupBootstrapRuntime(runtime))
	}
	if err := runtime.TempDirectories.CleanupAll(); err != nil {
		return nil, errors.Join(fmt.Errorf("clean stale workspace temporary directories: %w", err), cleanupBootstrapRuntime(runtime))
	}
	runtime.SetSemanticApprovalPolicy(DefaultSemanticApprovalPolicy())
	runtime.CodeGraphCompletion = codegraph.NewCompletionHook(func() *codegraph.Runtime {
		return runtime.codeGraphRuntimeSnapshot()
	}, workspaces)
	if err := completionHooks.Register(runtime.CodeGraphCompletion); err != nil {
		return nil, errors.Join(fmt.Errorf("register CodeGraph completion hook: %w", err), cleanupBootstrapRuntime(runtime))
	}
	RegisterWorkspaceTools(registry, workspaces, shell)
	RegisterWorkspaceListTool(registry, runtime)
	RegisterWorkspaceContainerTools(registry, workspaces)
	var environment ProjectContextEnvironment
	if len(environments) > 0 {
		environment = environments[0]
	}
	contextProviders := codeGraphProjectContextProviders(runtime)
	contextProviders.RulesBootstrap = runtime.RulesBootstrap
	registerCoreWithManagersAndBroker(registry, workspaces, checkpoints, environment, shell, processes, backgroundDeliveries, contextProviders)
	RegisterScreenshotTools(registry, runtime)
	RegisterTempDirectoryTools(registry, runtime.TempDirectories)
	RegisterInstructionAuthoringTools(registry, runtime)
	RegisterPlanAuthoringTool(registry, runtime)
	RegisterPlanQueueTool(registry, runtime)
	RegisterPlanLeaseRecoveryTool(registry, runtime)
	RegisterPlanInterruptionTools(registry, runtime)
	RegisterPlanSchedulingTools(registry, runtime)
	RegisterPlanExecutionTool(registry, runtime)
	RegisterPlanTaskCheckpointTool(registry, runtime)
	RegisterPlanArchiveTool(registry, runtime)
	RegisterPromptTools(registry, runtime)
	RegisterManagedAgentTools(registry, runtime)
	RegisterAgentWebViewTraceTool(registry, runtime)
	RegisterWebViewDebugTools(registry, runtime)
	RegisterAgentClaimTool(registry, runtime)
	RegisterAgentCheckpointTool(registry, runtime)
	RegisterAgentReasoningTools(registry, runtime)
	RegisterAgentCompletionToolWithHandoff(registry, runtime.Completions, runtime.PlanExecutions, runtime.Agents, runtime.TempDirectories,
		func(ctx context.Context, binding plandoc.ExecutionBinding) error {
			provider, ok := runtime.planAuthoringProvider().(interface {
				VerifyBoundPhaseCompletion(context.Context, plandoc.ExecutionBinding) error
			})
			if !ok {
				return errors.New("V2 canonical phase verifier is unavailable")
			}
			if err := provider.VerifyBoundPhaseCompletion(ctx, binding); err != nil {
				return err
			}
			return runtime.verifyPhasePreemptionHandoff(ctx, binding)
		}, runtime.guardInterruptTerminal, runtime.recordAcceptedPreemption, runtime.recordTerminalInterruption, runtime.PlanWorktrees)
	RegisterConfigTools(registry, runtime)
	RegisterUpstreamTools(registry, upstreams)
	if err := RegisterCLICommandResolver(registry); err != nil {
		return nil, errors.Join(fmt.Errorf("register CLI command resolver: %w", err), cleanupBootstrapRuntime(runtime))
	}
	if err := runtime.syncIntegrations(integrationConfig, false); err != nil {
		return nil, errors.Join(fmt.Errorf("initialize integrations: %w", err), cleanupBootstrapRuntime(runtime))
	}

	return runtime, nil
}

func cleanupBootstrapRuntime(runtime *Runtime) error {
	if runtime == nil {
		return nil
	}
	if runtime.BackgroundDeliveries != nil {
		runtime.BackgroundDeliveries.Close()
	}
	if runtime.Processes != nil {
		runtime.Processes.CloseSubscriptions()
	}
	if runtime.Completions != nil {
		runtime.Completions.Close()
	}
	if runtime.CompletionHooks != nil {
		runtime.CompletionHooks.Stop()
	}
	var result error
	if runtime.TempDirectories != nil {
		result = errors.Join(result, runtime.TempDirectories.CleanupAll())
	}
	if runtime.Agents != nil {
		result = errors.Join(result, runtime.Agents.Shutdown(context.Background()))
	}
	if runtime.managedResourceReaper != nil {
		runtime.managedResourceReaper.Stop()
		if runtime.Agents != nil {
			subscription, snapshot := runtime.Agents.SubscribeEventsSnapshot("", 0)
			subscription.Close()
			for _, item := range snapshot.Agents {
				runtime.managedResourceReaper.observe(item)
			}
		}
	}
	if runtime.Executions != nil {
		result = errors.Join(result, runtime.Executions.Close())
	}
	return result
}

func (r *Runtime) cleanupManagedAttempt(identity shellruntime.AgentIdentity) {
	if r == nil || identity.ID == "" || identity.Session != "" || identity.Generation == 0 {
		return
	}
	if r.RulesBootstrap != nil {
		r.RulesBootstrap.endManagedAttempt(identity.ID, identity.Generation)
	}
	var cleanupErr error
	if r.Processes != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		cleanupErr = r.Processes.CleanupAgentResources(ctx, identity)
		cancel()
	} else if r.Shell != nil {
		cleanupErr = r.Shell.CleanupAgentResources(identity)
	}
	if cleanupErr == nil && r.PlanExecutions != nil {
		r.PlanExecutions.EndManagedAttempt(identity.ID, identity.Generation)
	}
	globalGitMutationCoordinator.releaseAgent(identity)
}

func (r *Runtime) EndRulesSession(identity string) {
	if r != nil && r.RulesBootstrap != nil {
		r.RulesBootstrap.endSession(identity)
	}
}

func (r *Runtime) InitError() error {
	if r == nil {
		return errors.New("tool runtime is unavailable")
	}
	return r.initErr
}

func (r *Runtime) RefreshUpstreams(ctx context.Context, force bool) error {
	if r == nil || r.Registry == nil || r.Upstream == nil {
		return errors.New("tool runtime is unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return RefreshUpstreamProxies(ctx, r.Registry, r.Upstream, force)
}

func (r *Runtime) SyncIntegrations(integrationConfig integrations.Config) (syncErr error) {
	return r.syncIntegrations(integrationConfig, true)
}

func (r *Runtime) syncIntegrations(integrationConfig integrations.Config, catchUpCompletions bool) (syncErr error) {
	if r == nil || r.Registry == nil || r.Workspaces == nil {
		return errors.New("tool runtime is unavailable")
	}
	r.integrationMu.Lock()
	defer func() {
		r.integrationMu.Unlock()
		if syncErr == nil && catchUpCompletions && r.CodeGraphCompletion != nil && r.Completions != nil {
			ctx, cancel := context.WithTimeout(context.Background(), codegraph.SyncTimeout+5*time.Second)
			defer cancel()
			_ = r.CodeGraphCompletion.CatchUp(ctx, r.Completions)
		}
	}()
	if r.ponytailManager == nil {
		r.ponytailManager = ponytail.NewManager(integrationConfig.Ponytail.Active, ponytail.Mode(integrationConfig.Ponytail.Mode))
	}
	if r.cavemanManager == nil {
		r.cavemanManager = caveman.NewManager(integrationConfig.Caveman.Active, caveman.Mode(integrationConfig.Caveman.Mode))
	}
	if r.fanoutManager == nil {
		r.fanoutManager = fanout.NewManager(integrationConfig.Fanout.Active, fanout.Mode(integrationConfig.Fanout.Mode))
	}
	r.codegraphRuntime = codegraph.New(codegraph.Options{
		Enabled:        integrationConfig.CodeGraph.Enabled,
		ConfiguredPath: integrationConfig.CodeGraph.Path,
	})
	if err := r.Registry.ReplaceOwned(integrations.Owner(integrations.PonytailID), ponytailToolEntries(r.Workspaces, r.ponytailManager)); err != nil {
		return err
	}
	if err := r.Registry.ReplaceOwned(integrations.Owner(integrations.CavemanID), cavemanToolEntries(r.Workspaces, r.cavemanManager)); err != nil {
		return err
	}
	if err := r.Registry.ReplaceOwned(integrations.Owner(integrations.FanoutID), fanoutToolEntries(r)); err != nil {
		return err
	}
	if err := r.Registry.ReplaceOwned(integrations.Owner(integrations.CodeGraphID), codeGraphToolEntries(r)); err != nil {
		return err
	}
	r.ponytailManager.SetDefaults(integrationConfig.Ponytail.Active, ponytail.Mode(integrationConfig.Ponytail.Mode))
	r.cavemanManager.SetDefaults(integrationConfig.Caveman.Active, caveman.Mode(integrationConfig.Caveman.Mode))
	r.fanoutManager.SetDefaults(integrationConfig.Fanout.Active, fanout.Mode(integrationConfig.Fanout.Mode))
	if r.Shell != nil {
		r.Shell.ConfigureRTK(integrationConfig.RTK.Enabled, integrationConfig.RTK.Path)
	}
	r.integrations = integrationConfig
	return nil
}

func (r *Runtime) CatchUpCodeGraphCompletions(ctx context.Context) error {
	if r == nil || r.CodeGraphCompletion == nil || r.Completions == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	catchUpCtx, cancel := context.WithTimeout(ctx, codegraph.SyncTimeout+5*time.Second)
	defer cancel()
	return r.CodeGraphCompletion.CatchUp(catchUpCtx, r.Completions)
}

func (r *Runtime) Integrations() integrations.Config {
	if r == nil {
		return integrations.Config{}
	}
	r.integrationMu.Lock()
	defer r.integrationMu.Unlock()
	return r.integrations
}

func (r *Runtime) codeGraphRuntimeSnapshot() *codegraph.Runtime {
	if r == nil {
		return nil
	}
	r.integrationMu.Lock()
	defer r.integrationMu.Unlock()
	return r.codegraphRuntime
}

func (r *Runtime) SetGlobalAllowDirs(allowDirs []string) {
	if r != nil && r.Workspaces != nil {
		r.Workspaces.SetGlobalAllowDirs(allowDirs)
	}
}

func (r *Runtime) ReloadWorkspaces() error {
	if r == nil || r.Workspaces == nil {
		return errors.New("tool runtime is unavailable")
	}
	return r.Workspaces.Reload()
}

func (r *Runtime) SetShellPath(paths []string) error {
	if r == nil || r.Workspaces == nil || r.Shell == nil {
		return errors.New("shell runtime is unavailable")
	}
	if err := r.Shell.SetGlobalShellPath(paths); err != nil {
		return err
	}
	r.Workspaces.SetShellPath(paths)
	return nil
}

func (r *Runtime) SetShellEnvironmentPolicy(policy *shellruntime.AgentSandboxEnvironmentPolicy) error {
	if r == nil || r.Shell == nil {
		return errors.New("shell runtime is unavailable")
	}
	return r.Shell.SetEnvironmentPolicy(policy)
}

func (r *Runtime) SetShellExecutionMode(mode shellruntime.AgentSandboxMode) error {
	if r == nil || r.Shell == nil {
		return errors.New("shell runtime is unavailable")
	}
	if r.Processes != nil && r.Shell.AgentExecutionMode() != mode && r.Processes.Diagnostics().Running > 0 {
		return errors.New("shell execution mode cannot change while background processes are active")
	}
	return r.Shell.SetAgentExecutionMode(mode)
}

func (r *Runtime) SetWorkspaceShellPolicies(policies map[string]shellruntime.ShellWorkspacePolicy) error {
	if r == nil || r.Shell == nil {
		return errors.New("shell runtime is unavailable")
	}
	return r.Shell.SetWorkspacePolicies(policies)
}

func (r *Runtime) ApplyShellPolicySnapshot(mode shellruntime.AgentSandboxMode, environment *shellruntime.AgentSandboxEnvironmentPolicy, policies map[string]shellruntime.ShellWorkspacePolicy, globalPath ...[]string) error {
	if r == nil || r.Shell == nil {
		return errors.New("shell runtime is unavailable")
	}
	if r.Processes != nil && r.Processes.Diagnostics().Running > 0 {
		return errors.New("cannot replace shell policy while background processes are active")
	}
	if err := r.Shell.ApplyShellPolicySnapshot(mode, environment, policies, globalPath...); err != nil {
		return err
	}
	if len(globalPath) > 0 && r.Workspaces != nil {
		r.Workspaces.SetShellPath(globalPath[0])
	}
	return nil
}

func (r *Runtime) List() []Schema {
	if r == nil || r.Registry == nil {
		return []Schema{}
	}
	return r.Registry.ListSchemas()
}
func (r *Runtime) ListTools() []Schema { return r.List() }

func (r *Runtime) Call(ctx context.Context, name string, args map[string]any) (Result, error) {
	if err := r.InitError(); err != nil {
		return Result{}, err
	}
	callID := r.nextCallID()
	started := time.Now()
	source := CallSource(ctx)
	callCtx, cancelCall := toolCallContext(ctx, source, started)
	defer cancelCall()
	ctx, cancelManual := context.WithCancel(callCtx)
	defer cancelManual()
	receivedBy := ReceivedByInstanceID(ctx)
	if receivedBy == "" {
		receivedBy = r.runtimeInstanceID()
	}
	workspaceID := ""
	sessionID := MCPSessionID(ctx)
	stateIdentity := RuntimeStateIdentity(ctx)
	var trackedBinding managedagent.ClaimBinding
	var trackedCall bool
	var shellOwner shellruntime.AgentIdentity
	if r.Agents != nil && name != AgentClaimToolName {
		trackedBinding, trackedCall = r.Agents.BeginToolCall(stateIdentity)
	}
	if trackedCall {
		shellOwner = shellruntime.AgentIdentity{ID: string(trackedBinding.AgentID), Generation: trackedBinding.AttemptGeneration}
		ctx = shellruntime.WithAgentIdentity(ctx, shellOwner)
		defer r.Agents.FinishToolCall(trackedBinding)
		if r.PlanExecutions != nil {
			if err := r.PlanExecutions.BindManagedSession(RuntimeStateKey(ctx), string(trackedBinding.AgentID), trackedBinding.AttemptGeneration); err != nil {
				return Result{}, err
			}
		}
	} else if stateIdentity != "" {
		knownManaged := false
		if r.Agents != nil {
			_, knownManaged = r.Agents.SessionBinding(stateIdentity)
		}
		if !knownManaged {
			digest := sha256.Sum256([]byte(stateIdentity))
			shellOwner = shellruntime.AgentIdentity{Session: hex.EncodeToString(digest[:]), Generation: 1}
			ctx = shellruntime.WithAgentIdentity(ctx, shellOwner)
		}
	}
	suppressNotifications := r.suppressNotificationsForIdentity(stateIdentity)
	sessionHash := MCPSessionFingerprint(sessionID)
	approvalCorrelation := ApprovalCorrelationFromContext(ctx)
	sessionAccess := SessionWorkspaceAccessDecision("")
	sessionWorkspaceCount := 0
	businessArgs, inlineApproval, preflightErr := splitInlineApprovalArguments(args)
	args = businessArgs
	canonicalCompletionRetry := false
	if r.Agents != nil && stateIdentity != "" {
		if binding, claimed := r.Agents.SessionBinding(stateIdentity); claimed && !binding.Active {
			// A successfully completed claimed session cannot issue new tools.
			// The sole exception is an exact retry of its already-accepted
			// canonical agent_complete response; no new work or result is allowed.
			idempotent := false
			if name == AgentCompleteToolName {
				workspace, _ := args["workspace_id"].(string)
				markdown, _ := args["result_markdown"].(string)
				statusText, _ := args["status"].(string)
				title, _ := args["title"].(string)
				summary, _ := args["summary"].(string)
				if terminal, stateErr := managedCompletionState(agentcompletion.Status(statusText)); stateErr == nil {
					idempotent = r.Agents.IsIdempotentCanonicalCompletion(managedagent.CompletionEvent{
						AgentID: binding.AgentID, WorkspaceID: workspace, Status: terminal,
						AttemptGeneration: binding.AttemptGeneration, ResultMarkdown: markdown,
						Title: title, Summary: summary,
					}) && canonicalCompletionMetadataMatches(r.Completions, agentcompletion.DeriveAgentID(stateIdentity, r.runtimeInstanceID()), managedagent.CompletionEvent{
						AgentID: binding.AgentID, WorkspaceID: workspace, Status: terminal,
						Title: title, Summary: summary,
					})
				}
			}
			if !idempotent {
				preflightErr = managedagent.NewClaimFailure(managedagent.ClaimFailureSessionReused, binding.AttemptGeneration)
			} else {
				canonicalCompletionRetry = true
			}
		}
	}
	if preflightErr == nil && inlineApproval != nil && r.Registry != nil {
		schema, registered := r.Registry.Schema(name)
		if !registered {
			preflightErr = fmt.Errorf("%w: %s", ErrToolNotFound, name)
		} else if !supportsInlineApproval(schema) {
			preflightErr = fmt.Errorf("tool %q does not support inline approval", name)
		}
	}
	if preflightErr == nil && r.Registry != nil {
		workspaceScoped, err := r.Registry.WorkspaceScoped(name)
		if err != nil {
			preflightErr = err
		} else if workspaceScoped {
			boundWorkspaceID := BoundWorkspace(ctx)
			if _, exists := args["workspace_id"]; !exists && boundWorkspaceID != "" {
				args = cloneMap(args)
				args["workspace_id"] = boundWorkspaceID
			}
			workspaceID, preflightErr = requiredString(args, "workspace_id")
			if preflightErr == nil {
				var resolution WorkspaceAccessResolution
				if canonicalCompletionRetry {
					// An identical persisted terminal result already proves the
					// workspace and generation. Do not reinstate the revoked
					// session merely to re-send its original completion receipt.
					resolution = WorkspaceAccessResolution{WorkspaceID: workspaceID, SessionAccess: SessionWorkspaceAccessClaimed, SessionWorkspaceCount: 1}
				} else {
					resolution, preflightErr = r.ResolveWorkspaceAccess(ctx, workspaceID)
				}
				if preflightErr == nil {
					if resolution.WorkspaceID != workspaceID {
						args = cloneMap(args)
						args["workspace_id"] = resolution.WorkspaceID
					}
					workspaceID = resolution.WorkspaceID
					sessionAccess = resolution.SessionAccess
					sessionWorkspaceCount = resolution.SessionWorkspaceCount
				}
			}
		}
	}
	if preflightErr == nil && workspaceID != "" {
		preflightErr = r.rulesNegotiationPreflight(ctx, name, workspaceID, args)
		if preflightErr == nil {
			preflightErr = r.rulesMutationPreflight(ctx, name, workspaceID, args)
		}
	}
	claimedApproval := approval.Request{}
	var forcedResult *Result
	approvalArgs := args
	if preflightErr == nil && r.Registry != nil && name == mcpconfigwire.SetToolName {
		if _, registered := r.Registry.Schema(name); registered {
			bound, code := r.bindConfigSetApproval(ctx, args)
			if code != "" {
				blocked := configSetApprovalError(code)
				forcedResult = &blocked
			} else {
				approvalArgs = bound
			}
		}
	}
	if preflightErr == nil && forcedResult == nil {
		ctx, claimedApproval, forcedResult, preflightErr = r.prepareInlineApproval(ctx, inlineApproval, approvalCorrelation, sessionHash, workspaceID, source, name, approvalArgs)
	}
	if preflightErr == nil && forcedResult == nil {
		preflightErr = r.semanticApprovalPreflight(ctx, approvalCorrelation, workspaceID, name, approvalArgs, strings.TrimSpace(ApprovalRequestID(ctx)) != "")
	}
	loopClass, loopDecision := toolLoopClassMutation, toolLoopDecision{}
	if preflightErr == nil && forcedResult == nil && strings.TrimSpace(stateIdentity) != "" && r.Registry != nil {
		if schema, ok := r.Registry.Schema(name); ok {
			loopClass = toolLoopClassFor(name, schema, args)
			loopDecision = r.loopGuard().Check(stateIdentity, name, args, loopClass)
			if loopDecision.blocked {
				blocked := toolLoopBlockedResult(name, loopDecision)
				forcedResult = &blocked
			}
		}
	}
	executedBy := r.runtimeInstanceID()
	completionIdentity := stateIdentity
	if completionIdentity == "" {
		completionIdentity = approvalCorrelation.CallerID
	}
	ctx = WithAgentCompletionCorrelation(ctx, completionIdentity, executedBy, source)
	ctx = shellruntime.WithExecutionMetadata(ctx, shellruntime.ExecutionMetadata{
		Source: source, CallID: callID, SessionHash: sessionHash, ReceivedByInstanceID: receivedBy, ExecutedByInstanceID: executedBy, SuppressNotifications: suppressNotifications,
	})
	raw := callRaw(ctx, source, name, args)
	raw["call_id"] = callID
	if sessionHash != "" {
		raw["session"] = map[string]any{"hash": sessionHash, "access": sessionAccess, "workspace_count": sessionWorkspaceCount}
	}
	if workspaceID != "" {
		r.registerActiveToolCall(callID, workspaceID, ctx, cancelManual)
		defer r.unregisterActiveToolCall(callID)
	}
	r.observeCall(CallObservation{CallID: callID, Phase: "start", Source: source, Tool: name, WorkspaceID: workspaceID, Raw: raw, SessionHash: sessionHash, SessionAccess: sessionAccess, SessionWorkspaceCount: sessionWorkspaceCount, ReceivedByInstanceID: receivedBy})
	// One metadata-only entry per admitted call shares the private reasoning
	// sequence. Activity remains the authority for call request/response detail.
	if preflightErr == nil && forcedResult == nil && stateIdentity != "" &&
		name != AgentReasoningToolName && name != AgentReasoningReadToolName &&
		name != AgentClaimToolName && r.Agents != nil {
		if binding, known := r.Agents.SessionBinding(stateIdentity); known {
			if binding.Active {
				callWorkspace := workspaceID
				if callWorkspace == "" {
					callWorkspace = binding.WorkspaceID
				}
				r.Agents.ObserveClaimedToolCall(stateIdentity, name, callID, callWorkspace)
			}
		} else if r.SessionReasoning != nil {
			r.SessionReasoning.appendToolCall(RuntimeStateKey(ctx), name, callID, workspaceID)
		}
	}

	result, err := Result{}, preflightErr
	var admissionWaitMS int64
	if err == nil && forcedResult != nil {
		result = *forcedResult
	} else if err == nil {
		if bypassToolAdmission(name) {
			result, err = r.Registry.Call(ctx, name, args)
		} else {
			admission := r.workspaceAdmission()
			var release func()
			var queuedFor time.Duration
			release, queuedFor, err = admission.acquire(ctx, workspaceID)
			if err == nil {
				defer release()
				admissionWaitMS = queuedFor.Milliseconds()
				result, err = r.Registry.Call(ctx, name, args)
			}
		}
	}
	if err == nil {
		result = limitToolResult(result)
	}
	if err != nil && errors.Is(context.Cause(ctx), errTunnelResponseBudgetExceeded) && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
		err = tunnelResponseBudgetError(name)
	}
	if err != nil {
		if guard, ok := controlguard.As(err); ok {
			if guardedResult, handled, guardErr := r.approvalResultForGuard(guard, approvalCorrelation, sessionHash, workspaceID, source, name, approvalArgs, claimedApproval, suppressNotifications); guardErr != nil {
				err = guardErr
			} else if handled {
				result, err = guardedResult, nil
			}
		}
	}
	finishRaw := cloneMap(raw)
	if r.toolCallCancelRequested(callID) {
		finishRaw["cancellation"] = map[string]any{"source": "operator"}
	}
	if admissionWaitMS > 0 {
		finishRaw["admission_wait_ms"] = admissionWaitMS
	}
	finishRaw["routing"] = map[string]any{"received_by_instance_id": receivedBy, "executed_by_instance_id": executedBy}
	if name == AgentClaimToolName {
		// Only trusted tool-call activity receives structured claim diagnostics.
		// Never publish the one-time token, its digest, or the MCP session ID.
		claim := map[string]any{"origin": "server", "agent_id": stringArgument(args, "agent_id")}
		if code, generation, ok := managedagent.ClaimFailureDetails(err); ok {
			claim["reason_code"] = string(code)
			if generation > 0 {
				claim["attempt_generation"] = generation
			}
		} else if err != nil {
			claim["reason_code"] = "unclassified_error"
		} else if result.IsError {
			claim["reason_code"] = "tool_error"
		} else if output, ok := result.StructuredContent.(AgentClaimResult); ok {
			claim["reason_code"] = "claimed"
			claim["attempt_generation"] = output.AttemptGeneration
		}
		finishRaw["claim_diagnostic"] = claim
	}
	if err == nil {
		// A completion record does not close the primary MCP session; fence only managed attempts here.
		if name == AgentCompleteToolName && !result.IsError && trackedCall && !canonicalCompletionRetry {
			go r.cleanupManagedAttempt(shellOwner)
		}
		if loopClass == toolLoopClassMutation && !result.IsError && forcedResult == nil && strings.TrimSpace(stateIdentity) != "" {
			r.loopGuard().MarkMutationSuccess(stateIdentity, name, args)
		}
		result = addToolLoopWarning(result, name, loopDecision)
		if result.ResultType == "" {
			result.ResultType = "complete"
		}
		status, message := "ok", ""
		if result.IsError {
			status = "error"
			if len(result.Content) > 0 {
				message = result.Content[0].Text
			}
			if diagnostic, ok := result.StructuredContent.(errorDiagnosticResponse); ok {
				message = diagnostic.Error.Message
			}
		}
		observedMessage := observableToolMessage(name, status, message)
		if r.Agents != nil && name == AgentClaimToolName && !result.IsError {
			defer r.Agents.FinishClaimActivity(stateIdentity)
		}
		if trackedCall && !result.IsError {
			for _, fact := range completedManagedToolFacts(name, args, result) {
				r.Agents.RecordToolFact(trackedBinding, fact)
			}
		}
		finishRaw["status"] = status
		finishRaw["result_type"] = result.ResultType
		finishRaw["result"] = observedResult(name, result)
		r.observeCall(CallObservation{CallID: callID, Phase: "finish", Source: source, Tool: name, WorkspaceID: workspaceID, Status: status, DurationMS: time.Since(started).Milliseconds(), Message: observedMessage, ResultType: result.ResultType, Raw: finishRaw, SessionHash: sessionHash, SessionAccess: sessionAccess, SessionWorkspaceCount: sessionWorkspaceCount, ReceivedByInstanceID: receivedBy, ExecutedByInstanceID: executedBy})
		return result, nil
	}

	status, message := "error", err.Error()
	if errors.Is(context.Cause(ctx), errTunnelResponseBudgetExceeded) {
		message = err.Error()
	} else if ctx != nil && ctx.Err() != nil {
		status, message = "cancelled", ctx.Err().Error()
		if r.toolCallCancelRequested(callID) {
			message = "Tool call cancelled by operator"
		}
	}
	if diagnostic, ok := describeToolError(err); ok {
		message = diagnostic.Message
		finishRaw["error_diagnostic"] = diagnostic
	}
	finishRaw["status"] = status
	finishRaw["error"] = message
	if errors.Is(err, ErrToolNotFound) {
		r.observeCall(CallObservation{CallID: callID, Phase: "finish", Source: source, Tool: name, WorkspaceID: workspaceID, Status: status, DurationMS: time.Since(started).Milliseconds(), Message: message, Raw: finishRaw, SessionHash: sessionHash, SessionAccess: sessionAccess, SessionWorkspaceCount: sessionWorkspaceCount, ReceivedByInstanceID: receivedBy, ExecutedByInstanceID: executedBy})
		return Result{}, err
	}
	result = ErrorResult(err)
	finishRaw["result_type"] = result.ResultType
	finishRaw["result"] = observedResult(name, result)
	r.observeCall(CallObservation{CallID: callID, Phase: "finish", Source: source, Tool: name, WorkspaceID: workspaceID, Status: status, DurationMS: time.Since(started).Milliseconds(), Message: message, ResultType: result.ResultType, Raw: finishRaw, SessionHash: sessionHash, SessionAccess: sessionAccess, SessionWorkspaceCount: sessionWorkspaceCount, ReceivedByInstanceID: receivedBy, ExecutedByInstanceID: executedBy})
	return result, nil
}

func (r *Runtime) suppressNotificationsForIdentity(identity string) bool {
	if r == nil || r.Agents == nil || strings.TrimSpace(identity) == "" {
		return false
	}
	_, claimed := r.Agents.SessionBinding(identity)
	return claimed
}

func (r *Runtime) workspaceAdmission() *toolAdmission {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	if r.toolAdmission == nil {
		r.toolAdmission = newToolAdmission(defaultWorkspaceToolConcurrency, defaultWorkspaceToolQueue)
	}
	return r.toolAdmission
}

func (r *Runtime) loopGuard() *ToolLoopGuard {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	if r.LoopGuard == nil {
		r.LoopGuard = NewToolLoopGuard()
	}
	return r.LoopGuard
}

func workspaceScopePreflightError(manager *workspace.Manager, id string, original error) error {
	id = strings.TrimSpace(id)
	if manager == nil || !strings.HasPrefix(id, "wsc_") {
		return original
	}
	if _, err := manager.GetContainer(id); err == nil {
		return fmt.Errorf("%s is a workspace container, not a workspace. Call workspace_container_context, then use one member ws_* workspace_id for this tool", id)
	} else if errors.Is(err, workspace.ErrContainerNotFound) {
		return fmt.Errorf("%w: %s", workspace.ErrContainerNotFound, id)
	} else {
		return err
	}
}

func toolCallContext(parent context.Context, source string, now time.Time) (context.Context, context.CancelFunc) {
	if parent == nil {
		parent = context.Background()
	}
	if source != "tunnel" {
		return parent, func() {}
	}
	budgetDeadline := now.Add(tunnelToolBudget)
	if deadline, ok := parent.Deadline(); ok {
		remaining := deadline.Sub(now)
		if remaining <= 0 {
			return context.WithDeadlineCause(parent, deadline, errTunnelResponseBudgetExceeded)
		}
		reserve := remaining / 4
		if reserve > tunnelResponseReserveMax {
			reserve = tunnelResponseReserveMax
		}
		if reserve > 0 {
			reservedDeadline := deadline.Add(-reserve)
			if reservedDeadline.Before(budgetDeadline) {
				budgetDeadline = reservedDeadline
			}
		}
	}
	return context.WithDeadlineCause(parent, budgetDeadline, errTunnelResponseBudgetExceeded)
}

func tunnelResponseBudgetError(name string) error {
	if name == "run_command" {
		return errors.New("run_command exceeded the synchronous tunnel response budget; use start_process for long-running commands and rely on lifecycle-driven completion when available; process_status and process_output are for explicit inspection or recovery, not polling")
	}
	return fmt.Errorf("%s exceeded the synchronous tunnel response budget; split the operation into shorter tool calls", name)
}

func (r *Runtime) nextCallID() string {
	return idgen.Must("call", 8)
}

func observedResult(name string, result Result) any {
	if name == "screenshot" || name == AgentReasoningToolName || name == AgentReasoningReadToolName {
		// Screen pixels and session-private intermediate responses must never
		// enter the shared activity journal or generic tool-call logs.
		return map[string]any{"result_type": result.ResultType, "is_error": result.IsError, "content_blocks": len(result.Content)}
	}
	if result.IsError {
		if diagnostic, ok := result.StructuredContent.(errorDiagnosticResponse); ok {
			return map[string]any{
				"isError":           true,
				"resultType":        result.ResultType,
				"structuredContent": diagnostic,
			}
		}
	}
	if name != "run_command" {
		return result
	}
	value, ok := result.StructuredContent.(shellruntime.ExecResult)
	if !ok {
		return result
	}
	return map[string]any{
		"result_type":        result.ResultType,
		"is_error":           result.IsError,
		"structured_content": value,
	}
}

func (r *Runtime) sessionAccessManager() *SessionWorkspaceAccessManager {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	if r.SessionAccess == nil {
		r.SessionAccess = NewSessionWorkspaceAccessManager()
	}
	return r.SessionAccess
}

func (r *Runtime) runtimeInstanceID() string {
	if r == nil || r.Workspaces == nil {
		return ""
	}
	identity, err := r.Workspaces.Instance()
	if err != nil {
		return ""
	}
	return identity.ID
}
