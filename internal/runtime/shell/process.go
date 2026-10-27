package shell

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/sequence"
	tracepkg "go.mewis.me/codemcp/internal/trace"
	"go.mewis.me/codemcp/internal/workspace"
)

const (
	maxProcessLogChars       = 400_000
	maxFinishedProcesses     = 100
	maxRunningProcesses      = 32
	maxWorkspaceProcesses    = 8
	finishedProcessRetention = 24 * time.Hour
	terminalEventBuffer      = 16
)

var (
	ErrProcessRunning                   = errors.New("process is still running")
	ErrProcessLimit                     = errors.New("background process limit reached")
	ErrProcessManagerShuttingDown       = errors.New("background process manager is shutting down")
	ErrAgentProcessIsolationUnavailable = errors.New("OS-enforced agent background process isolation is unavailable")
	ErrNativeOutputTruncated            = errors.New("native process output exceeded its drain deadline and was truncated")
	ErrNativeOutputReaderStuck          = errors.New("native process output readers could not be stopped")
)

type AgentProcessRequest struct {
	WorkspaceID      string
	WorkspaceRoot    string
	CWD              string
	AgentRoot        string
	Identity         AgentIdentity
	environmentGrant *nativeEnvironmentGrant
}

// Prepare must establish an OS-enforced boundary before untrusted execution,
// either filesystem containment or a distinct restricted worker principal.
// Environment changes and process groups alone are insufficient.
type AgentProcessSandbox interface {
	Prepare(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error)
}

type AgentProcessIsolation interface {
	Start() error
	Terminate(force bool) error
	Close() error
}

type ProcessInfo struct {
	ID              string  `json:"id"`
	ExecutionID     string  `json:"execution_id,omitempty"`
	PID             int     `json:"pid"`
	Command         string  `json:"command"`
	CWD             string  `json:"cwd"`
	StartedAt       string  `json:"started_at"`
	Running         bool    `json:"running"`
	ExitCode        *int    `json:"exit_code"`
	Signal          *string `json:"signal"`
	OutputTruncated bool    `json:"output_truncated,omitempty"`
}

type StartResult struct {
	ID          string `json:"id"`
	ExecutionID string `json:"execution_id,omitempty"`
	PID         int    `json:"pid"`
	Command     string `json:"command"`
	CWD         string `json:"cwd"`
	StartedAt   string `json:"started_at"`
}

type OutputResult struct {
	ID              string  `json:"id"`
	Running         bool    `json:"running"`
	ExitCode        *int    `json:"exit_code"`
	Signal          *string `json:"signal"`
	Stdout          string  `json:"stdout"`
	Stderr          string  `json:"stderr"`
	OutputTruncated bool    `json:"output_truncated,omitempty"`
}

type StopResult struct {
	ID            string `json:"id"`
	Force         bool   `json:"force,omitempty"`
	AlreadyExited bool   `json:"already_exited,omitempty"`
}

type BackgroundTerminalReason string

const (
	BackgroundTerminalExit     BackgroundTerminalReason = "exit"
	BackgroundTerminalFailure  BackgroundTerminalReason = "failure"
	BackgroundTerminalTimeout  BackgroundTerminalReason = "timeout"
	BackgroundTerminalSignal   BackgroundTerminalReason = "signal"
	BackgroundTerminalStopped  BackgroundTerminalReason = "stopped"
	BackgroundTerminalShutdown BackgroundTerminalReason = "shutdown"
)

type BackgroundWorkTerminalEvent struct {
	Sequence              uint64                   `json:"sequence,omitempty"`
	WorkspaceID           string                   `json:"workspace_id"`
	ProcessID             string                   `json:"process_id"`
	ExecutionID           string                   `json:"execution_id,omitempty"`
	Tool                  string                   `json:"tool"`
	SessionHash           string                   `json:"session_hash,omitempty"`
	CallID                string                   `json:"call_id,omitempty"`
	Status                string                   `json:"status"`
	Reason                BackgroundTerminalReason `json:"reason"`
	ExitCode              *int                     `json:"exit_code,omitempty"`
	Signal                *string                  `json:"signal,omitempty"`
	TimedOut              bool                     `json:"timed_out,omitempty"`
	OutputTruncated       bool                     `json:"output_truncated,omitempty"`
	StartedAt             string                   `json:"started_at"`
	FinishedAt            string                   `json:"finished_at"`
	SuppressNotifications bool                     `json:"-"`
}

type BackgroundWorkTerminalSubscription = sequence.Subscription[BackgroundWorkTerminalEvent]

type ProcessDiagnostics struct {
	Running                 int    `json:"running"`
	OldestRunningAgeMS      int64  `json:"oldest_running_age_ms,omitempty"`
	TerminalSubscribers     int    `json:"terminal_subscribers"`
	TerminalOverflowDropped uint64 `json:"terminal_overflow_dropped"`
}

type managedProcess struct {
	mu              sync.Mutex
	lifecycleMu     sync.Mutex
	workspace       string
	owner           string
	id              string
	tool            string
	command         string
	cwd             string
	startedAt       string
	cmd             *exec.Cmd
	isolation       AgentProcessIsolation
	stdout          *logBuffer
	stderr          *logBuffer
	exitCode        *int
	signal          *string
	outputTruncated bool
	cleanupFailed   bool
	reaped          bool
	finishedAt      time.Time
	execution       *ExecutionRun
	metadata        ExecutionMetadata
	terminal        BackgroundTerminalReason
	stopPending     int
	stopBaseline    BackgroundTerminalReason
	stopAccepted    bool
	done            chan struct{}
}

type pendingProcessStart struct {
	owner     string
	workspace string
	done      chan struct{}
}

