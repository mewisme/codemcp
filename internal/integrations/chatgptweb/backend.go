package chatgptweb

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

const AgentBackendID managedagent.BackendID = "chatgpt-web"

type AgentBackendSettings struct {
	Available      bool
	Reason         string
	MaxAgents      int
	ConnectorName  string
	ConnectorNames []string
}

type AgentBackendRuntime interface {
	Acquire(context.Context, string) (browser.LeaseSnapshot, error)
	Lease(string) (browser.LeaseSnapshot, bool)
	Tab(string) (browser.BrowserTab, bool)
	Touch(string) error
	Release(context.Context, string) error
}

type AgentTurnDriver interface {
	Start(context.Context, TurnRequest) (TurnResult, error)
	FollowUp(context.Context, string) (TurnResult, error)
	Cancel(context.Context) error
	State() TurnState
}

type AgentBackendOptions struct {
	Manager  *managedagent.Manager
	Settings func(context.Context) (AgentBackendSettings, error)
	Runtime  func(context.Context, int) (AgentBackendRuntime, error)
	Driver   func(browser.BrowserTab) (AgentTurnDriver, error)
}

type AgentBackend struct {
	manager  *managedagent.Manager
	settings func(context.Context) (AgentBackendSettings, error)
	runtime  func(context.Context, int) (AgentBackendRuntime, error)
	driver   func(browser.BrowserTab) (AgentTurnDriver, error)
}

type agentBackendHandle struct {
	mu sync.Mutex
	// acquisitionDone closes once the initial turn can no longer acquire a
	// lease. Provider model turns may continue or stall independently.
	acquisitionDone chan struct{}
	acquisitionOnce sync.Once

	agentID           managedagent.ID
	attemptGeneration uint64
	resourceKey       string
	runtime           AgentBackendRuntime
	driver            AgentTurnDriver

	phase        managedagent.BackendPhase
	result       string
	resultFormat managedagent.ResultFormat
	failure      string
	running      bool
	acquired     bool
	released     bool
	closed       bool
}

func NewAgentBackend(options AgentBackendOptions) (*AgentBackend, error) {
	if options.Manager == nil {
		return nil, errors.New("ChatGPT Web agent backend requires managed agent manager")
	}
	if options.Settings == nil {
		return nil, errors.New("ChatGPT Web agent backend requires readiness settings provider")
	}
	if options.Runtime == nil {
		return nil, errors.New("ChatGPT Web agent backend requires browser runtime provider")
	}
	if options.Driver == nil {
		options.Driver = func(tab browser.BrowserTab) (AgentTurnDriver, error) {
			return NewDriver(tab, DriverOptions{})
		}
	}
	return &AgentBackend{
		manager: options.Manager, settings: options.Settings,
		runtime: options.Runtime, driver: options.Driver,
	}, nil
}

func (*AgentBackend) ID() managedagent.BackendID {
	return AgentBackendID
}

func (backend *AgentBackend) Ready(ctx context.Context) (managedagent.Readiness, error) {
	if backend == nil || backend.settings == nil {
		return managedagent.Readiness{}, errors.New("ChatGPT Web agent backend is unavailable")
	}
	settings, err := backend.settings(nonNilContext(ctx))
	if err != nil {
		return managedagent.Readiness{}, err
	}
	if settings.MaxAgents < 1 {
		return managedagent.Readiness{}, errors.New("ChatGPT Web max agents must be positive")
	}
	if len(backendConnectorNames(settings)) == 0 {
		return managedagent.Readiness{}, errors.New("ChatGPT Web connector name is required")
	}
	return managedagent.Readiness{
		Available: settings.Available,
		Reason:    managedagent.BoundErrorText(settings.Reason),
		Capacity:  managedagent.Capacity{MaxParallel: settings.MaxAgents},
	}, nil
}