type ProcessManager struct {
	workspaces          *workspace.Manager
	shell               *Manager
	mu                  sync.RWMutex
	processes           map[string]*managedProcess
	pendingStarts       map[string]*pendingProcessStart
	shuttingDown        bool
	closedAgents        map[string]struct{}
	order               []string
	maxFinished         int
	maxRunning          int
	maxWorkspaceRunning int
	retention           time.Duration
	executions          *ExecutionHub
	terminal            *sequence.Stream[BackgroundWorkTerminalEvent]
	agentSandbox        AgentProcessSandbox
}

type logBuffer struct {
	mu        sync.Mutex
	data      []byte
	truncated bool
}

func NewProcessManager(workspaces *workspace.Manager, shell *Manager) *ProcessManager {
	return &ProcessManager{
		workspaces: workspaces, shell: shell, processes: map[string]*managedProcess{}, pendingStarts: map[string]*pendingProcessStart{}, closedAgents: map[string]struct{}{},
		maxFinished: maxFinishedProcesses, maxRunning: maxRunningProcesses, maxWorkspaceRunning: maxWorkspaceProcesses,
		retention:    finishedProcessRetention,
		agentSandbox: defaultAgentProcessSandbox(),
		terminal: sequence.New[BackgroundWorkTerminalEvent](512, terminalEventBuffer, func(event *BackgroundWorkTerminalEvent, value uint64) {
			event.Sequence = value
		}),
	}
}

func NewProcessManagerWithExecutions(workspaces *workspace.Manager, shell *Manager, executions *ExecutionHub) *ProcessManager {
	manager := NewProcessManager(workspaces, shell)
	manager.executions = executions
	return manager
}

func (m *ProcessManager) SetAgentProcessSandbox(sandbox AgentProcessSandbox) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.agentSandbox = sandbox
	m.mu.Unlock()
}

func (m *ProcessManager) SubscribeTerminal() *BackgroundWorkTerminalSubscription {
	if m == nil || m.terminal == nil {
		var stream *sequence.Stream[BackgroundWorkTerminalEvent]
		sub, _ := stream.Subscribe(nil, 0)
		return sub
	}
	sub, _ := m.terminal.Subscribe(nil, 0)
	return sub
}

// SubscribeTerminalSnapshot atomically binds a subscriber and returns recent
// source events. A consumer that overflowed can replace its subscription and
// reconcile durable registrations without silently dropping future events.
func (m *ProcessManager) SubscribeTerminalSnapshot() (*BackgroundWorkTerminalSubscription, []BackgroundWorkTerminalEvent) {
	if m == nil || m.terminal == nil {
		var stream *sequence.Stream[BackgroundWorkTerminalEvent]
		sub, _ := stream.Subscribe(nil, 0)
		return sub, nil
	}
	sub, snapshot := m.terminal.Subscribe(nil, 512)
	return sub, snapshot.Events
}

// ExecutionSnapshot verifies a persisted execution's workspace before it is
// used to reconcile terminal delivery ownership after a process-manager
// restart. The snapshot is observational and cannot resume the process.
func (m *ProcessManager) ExecutionSnapshot(workspaceID, executionID string) (ExecutionSnapshot, error) {
	if m == nil || m.executions == nil || strings.TrimSpace(executionID) == "" {
		return ExecutionSnapshot{}, ErrExecutionNotFound
	}
	return m.executions.Get(workspaceID, executionID)
}

func (m *ProcessManager) UnsubscribeTerminal(sub *BackgroundWorkTerminalSubscription) {
	if sub != nil {
		sub.Close()
	}
}

func (m *ProcessManager) AcknowledgeTerminalOverflow(sub *BackgroundWorkTerminalSubscription) {
	if m != nil && m.terminal != nil {
		m.terminal.AcknowledgeOverflow(sub)
	}
}

func (m *ProcessManager) CloseSubscriptions() {
	if m == nil {
		return
	}
	if m.terminal != nil {
		m.terminal.Close()
	}
}

func (m *ProcessManager) Diagnostics() ProcessDiagnostics {
	if m == nil {
		return ProcessDiagnostics{}
	}
	now := time.Now().UTC()
	m.mu.RLock()
	items := make([]*managedProcess, 0, len(m.processes))
	for _, item := range m.processes {
		items = append(items, item)
	}
	m.mu.RUnlock()
	result := ProcessDiagnostics{}
	var oldest time.Time
	for _, item := range items {
		item.mu.Lock()
		running := item.exitCode == nil
		startedAt := item.startedAt
		item.mu.Unlock()
		if !running {
			continue
		}
		result.Running++
		if started, err := time.Parse(time.RFC3339Nano, startedAt); err == nil && (oldest.IsZero() || started.Before(oldest)) {
			oldest = started
		}
	}
	if !oldest.IsZero() {
		result.OldestRunningAgeMS = max(0, now.Sub(oldest).Milliseconds())
	}
	if m.terminal != nil {
		result.TerminalSubscribers = m.terminal.SubscriberCount()
		result.TerminalOverflowDropped = m.terminal.DroppedCount()
	}
	return result
}

func (m *ProcessManager) Start(ctx context.Context, workspaceID, command string) (StartResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	workspaceItem, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return StartResult{}, err
	}
	workspaceID = workspaceItem.ID
	finishBackground, err := m.shell.beginAgentBackground(ctx, workspaceID)
	if err != nil {
		return StartResult{}, err
	}
	var finishBackgroundOnce sync.Once
	endBackground := func() { finishBackgroundOnce.Do(finishBackground) }
	backgroundRunning := false
	defer func() {
		if !backgroundRunning {
			endBackground()
		}
	}()
	policy := m.shell.workspacePolicySnapshot(workspaceID)
	owner := agentKey(ctx)
	identity, isAgent := AgentIdentityFromContext(ctx)
	hostMode := isAgent && policy.Mode == AgentSandboxModeHost
	m.mu.RLock()
	sandbox := m.agentSandbox
	m.mu.RUnlock()
	var native NativeAgentLauncher
	if isAgent && !hostMode {
		native = m.shell.nativeAgentLauncher()
	}
	if isAgent && !hostMode && sandbox == nil && native == nil {
		return StartResult{}, ErrAgentProcessIsolationUnavailable
	}
	cwd, plan, err := m.shell.prepareBackgroundCommand(ctx, workspaceID, command)
	if err != nil {
		return StartResult{}, err
	}
	provider, err := m.shell.resolveSessionProvider(ctx, workspaceID)
	if err != nil {
		return StartResult{}, err
	}
	// Admission remains scoped to the tool request, but an accepted
	// background process must not inherit its cancellation/deadline.
	if err := ctx.Err(); err != nil {
		return StartResult{}, err
	}
	processCtx := context.WithoutCancel(ctx)
	cmd, err := commandForProvider(processCtx, plan.Effective, provider)
	if err != nil {
		return StartResult{}, err
	}
	cmd.Dir = cwd
	if policy.Path == nil {
		policy.Path = m.workspaces.ShellPath()
	}
	environmentCtx := ctx
	if isAgent && !hostMode && native != nil {
		if err := checkNativeAdmissionPreflight(ctx, native); err != nil {
			return StartResult{}, errors.Join(ErrAgentProcessIsolationUnavailable, err)
		}
		if err := reserveNativeEnvironmentRoot(ctx, NativeWorkerRootScope{WorkspaceID: workspaceID, WorkspaceRoot: workspaceItem.Path, Identity: identity}, native); err != nil {
			return StartResult{}, errors.Join(ErrAgentProcessIsolationUnavailable, err)
		}
		environmentCtx = withNativeReservationEnvironment(ctx, native)
	}
	environment, err := policy.environmentForCommand(environmentCtx, mergeExecutablePath(provider.Path, commandSearchPath(plan, policy.Path)))
	if err != nil {
		return StartResult{}, err
	}
	cmd.Env = environment.values
	if hostMode {
		appendHostToolchainEnvironment(environment.agentRoot, cmd)
	}
	configureCommandLifecycle(cmd)
	id, err := processID()
	if err != nil {
		return StartResult{}, err
	}
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return StartResult{}, ErrProcessManagerShuttingDown
	}
	if _, closed := m.closedAgents[owner]; owner != "" && closed {
		m.mu.Unlock()
		return StartResult{}, ErrAgentResourcesClosed
	}
	m.pruneLocked(time.Now().UTC())
	if err := m.checkStartLimitLocked(workspaceID, owner); err != nil {
		m.mu.Unlock()
		return StartResult{}, err
	}
	if m.pendingStarts == nil {
		m.pendingStarts = make(map[string]*pendingProcessStart)
	}
	pending := &pendingProcessStart{owner: owner, workspace: workspaceID, done: make(chan struct{})}
	m.pendingStarts[id] = pending
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		if current := m.pendingStarts[id]; current == pending {
			delete(m.pendingStarts, id)
			close(pending.done)
		}
		m.mu.Unlock()
	}()
	var releaseNative func()
	nativePending := false
	defer func() {
		if nativePending {
			releaseNative()
		}
	}()
	var isolation AgentProcessIsolation
	if isAgent {
		request := AgentProcessRequest{
			WorkspaceID: workspaceID, WorkspaceRoot: workspaceItem.Path, CWD: cwd, AgentRoot: environment.agentRoot, Identity: identity,
			environmentGrant: environment.nativeGrant,
		}
		if hostMode {
			// Host execution is an explicit operator trust choice, not sandbox isolation.
		} else if native != nil {
			err = validateNativeAgentRequest(processCtx, request, cmd)
			if err == nil {
				err = m.shell.claimNativeAgentRequest(request, native)
			}
			if err == nil {
				releaseNative, err = m.shell.beginNativeWorkerUse(identity)
				if err == nil {
					nativePending = true
				}
			}
			if err == nil {
				isolation, err = m.shell.prepareNativeAgentProcess(ctx, request, cmd, native, true)
			}
		} else {
			isolation, err = sandbox.Prepare(processCtx, request, cmd)
		}
		if err != nil {
			if isolation != nil {
				closeErr := isolation.Close()
				if closeErr != nil && native != nil {
					m.shell.markNativeWorkerUnsafe(identity)
				}
				err = errors.Join(err, closeErr)
			}
			return StartResult{}, errors.Join(ErrAgentProcessIsolationUnavailable, err)
		}
		if isolation == nil && !hostMode {
			return StartResult{}, ErrAgentProcessIsolationUnavailable
		}
	}
	stdoutPipe, stderrPipe, closeWriters, err := openProcessPipes(cmd, isolation != nil)
	if err != nil {
		if isolation != nil {
			closeErr := isolation.Close()
			if closeErr != nil && native != nil {
				m.shell.markNativeWorkerUnsafe(identity)
			}
			err = errors.Join(err, closeErr)
		}
		return StartResult{}, err
	}
	closePipes := func() {
		closeWriters()
		_ = stdoutPipe.Close()
		_ = stderrPipe.Close()
	}
	closeIsolation := func() error {
		if isolation != nil {
			err := isolation.Close()
			if err != nil && native != nil {
				m.shell.markNativeWorkerUnsafe(identity)
			}
			return err
		}
		return nil
	}
	processStarted := false
	abortStart := func() error {
		var stopErr error
		_, remote := isolation.(AgentProcessWaiter)
		if remote || cmd.Process != nil && cmd.ProcessState == nil {
			if isolation != nil {
				stopErr = isolation.Terminate(true)
			} else {
				stopErr = signalCommandTree(cmd, true)
			}
			if stopErr == os.ErrProcessDone {
				stopErr = nil
			}
		}
		closePipes()
		var waitErr error
		if remote && processStarted || cmd.Process != nil && cmd.ProcessState == nil {
			waitErr = waitAgentProcess(cmd, isolation)
			if _, exited := agentProcessExitCode(waitErr); exited {
				waitErr = nil
			}
		}
		closeErr := closeIsolation()
		if native != nil && (stopErr != nil || waitErr != nil || closeErr != nil) {
			m.shell.markNativeWorkerUnsafe(identity)
		}
		return errors.Join(stopErr, waitErr, closeErr)
	}
	metadata := executionMetadata(ctx)
	process := &managedProcess{
		workspace: workspaceID, owner: owner, id: id, tool: "start_process", command: plan.Effective, cwd: cwd,
		startedAt: time.Now().UTC().Format(time.RFC3339Nano), cmd: cmd, isolation: isolation, stdout: &logBuffer{}, stderr: &logBuffer{}, metadata: metadata, done: make(chan struct{}),
	}
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return StartResult{}, errors.Join(ErrProcessManagerShuttingDown, abortStart())
	}
	if _, closed := m.closedAgents[owner]; owner != "" && closed {
		m.mu.Unlock()
		return StartResult{}, errors.Join(ErrAgentResourcesClosed, abortStart())
	}
	m.mu.Unlock()
	// Broker/OS process creation must not hold the process manager lock:
	// cleanup/shutdown fence admission while the pending start is resolved.
	if err = ctx.Err(); err == nil {
		if isolation != nil {
			err = isolation.Start()
		} else {
			err = cmd.Start()
		}
	}
	processStarted = err == nil
	_, remote := isolation.(AgentProcessWaiter)
	if err == nil && cmd.Process == nil && !remote {
		if native != nil {
			m.shell.markNativeWorkerUnsafe(identity)
		}
		err = errors.New("background process launcher returned without a process handle")
	}
	m.mu.Lock()
	if err == nil && m.shuttingDown {
		err = ErrProcessManagerShuttingDown
	}
	if _, closed := m.closedAgents[owner]; err == nil && owner != "" && closed {
		err = ErrAgentResourcesClosed
	}
	if err != nil {
		m.mu.Unlock()
		return StartResult{}, errors.Join(err, abortStart())
	}
	m.mu.Unlock()
	var execution *ExecutionRun
	if m.executions != nil {
		execution, err = m.executions.Begin(ExecutionInput{WorkspaceID: workspaceID, Tool: "start_process", Command: plan.Effective, RequestedCommand: command, EffectiveCommand: plan.Effective, SecurityCommand: plan.Security, CWD: cwd, Shell: providerLanguage(ctx, provider), Source: metadata.Source, CallID: metadata.CallID, SessionHash: metadata.SessionHash, ReceivedByInstanceID: metadata.ReceivedByInstanceID, ExecutedByInstanceID: metadata.ExecutedByInstanceID})
		if err != nil {
			return StartResult{}, errors.Join(fmt.Errorf("persist background execution start: %w", err), abortStart())
		}
		process.mu.Lock()
		process.execution = execution
		process.mu.Unlock()
	}

	m.mu.Lock()
	if m.shuttingDown {
		err = ErrProcessManagerShuttingDown
	} else if _, closed := m.closedAgents[owner]; owner != "" && closed {
		err = ErrAgentResourcesClosed
	}
	if err != nil {
		m.mu.Unlock()
		cleanupErr := abortStart()
		if execution != nil {
			_ = execution.Finish(ExecutionStatusFailed, nil, false)
		}
		return StartResult{}, errors.Join(err, cleanupErr)
	}
	closeWriters()
	m.processes[id] = process
	m.order = append(m.order, id)
	delete(m.pendingStarts, id)
	close(pending.done)
	m.mu.Unlock()
	nativePending = false
	backgroundRunning = true

	var outputWG sync.WaitGroup
	outputWG.Add(2)
	go copyProcessLog(&outputWG, process.stdout, execution, "stdout", stdoutPipe)
	go copyProcessLog(&outputWG, process.stderr, execution, "stderr", stderrPipe)
	go func() {
		defer endBackground()
		var waitErr, isolationErr error
		var outputErr error
		waitErr = waitAgentProcess(cmd, isolation)
		process.mu.Lock()
		process.reaped = true
		process.mu.Unlock()
		if isolation != nil || hostMode {
			process.lifecycleMu.Lock()
			if isolation != nil {
				isolationErr = isolation.Terminate(true)
			} else {
				isolationErr = signalCommandTree(cmd, true)
			}
			if isolationErr == os.ErrProcessDone {
				isolationErr = nil
			}
		}
		outputErr = waitIsolatedProcessOutput(&outputWG, stdoutPipe, stderrPipe)
		if isolation != nil || hostMode {
			if isolation != nil {
				isolationErr = errors.Join(isolationErr, isolation.Close())
			}
			process.lifecycleMu.Unlock()
			if errors.Is(outputErr, ErrNativeOutputReaderStuck) {
				isolationErr = errors.Join(isolationErr, outputErr)
			}
			if isolationErr != nil && native != nil {
				m.shell.markNativeWorkerUnsafe(identity)
			}
		}
		process.mu.Lock()
		process.outputTruncated = outputErr != nil || process.stdout.wasTruncated() || process.stderr.wasTruncated()
		code, certain := agentProcessExitCode(waitErr)
		process.cleanupFailed = isolationErr != nil || remote && !certain
		process.exitCode = &code
		if state := cmd.ProcessState; state != nil {
			if text := signalFromState(state.String()); text != "" {
				process.signal = &text
			}
		}
		process.finishedAt = time.Now().UTC()
		exitCode := cloneInt(process.exitCode)
		signal := cloneString(process.signal)
		terminalIntent := process.terminal
		process.mu.Unlock()
		status, reason := processTerminalStatus(false, signal, exitCode, terminalIntent)
		if isolationErr != nil || remote && !certain || errors.Is(outputErr, ErrNativeOutputReaderStuck) {
			status, reason = ExecutionStatusFailed, BackgroundTerminalFailure
		}
		if remote && !certain && native != nil {
			m.shell.markNativeWorkerUnsafe(identity)
		}
		if execution != nil {
			_ = execution.Finish(status, exitCode, false)
		}
		m.publishTerminal(process, status, reason, exitCode, signal, false)
		if releaseNative != nil {
			releaseNative()
		}
		// CleanupAgentResources uses done as its release barrier.
		endBackground()
		close(process.done)
		m.mu.Lock()
		m.pruneLocked(time.Now().UTC())
		m.mu.Unlock()
	}()

	executionID := ""
	if execution != nil {
		executionID = execution.ID()
	}
	return StartResult{ID: id, ExecutionID: executionID, PID: agentProcessPID(cmd), Command: tracepkg.SanitizeCommand(plan.Effective), CWD: cwd, StartedAt: process.startedAt}, nil
}