func (backend *AgentBackend) Spawn(ctx context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	if backend == nil || backend.manager == nil {
		return nil, errors.New("ChatGPT Web agent backend is unavailable")
	}
	if err := managedagent.ValidateBackendSpawnRequest(request); err != nil {
		return nil, err
	}
	settings, err := backend.settings(nonNilContext(ctx))
	if err != nil {
		return nil, err
	}
	if !settings.Available {
		reason := strings.TrimSpace(settings.Reason)
		if reason == "" {
			reason = "not ready"
		}
		return nil, fmt.Errorf("ChatGPT Web backend unavailable: %s", managedagent.BoundErrorText(reason))
	}
	if settings.MaxAgents < 1 {
		return nil, errors.New("ChatGPT Web max agents must be positive")
	}
	connectorNames := preferredBackendConnectors(backendConnectorNames(settings), request.ConnectorName)
	if len(connectorNames) == 0 {
		return nil, errors.New("ChatGPT Web connector name is required")
	}
	runtime, err := backend.runtime(nonNilContext(ctx), settings.MaxAgents)
	if err != nil {
		return nil, err
	}
	if runtime == nil {
		return nil, errors.New("ChatGPT Web browser runtime is unavailable")
	}
	credential, err := backend.manager.IssueClaim(request.AgentID)
	if err != nil {
		return nil, fmt.Errorf("issue ChatGPT Web child claim: %w", err)
	}
	bootstrap := buildAgentBootstrap(request, credential.Token())
	handle := &agentBackendHandle{
		agentID: request.AgentID, attemptGeneration: request.AttemptGeneration, runtime: runtime,
		resourceKey:     managedagent.AttemptResourceKey(request.AgentID, request.AttemptGeneration),
		acquisitionDone: make(chan struct{}),
		phase:           managedagent.BackendPhaseWorking, running: true,
	}
	go backend.runInitial(handle, request, connectorNames, bootstrap)
	return handle, nil
}

func (backend *AgentBackend) Send(_ context.Context, raw managedagent.Handle, message managedagent.Message) error {
	if err := message.Validate(); err != nil {
		return err
	}
	handle, err := requireAgentBackendHandle(raw)
	if err != nil {
		return err
	}
	handle.mu.Lock()
	if handle.closed || handle.released {
		handle.mu.Unlock()
		return errors.New("ChatGPT Web agent handle is closed")
	}
	if handle.running || handle.phase != managedagent.BackendPhaseIdle || handle.driver == nil {
		handle.mu.Unlock()
		return errors.New("ChatGPT Web agent turn is not idle")
	}
	handle.running = true
	handle.phase = managedagent.BackendPhaseWorking
	handle.failure = ""
	driver := handle.driver
	runtime := handle.runtime
	agentID := handle.resourceKey
	handle.mu.Unlock()

	if err := runtime.Touch(agentID); err != nil {
		backend.finishFailure(handle, fmt.Errorf("touch ChatGPT Web tab lease: %w", err))
		return fmt.Errorf("touch ChatGPT Web tab lease: %w", err)
	}
	go backend.runFollowUp(handle, driver, message.Content)
	return nil
}

func (backend *AgentBackend) Snapshot(_ context.Context, raw managedagent.Handle) (managedagent.BackendSnapshot, error) {
	handle, err := requireAgentBackendHandle(raw)
	if err != nil {
		return managedagent.BackendSnapshot{}, err
	}
	handle.mu.Lock()
	acquired := handle.acquired
	released := handle.released
	closed := handle.closed
	running := handle.running
	runtime := handle.runtime
	agentID := handle.resourceKey
	handle.mu.Unlock()
	if acquired && !released && !closed && runtime != nil {
		lease, ok := runtime.Lease(agentID)
		if !ok {
			backend.finishFailure(handle, errors.New("ChatGPT Web browser tab lease disappeared"))
		} else if lease.State != browser.LeaseActive {
			reason := strings.TrimSpace(lease.Failure)
			if reason == "" {
				reason = fmt.Sprintf("browser tab lease is %s", lease.State)
			}
			backend.finishFailure(handle, errors.New(reason))
		} else if running {
			if err := runtime.Touch(agentID); err != nil {
				backend.finishFailure(handle, fmt.Errorf("touch ChatGPT Web tab lease: %w", err))
			}
		}
	}
	handle.mu.Lock()
	defer handle.mu.Unlock()
	return managedagent.NormalizeBackendSnapshot(managedagent.BackendSnapshot{
		Phase: handle.phase, Result: handle.result, ResultFormat: handle.resultFormat, Error: handle.failure,
	})
}

func (backend *AgentBackend) Cancel(ctx context.Context, raw managedagent.Handle) error {
	handle, err := requireAgentBackendHandle(raw)
	if err != nil {
		return err
	}
	handle.mu.Lock()
	if handle.closed || handle.released {
		handle.mu.Unlock()
		return nil
	}
	handle.closed = true
	driver := handle.driver
	runtime := handle.runtime
	agentID := handle.resourceKey
	handle.mu.Unlock()

	var result error
	// Detach the physical lease from logical capacity before best-effort
	// driver cancellation. A stalled provider must not monopolize the slot
	// needed by its replacement generation.
	if err := backend.release(nonNilContext(ctx), handle, runtime, agentID); err != nil {
		result = err
	}
	if driver != nil {
		if err := driver.Cancel(nonNilContext(ctx)); err != nil {
			result = errors.Join(result, err)
		}
	}
	return result
}