func waitIsolatedProcessOutput(wg *sync.WaitGroup, stdout, stderr io.ReadCloser) error {
	defer stdout.Close()
	defer stderr.Close()
	drained := make(chan struct{})
	go func() {
		wg.Wait()
		close(drained)
	}()
	select {
	case <-drained:
		return nil
	case <-time.After(time.Second):
	}
	_ = stdout.Close()
	_ = stderr.Close()
	select {
	case <-drained:
		return ErrNativeOutputTruncated
	case <-time.After(time.Second):
		return ErrNativeOutputReaderStuck
	}
}

func (m *ProcessManager) Status(workspaceID, id string) ([]ProcessInfo, error) {
	return m.statusFor(context.Background(), workspaceID, id, false)
}

func (m *ProcessManager) StatusContext(ctx context.Context, workspaceID, id string) ([]ProcessInfo, error) {
	return m.statusFor(ctx, workspaceID, id, true)
}

func (m *ProcessManager) statusFor(ctx context.Context, workspaceID, id string, scoped bool) ([]ProcessInfo, error) {
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return nil, err
	}
	workspaceID = item.ID
	m.mu.Lock()
	if scoped && m.closedOwnerLocked(ctx) {
		m.mu.Unlock()
		return []ProcessInfo{}, nil
	}
	m.pruneLocked(time.Now().UTC())
	items := make([]*managedProcess, 0, len(m.processes))
	for _, item := range m.processes {
		if m.processWorkspaceMatches(item.workspace, workspaceID) && (!scoped || item.owner == agentKey(ctx)) && (id == "" || item.id == id) {
			items = append(items, item)
		}
	}
	m.mu.Unlock()
	sort.Slice(items, func(i, j int) bool { return items[i].startedAt < items[j].startedAt })
	result := make([]ProcessInfo, 0, len(items))
	for _, item := range items {
		result = append(result, item.info())
	}
	return result, nil
}

func (m *ProcessManager) Output(workspaceID, id string, tailChars int) (OutputResult, error) {
	return m.outputFor(context.Background(), workspaceID, id, tailChars, false)
}

func (m *ProcessManager) OutputContext(ctx context.Context, workspaceID, id string, tailChars int) (OutputResult, error) {
	return m.outputFor(ctx, workspaceID, id, tailChars, true)
}

func (m *ProcessManager) outputFor(ctx context.Context, workspaceID, id string, tailChars int, scoped bool) (OutputResult, error) {
	item, err := m.find(ctx, workspaceID, id, scoped)
	if err != nil {
		return OutputResult{}, err
	}
	if tailChars <= 0 {
		tailChars = 40_000
	}
	if tailChars > 200_000 {
		return OutputResult{}, errors.New("tail_chars must be <= 200000")
	}
	item.mu.Lock()
	running := item.exitCode == nil
	exitCode := cloneInt(item.exitCode)
	signal := cloneString(item.signal)
	truncated := item.outputTruncated
	item.mu.Unlock()
	return OutputResult{
		ID: id, Running: running, ExitCode: exitCode, Signal: signal,
		Stdout: item.stdout.tail(tailChars), Stderr: item.stderr.tail(tailChars),
		OutputTruncated: truncated,
	}, nil
}

func (m *ProcessManager) Stop(workspaceID, id string, force bool) (StopResult, error) {
	return m.stopFor(context.Background(), workspaceID, id, force, false)
}

func (m *ProcessManager) StopContext(ctx context.Context, workspaceID, id string, force bool) (StopResult, error) {
	return m.stopFor(ctx, workspaceID, id, force, true)
}

func (m *ProcessManager) stopFor(ctx context.Context, workspaceID, id string, force, scoped bool) (StopResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return StopResult{}, err
	}
	item, err := m.find(ctx, workspaceID, id, scoped)
	if err != nil {
		return StopResult{}, err
	}
	item.mu.Lock()
	if item.exitCode != nil {
		item.mu.Unlock()
		return StopResult{ID: id, AlreadyExited: true}, nil
	}
	if item.reaped {
		item.mu.Unlock()
		return StopResult{ID: id, AlreadyExited: true}, nil
	}
	if !hasAgentProcessHandle(item.cmd, item.isolation) {
		item.mu.Unlock()
		return StopResult{}, errors.New("process handle is unavailable")
	}
	if item.stopPending == 0 {
		item.stopBaseline = item.terminal
		item.stopAccepted = false
	}
	item.stopPending++
	if item.terminal == "" {
		item.terminal = BackgroundTerminalStopped
	}
	item.mu.Unlock()
	err = ctx.Err()
	if err == nil {
		err = item.terminate(force)
	}
	item.mu.Lock()
	item.stopPending--
	item.stopAccepted = item.stopAccepted || err == nil
	if item.stopPending == 0 && !item.stopAccepted && item.terminal == BackgroundTerminalStopped && item.exitCode == nil && !item.reaped {
		item.terminal = item.stopBaseline
	}
	item.mu.Unlock()
	if err != nil {
		return StopResult{}, err
	}
	return StopResult{ID: id, Force: force}, nil
}