func (backend *AgentBackend) Close(ctx context.Context, raw managedagent.Handle) error {
	handle, err := requireAgentBackendHandle(raw)
	if err != nil {
		return err
	}
	handle.mu.Lock()
	if handle.released {
		handle.closed = true
		handle.mu.Unlock()
		return nil
	}
	handle.closed = true
	runtime := handle.runtime
	agentID := handle.resourceKey
	handle.mu.Unlock()
	return backend.release(nonNilContext(ctx), handle, runtime, agentID)
}

// CloseForRetry preserves the non-blocking ordinary Close contract while
// requiring the stale startup to exit before reusing its AgentID-scoped lease.
func (backend *AgentBackend) CloseForRetry(ctx context.Context, raw managedagent.Handle) error {
	handle, err := requireAgentBackendHandle(raw)
	if err != nil {
		return err
	}
	if handle.acquisitionDone != nil {
		select {
		case <-handle.acquisitionDone:
		case <-nonNilContext(ctx).Done():
			return nonNilContext(ctx).Err()
		}
	}
	return backend.Close(ctx, raw)
}

func (backend *AgentBackend) runInitial(handle *agentBackendHandle, request managedagent.BackendSpawnRequest, connectorNames []string, bootstrap string) {
	defer handle.acquisitionOnce.Do(func() { close(handle.acquisitionDone) })
	if err := backend.manager.WaitBackendAttemptRunnable(context.Background(), request.AgentID, request.AttemptGeneration); err != nil {
		backend.finishFailure(handle, err)
		return
	}
	handle.mu.Lock()
	closed := handle.closed
	handle.mu.Unlock()
	if closed {
		return
	}
	_, err := handle.runtime.Acquire(context.Background(), handle.resourceKey)
	if err != nil {
		backend.finishFailure(handle, fmt.Errorf("acquire ChatGPT Web tab: %w", err))
		return
	}
	handle.mu.Lock()
	handle.acquired = true
	closed = handle.closed
	handle.mu.Unlock()
	if closed {
		_ = backend.release(context.Background(), handle, handle.runtime, handle.resourceKey)
		return
	}
	tab, ok := handle.runtime.Tab(handle.resourceKey)
	if !ok || tab == nil {
		backend.finishFailure(handle, errors.New("ChatGPT Web leased tab is unavailable"))
		return
	}
	driver, err := backend.driver(tab)
	if err != nil {
		backend.finishFailure(handle, err)
		return
	}
	if observable, ok := driver.(interface{ SetLivenessObserver(func(TurnLiveness)) }); ok {
		observable.SetLivenessObserver(func(observation TurnLiveness) {
			backend.manager.ObserveBackendLiveness(request.AgentID, request.AttemptGeneration,
				observation.Busy, observation.Progressed)
		})
	}
	if observable, ok := driver.(interface{ SetTitleObserver(func(string)) }); ok {
		observable.SetTitleObserver(func(title string) {
			backend.manager.ObserveBackendTitle(request.AgentID, request.AttemptGeneration, title)
		})
	}
	if observable, ok := driver.(interface{ SetReasoningObserver(func(string)) }); ok {
		observable.SetReasoningObserver(func(text string) {
			backend.manager.ObserveBackendReasoning(request.AgentID, request.AttemptGeneration, text)
		})
	}
	handle.mu.Lock()
	if handle.closed {
		handle.mu.Unlock()
		_ = backend.release(context.Background(), handle, handle.runtime, handle.resourceKey)
		return
	}
	handle.driver = driver
	handle.mu.Unlock()
	handle.acquisitionOnce.Do(func() { close(handle.acquisitionDone) })

	result, err := driver.Start(context.Background(), TurnRequest{
		Bootstrap: bootstrap, Prompt: request.Prompt, WorkspaceID: request.WorkspaceID,
		Model: request.Model, Effort: EffortIntent(request.Effort),
		ConnectorName: connectorNames[0], ConnectorNames: connectorNames, RequireConnector: true,
	})
	if err != nil {
		backend.finishFailure(handle, err)
		return
	}
	if result.State != TurnFinal {
		backend.finishFailure(handle, errors.New("ChatGPT Web initial turn returned without final completion proof"))
		return
	}
	if err := handle.runtime.Touch(handle.resourceKey); err != nil {
		backend.finishFailure(handle, fmt.Errorf("touch ChatGPT Web tab lease: %w", err))
		return
	}
	backend.finishIdle(handle, result)
}