func (m *ProcessManager) Shutdown(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	// Fence admission and wait for OS launches already in progress before
	// snapshotting processes for teardown.
	m.mu.Lock()
	m.shuttingDown = true
	pending := make([]*pendingProcessStart, 0, len(m.pendingStarts))
	for _, item := range m.pendingStarts {
		pending = append(pending, item)
	}
	m.mu.Unlock()
	pendingCtx, cancelPending := context.WithTimeout(ctx, 5*time.Second)
	pendingFinished := waitPendingProcessStarts(pendingCtx, pending)
	pendingErr := pendingCtx.Err()
	cancelPending()
	var shutdownErr error
	if !pendingFinished {
		shutdownErr = fmt.Errorf("native background admission did not finish before shutdown: %w", pendingErr)
	}
	m.mu.Lock()
	items := make([]*managedProcess, 0, len(m.processes))
	for _, item := range m.processes {
		item.mu.Lock()
		running := item.exitCode == nil
		item.mu.Unlock()
		if running {
			items = append(items, item)
		}
	}
	m.mu.Unlock()
	if len(items) == 0 {
		return shutdownErr
	}
	for _, item := range items {
		item.mu.Lock()
		var err error
		running := !item.reaped && item.exitCode == nil
		if running {
			item.terminal = preserveBackgroundTerminalIntent(item.terminal, BackgroundTerminalShutdown)
			item.stopAccepted = true
		}
		item.mu.Unlock()
		if running {
			err = item.terminate(false)
		}
		if err != nil && err != os.ErrProcessDone {
			shutdownErr = errors.Join(shutdownErr, err)
		}
	}
	if waitProcesses(ctx, items) {
		return shutdownErr
	}
	for _, item := range items {
		item.mu.Lock()
		running := item.exitCode == nil && !item.reaped
		var err error
		if running {
			item.stopAccepted = true
			err = item.terminate(true)
		}
		item.mu.Unlock()
		if err != nil && err != os.ErrProcessDone {
			shutdownErr = errors.Join(shutdownErr, err)
		}
	}
	forceCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if !waitProcesses(forceCtx, items) {
		shutdownErr = errors.Join(shutdownErr, errors.New("background processes did not stop"))
	}
	return shutdownErr
}

func processTerminalStatus(timedOut bool, signal *string, exitCode *int, intent BackgroundTerminalReason) (string, BackgroundTerminalReason) {
	if timedOut {
		return ExecutionStatusTimedOut, BackgroundTerminalTimeout
	}
	if intent == BackgroundTerminalStopped || intent == BackgroundTerminalShutdown {
		return ExecutionStatusCancelled, intent
	}
	if signal != nil {
		return ExecutionStatusCancelled, BackgroundTerminalSignal
	}
	if exitCode == nil || *exitCode != 0 {
		return ExecutionStatusFailed, BackgroundTerminalFailure
	}
	return ExecutionStatusSuccess, BackgroundTerminalExit
}

func (m *ProcessManager) publishTerminal(process *managedProcess, status string, reason BackgroundTerminalReason, exitCode *int, signal *string, timedOut bool) {
	if m == nil || process == nil {
		return
	}
	process.mu.Lock()
	event := BackgroundWorkTerminalEvent{
		WorkspaceID:           process.workspace,
		ProcessID:             process.id,
		Tool:                  process.tool,
		SessionHash:           process.metadata.SessionHash,
		CallID:                process.metadata.CallID,
		Status:                status,
		Reason:                reason,
		ExitCode:              cloneInt(exitCode),
		Signal:                cloneString(signal),
		TimedOut:              timedOut,
		OutputTruncated:       process.outputTruncated,
		StartedAt:             process.startedAt,
		FinishedAt:            process.finishedAt.UTC().Format(time.RFC3339Nano),
		SuppressNotifications: process.metadata.SuppressNotifications,
	}
	if process.execution != nil {
		event.ExecutionID = process.execution.ID()
	}
	process.mu.Unlock()
	if m.terminal != nil {
		m.terminal.Publish(cloneBackgroundWorkTerminalEvent(event))
	}
}

func cloneBackgroundWorkTerminalEvent(event BackgroundWorkTerminalEvent) BackgroundWorkTerminalEvent {
	event.ExitCode = cloneInt(event.ExitCode)
	event.Signal = cloneString(event.Signal)
	return event
}

func waitProcesses(ctx context.Context, items []*managedProcess) bool {
	for _, item := range items {
		if item.done == nil {
			continue
		}
		select {
		case <-item.done:
		case <-ctx.Done():
			return false
		}
	}
	return true
}

func waitPendingProcessStarts(ctx context.Context, items []*pendingProcessStart) bool {
	for _, item := range items {
		select {
		case <-item.done:
		case <-ctx.Done():
			return false
		}
	}
	return true
}

func (m *ProcessManager) Clear(workspaceID string) (int, error) {
	return m.clearFor(context.Background(), workspaceID, false)
}

func (m *ProcessManager) ClearContext(ctx context.Context, workspaceID string) (int, error) {
	return m.clearFor(ctx, workspaceID, true)
}

func (m *ProcessManager) clearFor(ctx context.Context, workspaceID string, scoped bool) (int, error) {
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return 0, err
	}
	workspaceID = item.ID
	m.mu.Lock()
	defer m.mu.Unlock()
	if scoped && m.closedOwnerLocked(ctx) {
		return 0, nil
	}
	m.pruneLocked(time.Now().UTC())
	cleared := 0
	for id, item := range m.processes {
		if !m.processWorkspaceMatches(item.workspace, workspaceID) || (scoped && item.owner != agentKey(ctx)) {
			continue
		}
		if item.finishedForRelease() {
			delete(m.processes, id)
			cleared++
		}
	}
	m.compactOrderLocked()
	return cleared, nil
}

func (m *ProcessManager) ClearFinished(workspaceID, id string) error {
	item, err := m.get(workspaceID, id)
	if err != nil {
		return err
	}
	item.mu.Lock()
	cleanupFailed := item.cleanupFailed
	item.mu.Unlock()
	if !item.finishedForRelease() && !cleanupFailed {
		return ErrProcessRunning
	}
	if cleanupFailed {
		return errors.New("process isolation cleanup failed; retained for agent cleanup safety")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if current := m.processes[id]; current != item {
		return fmt.Errorf("unknown process id: %s", id)
	}
	delete(m.processes, id)
	m.compactOrderLocked()
	return nil
}

func (m *ProcessManager) get(workspaceID, id string) (*managedProcess, error) {
	return m.find(context.Background(), workspaceID, id, false)
}

func (m *ProcessManager) closedOwnerLocked(ctx context.Context) bool {
	owner := agentKey(ctx)
	_, closed := m.closedAgents[owner]
	return owner != "" && closed
}

func (m *ProcessManager) find(ctx context.Context, workspaceID, id string, scoped bool) (*managedProcess, error) {
	workspace, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return nil, err
	}
	workspaceID = workspace.ID
	m.mu.Lock()
	if scoped && m.closedOwnerLocked(ctx) {
		m.mu.Unlock()
		return nil, ErrAgentResourcesClosed
	}
	m.pruneLocked(time.Now().UTC())
	item := m.processes[id]
	m.mu.Unlock()
	if item == nil || !m.processWorkspaceMatches(item.workspace, workspaceID) || (scoped && item.owner != agentKey(ctx)) {
		return nil, fmt.Errorf("unknown process id: %s", id)
	}
	return item, nil
}

// CleanupAgentResources fences new starts, force-terminates agent-owned
// background processes, waits for their exit, and forgets ephemeral shell state.
func (m *ProcessManager) CleanupAgentResources(ctx context.Context, identity AgentIdentity) error {
	if m == nil {
		return errors.New("process manager is unavailable")
	}
	key := identity.key()
	if key == "" {
		return errors.New("invalid managed agent identity")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, deadline := ctx.Deadline(); !deadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
	}
	m.mu.Lock()
	if m.closedAgents == nil {
		m.closedAgents = make(map[string]struct{})
	}
	m.closedAgents[key] = struct{}{}
	pending := make([]*pendingProcessStart, 0)
	for _, item := range m.pendingStarts {
		if item.owner == key {
			pending = append(pending, item)
		}
	}
	m.mu.Unlock()
	var cleanupErr error
	if m.shell != nil {
		cleanupErr = errors.Join(cleanupErr, m.shell.fenceAgentResources(identity))
	}
	if !waitPendingProcessStarts(ctx, pending) {
		return errors.Join(cleanupErr, fmt.Errorf("agent native process admissions have not stopped: %w", ctx.Err()))
	}
	m.mu.Lock()
	items := make([]*managedProcess, 0)
	for _, item := range m.processes {
		if item.owner == key {
			items = append(items, item)
		}
	}
	m.mu.Unlock()
	for _, item := range items {
		item.mu.Lock()
		if item.exitCode == nil && !item.reaped && hasAgentProcessHandle(item.cmd, item.isolation) {
			item.terminal = preserveBackgroundTerminalIntent(item.terminal, BackgroundTerminalStopped)
			item.stopAccepted = true
			if err := item.terminate(true); err != nil && err != os.ErrProcessDone {
				cleanupErr = errors.Join(cleanupErr, fmt.Errorf("stop process %s: %w", item.id, err))
			}
		}
		item.mu.Unlock()
	}
	backgroundStopped := waitProcesses(ctx, items)
	if !backgroundStopped {
		cleanupErr = errors.Join(cleanupErr, ctx.Err())
	}
	backgroundClean := backgroundStopped
	if backgroundStopped {
		for _, item := range items {
			item.mu.Lock()
			if item.cleanupFailed || item.exitCode == nil {
				backgroundClean = false
			}
			item.mu.Unlock()
		}
	}
	if backgroundStopped && !backgroundClean {
		cleanupErr = errors.Join(cleanupErr, errors.New("agent background isolation cleanup is incomplete; native private state was retained"))
	}
	var foregroundErr error
	if m.shell != nil {
		foregroundErr = m.shell.waitAgentForeground(ctx, identity)
		cleanupErr = errors.Join(cleanupErr, foregroundErr)
	}
	if backgroundClean && foregroundErr == nil {
		if m.shell != nil {
			cleanupErr = errors.Join(cleanupErr, m.shell.releaseAgentEnvironment(ctx, identity))
		} else {
			cleanupErr = errors.Join(cleanupErr, CleanupAgentShellEnvironment(identity))
		}
	}
	m.mu.Lock()
	for _, item := range items {
		if item.finishedForRelease() {
			delete(m.processes, item.id)
		}
	}
	m.compactOrderLocked()
	m.mu.Unlock()
	return cleanupErr
}

func (m *ProcessManager) processWorkspaceMatches(processWorkspaceID, workspaceID string) bool {
	if processWorkspaceID == workspaceID {
		return true
	}
	if m == nil || m.workspaces == nil {
		return false
	}
	canonical, err := m.workspaces.CanonicalID(processWorkspaceID)
	return err == nil && canonical == workspaceID
}