func (backend *AgentBackend) runFollowUp(handle *agentBackendHandle, driver AgentTurnDriver, message string) {
	result, err := driver.FollowUp(context.Background(), message)
	if err != nil {
		backend.finishFailure(handle, err)
		return
	}
	if result.State != TurnFinal {
		backend.finishFailure(handle, errors.New("ChatGPT Web follow-up returned without final completion proof"))
		return
	}
	if err := handle.runtime.Touch(handle.resourceKey); err != nil {
		backend.finishFailure(handle, fmt.Errorf("touch ChatGPT Web tab lease: %w", err))
		return
	}
	backend.finishIdle(handle, result)
}

func connectorRouteResultText(result TurnResult) string {
	if result.ConnectorRoute == ConnectorRoutePlainText {
		menu, typed := result.ConnectorRouteDiagnostics.Menu, result.ConnectorRouteDiagnostics.Typed
		if menu == "" {
			menu = "not_recorded"
		}
		if typed == "" {
			typed = "not_recorded"
		}
		diagnostic := "[Connector route: plain-text fallback. Plugin activation was not verified. Structured routing failures: menu=" + menu + ", typed=" + typed + "."
		if result.ConnectorRouteDiagnostics.MenuTrace != nil {
			diagnostic += " Active subagent surface after menu: " + result.ConnectorRouteDiagnostics.MenuTrace.Summary() + "."
		}
		if result.ConnectorRouteDiagnostics.TypedTrace != nil {
			diagnostic += " Active subagent surface after typing: " + result.ConnectorRouteDiagnostics.TypedTrace.Summary() + "."
		}
		return diagnostic + "]\n\n" + result.Text
	}
	return result.Text
}

func (backend *AgentBackend) finishIdle(handle *agentBackendHandle, result TurnResult) {
	handle.mu.Lock()
	if handle.closed || handle.phase == managedagent.BackendPhaseFailed {
		handle.mu.Unlock()
		return
	}
	handle.running = false
	handle.phase = managedagent.BackendPhaseIdle
	text := connectorRouteResultText(result)
	format := result.ResultFormat
	// Connector routing and result serialization are independent. A verified
	// assistant Copy payload remains Markdown even when mention routing fell
	// back to literal @name text; the diagnostic banner is valid Markdown.
	if format != managedagent.ResultFormatMarkdown {
		format = managedagent.ResultFormatPlaintext
	}
	handle.result = managedagent.BoundResult(text)
	handle.resultFormat = managedagent.BoundResultFormat(text, format)
	// An oversized fixture result must not claim to be complete Markdown.
	if format == managedagent.ResultFormatMarkdown && handle.resultFormat == "" {
		handle.resultFormat = managedagent.ResultFormatPlaintext
	}
	handle.failure = ""
	handle.mu.Unlock()
	// The current ChatGPT assistant turn is now proven final. Notify the
	// manager immediately, rather than waiting for an external status poll.
	// The manager still requires a matching accepted agent_complete event.
	if backend.manager != nil && handle.attemptGeneration != 0 {
		// A provider turn that finished without ever claiming its workspace
		// cannot make progress. Fence it now instead of holding a browser tab
		// until the claim deadline; the manager alone validates claim state.
		backend.manager.ObserveUnclaimedBackendFinal(handle.agentID, handle.attemptGeneration)
		_ = backend.manager.ObserveBackendFinal(handle.agentID, handle.attemptGeneration)
	}
}

func (backend *AgentBackend) finishFailure(handle *agentBackendHandle, failure error) {
	handle.mu.Lock()
	defer handle.mu.Unlock()
	if handle.closed {
		return
	}
	handle.running = false
	handle.phase = managedagent.BackendPhaseFailed
	handle.failure = managedagent.BoundError(failure)
}

func (backend *AgentBackend) release(ctx context.Context, handle *agentBackendHandle, runtime AgentBackendRuntime, agentID string) error {
	handle.mu.Lock()
	if handle.released {
		handle.mu.Unlock()
		return nil
	}
	if !handle.acquired {
		handle.mu.Unlock()
		return nil
	}
	handle.released = true
	handle.mu.Unlock()
	if runtime == nil {
		return nil
	}
	err := runtime.Release(nonNilContext(ctx), agentID)
	if errors.Is(err, browser.ErrLeaseNotFound) {
		return nil
	}
	if err != nil {
		// A failed physical release must remain retryable by the orphan reaper.
		handle.mu.Lock()
		handle.released = false
		handle.mu.Unlock()
	}
	return err
}