func (m *ProcessManager) checkStartLimitLocked(workspaceID string, scope ...string) error {
	owner := ""
	if len(scope) > 0 {
		owner = scope[0]
	}
	maxRunning := m.maxRunning
	if maxRunning <= 0 {
		maxRunning = maxRunningProcesses
	}
	maxWorkspace := m.maxWorkspaceRunning
	if maxWorkspace <= 0 {
		maxWorkspace = maxWorkspaceProcesses
	}
	running, workspaceRunning := 0, 0
	for _, item := range m.processes {
		item.mu.Lock()
		active := item.exitCode == nil
		itemWorkspace := item.workspace
		itemOwner := item.owner
		item.mu.Unlock()
		if !active {
			continue
		}
		running++
		if m.processWorkspaceMatches(itemWorkspace, workspaceID) && itemOwner == owner {
			workspaceRunning++
		}
	}
	for _, item := range m.pendingStarts {
		running++
		if m.processWorkspaceMatches(item.workspace, workspaceID) && item.owner == owner {
			workspaceRunning++
		}
	}
	if running >= maxRunning {
		return fmt.Errorf("%w: runtime allows at most %d running processes", ErrProcessLimit, maxRunning)
	}
	if workspaceRunning >= maxWorkspace {
		return fmt.Errorf("%w: shell owner in workspace allows at most %d running processes", ErrProcessLimit, maxWorkspace)
	}
	return nil
}

func (m *ProcessManager) pruneLocked(now time.Time) {
	if m == nil || len(m.order) == 0 {
		return
	}
	retention := m.retention
	if retention <= 0 {
		retention = finishedProcessRetention
	}
	maxFinished := m.maxFinished
	if maxFinished <= 0 {
		maxFinished = maxFinishedProcesses
	}
	finished := 0
	for _, id := range m.order {
		item := m.processes[id]
		if item == nil {
			continue
		}
		item.mu.Lock()
		finishedAt := item.finishedAt
		item.mu.Unlock()
		isFinished := item.finishedForRelease()
		if isFinished && !finishedAt.IsZero() && now.Sub(finishedAt) > retention {
			delete(m.processes, id)
			continue
		}
		if isFinished {
			finished++
		}
	}
	remove := finished - maxFinished
	if remove > 0 {
		for _, id := range m.order {
			if remove == 0 {
				break
			}
			item := m.processes[id]
			if item == nil {
				continue
			}
			if item.finishedForRelease() {
				delete(m.processes, id)
				remove--
			}
		}
	}
	m.compactOrderLocked()
}

func (m *ProcessManager) compactOrderLocked() {
	kept := m.order[:0]
	for _, id := range m.order {
		if m.processes[id] != nil {
			kept = append(kept, id)
		}
	}
	m.order = kept
}

func (p *managedProcess) info() ProcessInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	pid := agentProcessPID(p.cmd)
	return ProcessInfo{
		ID: p.id, ExecutionID: processExecutionID(p.execution), PID: pid, Command: tracepkg.SanitizeCommand(p.command), CWD: p.cwd, StartedAt: p.startedAt,
		Running: p.exitCode == nil, ExitCode: cloneInt(p.exitCode), Signal: cloneString(p.signal), OutputTruncated: p.outputTruncated,
	}
}

func (p *managedProcess) finishedForRelease() bool {
	p.mu.Lock()
	finished := p.exitCode != nil && !p.cleanupFailed
	p.mu.Unlock()
	if !finished {
		return false
	}
	if p.done != nil {
		select {
		case <-p.done:
		default:
			return false
		}
	}
	return true
}

func (p *managedProcess) terminate(force bool) error {
	if remote, ok := p.isolation.(AgentProcessWaiter); !force && ok {
		return remote.Terminate(false)
	}
	p.lifecycleMu.Lock()
	defer p.lifecycleMu.Unlock()
	if p.isolation != nil {
		return p.isolation.Terminate(force)
	}
	return signalCommandTree(p.cmd, force)
}

func openProcessPipes(cmd *exec.Cmd, _ bool) (io.ReadCloser, io.ReadCloser, func(), error) {
	noWriters := func() {}
	stdout, stdoutWriter, err := os.Pipe()
	if err != nil {
		return nil, nil, noWriters, err
	}
	stderr, stderrWriter, err := os.Pipe()
	if err != nil {
		_ = stdout.Close()
		_ = stdoutWriter.Close()
		return nil, nil, noWriters, err
	}
	cmd.Stdout, cmd.Stderr = stdoutWriter, stderrWriter
	closeWriters := func() {
		_ = stdoutWriter.Close()
		_ = stderrWriter.Close()
	}
	return stdout, stderr, closeWriters, nil
}

func copyProcessLog(wg *sync.WaitGroup, target *logBuffer, execution *ExecutionRun, stream string, reader io.Reader) {
	defer wg.Done()
	writers := []io.Writer{target}
	if execution != nil {
		writers = append(writers, execution.Writer(stream))
	}
	_, _ = io.Copy(io.MultiWriter(writers...), reader)
}

func processExecutionID(execution *ExecutionRun) string {
	if execution == nil {
		return ""
	}
	return execution.ID()
}

func (b *logBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.data = append(b.data, data...)
	if len(b.data) > maxProcessLogChars {
		b.truncated = true
		b.data = append([]byte(nil), b.data[len(b.data)-maxProcessLogChars:]...)
	}
	return len(data), nil
}

func (b *logBuffer) snapshot() (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.data), b.truncated
}

func (b *logBuffer) wasTruncated() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

func (b *logBuffer) tail(chars int) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if chars >= len(b.data) {
		return string(b.data)
	}
	return string(b.data[len(b.data)-chars:])
}

func processID() (string, error) {
	return idgen.New("proc", 8)
}

func cloneInt(value *int) *int {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func cloneString(value *string) *string {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func signalFromState(value string) string {
	lower := strings.ToLower(value)
	switch {
	case strings.Contains(lower, "interrupt"):
		return "interrupt"
	case strings.Contains(lower, "killed"):
		return "killed"
	default:
		return ""
	}
}