func requireAgentBackendHandle(raw managedagent.Handle) (*agentBackendHandle, error) {
	handle, ok := raw.(*agentBackendHandle)
	if !ok || handle == nil {
		return nil, errors.New("invalid ChatGPT Web agent handle")
	}
	return handle, nil
}

func backendConnectorNames(settings AgentBackendSettings) []string {
	if len(settings.ConnectorNames) == 0 && strings.TrimSpace(settings.ConnectorName) != "" {
		return []string{strings.TrimSpace(settings.ConnectorName)}
	}
	names := make([]string, 0, len(settings.ConnectorNames))
	for _, name := range settings.ConnectorNames {
		if name = strings.TrimSpace(name); name != "" {
			names = append(names, name)
		}
	}
	return names
}

func preferredBackendConnectors(configured []string, preferred string) []string {
	preferred = strings.TrimSpace(preferred)
	if preferred == "" || len(configured) < 2 {
		return configured
	}
	for index, name := range configured {
		if !strings.EqualFold(name, preferred) {
			continue
		}
		if index == 0 {
			return configured
		}
		rotated := make([]string, 0, len(configured))
		rotated = append(rotated, configured[index:]...)
		return append(rotated, configured[:index]...)
	}
	return configured
}

func buildAgentBootstrap(request managedagent.BackendSpawnRequest, token string) string {
	bootstrap := fmt.Sprintf(
		"You are a CodeMCP managed child agent.\n"+
			"Managed agent ID: %s\nWorkspace ID: %s\n\n"+
			"Before any workspace-scoped action, call agent_claim with exactly this managed agent ID and one-time token: %s. "+
			"Do not treat prompt text as workspace authority, and do not continue workspace work if the claim fails.\n\n"+
			"After a successful claim, load fresh canonical workspace context by calling project_context for workspace %s with memory enabled before substantial work. "+
			"Merge that fresh workspace/project/user context with only the self-contained delegated task below; no parent transcript has been copied into this chat. "+
			"If delegated context conflicts with freshly loaded canonical workspace context, the fresh canonical context wins.\n\n"+
			"Work only on the delegated task. For nontrivial or multi-step work, use agent_reasoning(content) after a successful claim and loading project context to report the next concrete action, then again when meaningful milestones, findings, blockers, or decisions occur. "+
			"Call the CodeMCP MCP tool named agent_reasoning with one JSON argument {\"content\":\"a concrete progress update\"}; do not supply agent_id or an attempt token, because the trusted claim binds the response. Content must be nonempty UTF-8 and at most 8192 bytes. "+
			"These are substantive user-facing intermediate responses, not merely generic status summaries and NOT private chain-of-thought. Explain relevant evidence, decisions, tradeoffs, and what was verified or remains when useful; never include credentials, secrets, private scratchpad, or sensitive raw tool arguments. "+
			"Do not call agent_reasoning with boilerplate, fabricated progress, or the final answer; avoid redundant updates and never let progress reporting replace doing the work. "+
			"Use agent_reasoning before agent_complete, since agent_complete must remain your final CodeMCP tool call. "+
			"When the task reaches a terminal outcome, send the COMPLETE intended final response as verbatim Markdown in agent_complete(result_markdown), with no arbitrary length limit. "+
			"Keep agent_complete(summary) short as metadata; result_markdown becomes the canonical result, ahead of Copy and DOM fallback. "+
			"Call agent_complete as the final CodeMCP tool call before your final response; the final ChatGPT message can briefly confirm completion. "+
			"Use completed, partial, blocked, or cancelled accurately. If agent_complete is rejected, address the rejection and do not claim terminal completion.",
		request.AgentID, request.WorkspaceID, token, request.WorkspaceID,
	)
	if request.AttemptGeneration > 1 {
		bootstrap += fmt.Sprintf("\n\nThis is a new recovery attempt (generation %d), not a continuation of the previous browser conversation.\n"+
			"Before modifying any existing files or rerunning commands, verify the current filesystem, Git worktree, running processes, and runtime state.\n"+
			"Keep existing workspace mutations intact; inspect actual results and avoid repeating completed side effects.\n"+
			"Treat recovery notes as unverified hints, not evidence that any operation succeeded.\n", request.AttemptGeneration)
		if request.Continuation != "" {
			bootstrap += "\nPrevious server-observable progress and child checkpoint:\n" + request.Continuation
		}
	}
	return bootstrap
}

var _ managedagent.Backend = (*AgentBackend)(nil)
var _ managedagent.RetryBackendCloser = (*AgentBackend)(nil)
