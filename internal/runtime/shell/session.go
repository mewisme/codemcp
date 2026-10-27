package shell

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/integrations/rtk"
	statepkg "go.mewis.me/codemcp/internal/state"
	tracepkg "go.mewis.me/codemcp/internal/trace"
	"go.mewis.me/codemcp/internal/workspace"
)

const (
	sessionStateVersion   = 1
	maxHistory            = 50
	defaultCommandTimeout = 120 * time.Second
)

type SessionState struct {
	Version        int      `json:"version"`
	WorkspaceID    string   `json:"workspace_id"`
	CWD            string   `json:"cwd"`
	StartedAt      string   `json:"started_at"`
	UpdatedAt      string   `json:"updated_at"`
	RecentCommands []string `json:"recent_commands"`
}

type Status struct {
	Active         bool             `json:"active"`
	CWD            string           `json:"cwd"`
	StartedAt      string           `json:"started_at"`
	RecentCommands []string         `json:"recent_commands"`
	ExecutionMode  AgentSandboxMode `json:"execution_mode"`
}

type ExecResult struct {
	Command         string `json:"command"`
	CWD             string `json:"cwd"`
	Stdout          string `json:"stdout"`
	Stderr          string `json:"stderr"`
	StdoutTruncated bool   `json:"stdout_truncated"`
	StderrTruncated bool   `json:"stderr_truncated"`
	ExitCode        int    `json:"exit_code"`
	TimedOut        bool   `json:"timed_out"`
}

type Manager struct {
	workspaces        *workspace.Manager
	executions        *ExecutionHub
	mu                sync.Mutex
	sessions          map[string]*session
	closedAgents      map[string]struct{}
	rtk               *rtk.Manager
	resolver          *ProviderResolver
	environmentPolicy *AgentSandboxEnvironmentPolicy
	executionMode     AgentSandboxMode
	workspacePolicies map[string]ShellWorkspacePolicy
	globalShellPath   []string
	globalPathSet     bool
	native            NativeAgentLauncher
	nativeRoots       map[string]*nativeAgentRootClaim
	foreground        map[string]*agentForegroundWork
	background        map[string]*agentBackgroundWork
	timeout           time.Duration
}

type nativeAgentRootClaim struct {
	mu       sync.Mutex
	scope    NativeWorkerRootScope
	launcher NativeAgentLauncher
	active   int
	unsafe   bool
}

type agentForegroundWork struct {
	workspaceID string
	active      int
	done        chan struct{}
}

type agentBackgroundWork struct {
	workspaceID string
	active      int
}

type session struct {
	mu       sync.Mutex
	state    SessionState
	agentKey string
	ctx      context.Context
	cancel   context.CancelFunc
}

var (
	setLocationPattern = regexp.MustCompile(`(?i)^(?:Set-Location|sl)\s+(.+?)(?:\s*;\s*|\s*&&\s*|$)`)
	cdPattern          = regexp.MustCompile(`(?i)^cd(?:\s+(.+?))?(?:\s*;\s*|\s*&&\s*|$)`)
	pushdPattern       = regexp.MustCompile(`(?i)^pushd\s+(.+?)(?:\s*;\s*|\s*&&\s*|$)`)
)

func DefaultStateRoot() string {
	return configformat.RootPath()
}

func NewManager(workspaces *workspace.Manager, root string) *Manager {
	return NewManagerWithExecutions(workspaces, root, NewExecutionHub())
}

func NewManagerWithExecutions(workspaces *workspace.Manager, _ string, executions *ExecutionHub) *Manager {
	if executions == nil {
		executions = NewExecutionHub()
	}
	return &Manager{workspaces: workspaces, executions: executions, sessions: map[string]*session{}, closedAgents: map[string]struct{}{}, resolver: NewProviderResolver(), timeout: defaultCommandTimeout}
}

func (m *Manager) Executions() *ExecutionHub {
	if m == nil {
		return nil
	}
	return m.executions
}

func (m *Manager) SetNativeAgentLauncher(launcher NativeAgentLauncher) error {
	if m == nil {
		return errors.New("shell manager is unavailable")
	}
	if launcher != nil {
		if _, ok := launcher.(nativeAdmissionPreflight); !ok {
			return fmt.Errorf("%w: native launcher must provide an authoritative readiness preflight", ErrNativeAgentLauncherUnavailable)
		}
		if _, ok := launcher.(NativeWorkerRootReleaser); !ok {
			return fmt.Errorf("%w: native launcher must own worker root release", ErrNativeAgentLauncherUnavailable)
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.nativeRoots) != 0 {
		return fmt.Errorf("%w: cannot replace native launcher while worker roots are active", ErrNativeAgentLauncherUnavailable)
	}
	m.native = launcher
	return nil
}

func (m *Manager) nativeAgentLauncher() NativeAgentLauncher {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.native
}

func (m *Manager) claimNativeAgentRoot(identity AgentIdentity, workspaceID, root string, launcher NativeAgentLauncher) error {
	return m.claimNativeAgentScope(NativeWorkerRootScope{WorkspaceID: workspaceID, Root: root, Identity: identity}, launcher)
}

func (m *Manager) claimNativeAgentRequest(request AgentProcessRequest, launcher NativeAgentLauncher) error {
	return m.claimNativeAgentScope(NativeWorkerRootScope{
		WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot,
		Root: request.AgentRoot, Identity: request.Identity,
	}, launcher)
}

func (m *Manager) claimNativeAgentScope(scope NativeWorkerRootScope, launcher NativeAgentLauncher) error {
	identity, workspaceID, root := scope.Identity, scope.WorkspaceID, scope.Root
	key := identity.key()
	if m == nil || key == "" || workspaceID == "" || root == "" || launcher == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, closed := m.closedAgents[key]; closed {
		return ErrAgentResourcesClosed
	}
	if m.nativeRoots == nil {
		m.nativeRoots = make(map[string]*nativeAgentRootClaim)
	}
	if previous := m.nativeRoots[key]; previous != nil {
		if filepath.Clean(previous.scope.Root) != filepath.Clean(root) || previous.scope.WorkspaceID != workspaceID ||
			previous.scope.WorkspaceRoot != "" && scope.WorkspaceRoot != "" && filepath.Clean(previous.scope.WorkspaceRoot) != filepath.Clean(scope.WorkspaceRoot) {
			return fmt.Errorf("%w: native agent workspace or private root changed within the same attempt", ErrNativeAgentLauncherUnavailable)
		}
		return nil
	}
	if err := MarkNativeAgentRoot(identity, root); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	m.nativeRoots[key] = &nativeAgentRootClaim{scope: scope, launcher: launcher}
	return nil
}

func (m *Manager) beginNativeWorkerUse(identity AgentIdentity) (func(), error) {
	key := identity.key()
	if m == nil || key == "" {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	m.mu.Lock()
	claim := m.nativeRoots[key]
	if _, closed := m.closedAgents[key]; closed || claim == nil || claim.unsafe {
		m.mu.Unlock()
		return nil, ErrAgentResourcesClosed
	}
	claim.active++
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		claim.active--
		m.mu.Unlock()
	}, nil
}

func (m *Manager) prepareNativeAgentProcess(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd, launcher NativeAgentLauncher, background bool) (AgentProcessIsolation, error) {
	if m == nil || launcher == nil {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	key := request.Identity.key()
	m.mu.Lock()
	claim := m.nativeRoots[key]
	m.mu.Unlock()
	if claim == nil {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	claim.mu.Lock()
	defer claim.mu.Unlock()
	m.mu.Lock()
	current := m.nativeRoots[key]
	_, closed := m.closedAgents[key]
	unsafe := claim.unsafe
	m.mu.Unlock()
	if current != claim || closed || unsafe {
		return nil, ErrAgentResourcesClosed
	}
	if claim.scope.WorkspaceID != request.WorkspaceID || filepath.Clean(claim.scope.Root) != filepath.Clean(request.AgentRoot) ||
		claim.scope.WorkspaceRoot != "" && filepath.Clean(claim.scope.WorkspaceRoot) != filepath.Clean(request.WorkspaceRoot) {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if background {
		return launcher.PrepareBackground(ctx, request, cmd)
	}
	return launcher.PrepareForeground(ctx, request, cmd)
}

func (m *Manager) markNativeWorkerUnsafe(identity AgentIdentity) {
	if m == nil {
		return
	}
	m.mu.Lock()
	if claim := m.nativeRoots[identity.key()]; claim != nil {
		claim.unsafe = true
	}
	m.mu.Unlock()
}

func (m *Manager) releaseAgentEnvironment(ctx context.Context, identity AgentIdentity) error {
	if m == nil {
		return CleanupAgentShellEnvironment(identity)
	}
	key := identity.key()
	m.mu.Lock()
	claim := m.nativeRoots[key]
	if work := m.background[key]; work != nil && work.active > 0 {
		m.mu.Unlock()
		return fmt.Errorf("%w: managed background process is still active", ErrNativeAgentLauncherUnavailable)
	}
	m.mu.Unlock()
	if claim == nil {
		return CleanupAgentShellEnvironment(identity)
	}
	claim.mu.Lock()
	defer claim.mu.Unlock()
	m.mu.Lock()
	current := m.nativeRoots[key]
	_, fenced := m.closedAgents[key]
	active := claim.active
	unsafe := claim.unsafe
	foregroundActive := false
	if foreground := m.foreground[key]; foreground != nil {
		foregroundActive = foreground.active != 0
	}
	m.mu.Unlock()
	if current != claim {
		return nil
	}
	if !fenced || active != 0 || unsafe || foregroundActive {
		return fmt.Errorf("%w: native worker state still has live, unsafe, or unfenced activity", ErrNativeAgentLauncherUnavailable)
	}
	if ctx == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if caller, managed := AgentIdentityFromContext(ctx); managed && caller != claim.scope.Identity {
		return fmt.Errorf("%w: cleanup identity differs from the claimed worker", ErrNativeAgentLauncherUnavailable)
	}
	ctx = WithAgentIdentity(ctx, claim.scope.Identity)
	if discarded, err := discardNativeEnvironmentReservation(ctx, claim.scope); err != nil {
		return err
	} else if discarded {
		if err := ConfirmReleasedNativeAgentRoot(identity, claim.scope.Root); err != nil {
			return err
		}
		m.mu.Lock()
		delete(m.nativeRoots, key)
		m.mu.Unlock()
		return nil
	}
	var releaseErr error
	if releaser, ok := claim.launcher.(NativeWorkerRootScopeReleaser); ok {
		releaseErr = releaser.ReleaseNativeWorkerRootScope(ctx, claim.scope)
	} else if releaser, ok := claim.launcher.(NativeWorkerRootReleaser); ok {
		releaseErr = releaser.ReleaseNativeWorkerRoot(ctx, identity, claim.scope.Root)
	} else {
		return fmt.Errorf("%w: native worker root cannot be released without the protected broker", ErrNativeAgentLauncherUnavailable)
	}
	if releaseErr != nil {
		return fmt.Errorf("release native worker root through protected broker: %w", releaseErr)
	}
	if err := ConfirmReleasedNativeAgentRoot(identity, claim.scope.Root); err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.nativeRoots, key)
	m.mu.Unlock()
	return nil
}

func (m *Manager) Status(workspaceID string) (Status, error) {
	return m.StatusContext(context.Background(), workspaceID)
}

func (m *Manager) StatusContext(ctx context.Context, workspaceID string) (Status, error) {
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return Status{}, err
	}
	workspaceID = item.ID
	current, err := m.sessionFor(ctx, workspaceID, item.Path)
	if err != nil {
		return Status{}, err
	}
	current.mu.Lock()
	status := statusFromState(current.state)
	current.mu.Unlock()
	status.ExecutionMode = m.workspacePolicySnapshot(workspaceID).Mode
	return status, nil
}

func (m *Manager) Reset(workspaceID, path string) (Status, error) {
	return m.ResetContext(context.Background(), workspaceID, path)
}

func (m *Manager) ResetContext(ctx context.Context, workspaceID, path string) (Status, error) {
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return Status{}, err
	}
	workspaceID = item.ID
	target := item.Path
	if strings.TrimSpace(path) != "" {
		target, err = m.workspaces.ResolvePath(workspaceID, item.Path, path, true)
		if err != nil {
			return Status{}, err
		}
		info, err := os.Stat(target)
		if err != nil {
			return Status{}, err
		}
		if !info.IsDir() {
			return Status{}, fmt.Errorf("shell reset path is not a directory: %s", target)
		}
	}
	current, err := m.sessionFor(ctx, workspaceID, item.Path)
	if err != nil {
		return Status{}, err
	}
	current.mu.Lock()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	current.state = SessionState{Version: sessionStateVersion, WorkspaceID: workspaceID, CWD: target, StartedAt: now, UpdatedAt: now, RecentCommands: []string{}}
	if err := m.saveSession(current); err != nil {
		current.mu.Unlock()
		return Status{}, err
	}
	status := statusFromState(current.state)
	current.mu.Unlock()
	status.ExecutionMode = m.workspacePolicySnapshot(workspaceID).Mode
	return status, nil
}

func (m *Manager) Exec(ctx context.Context, workspaceID, command string) (ExecResult, error) {
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return ExecResult{}, err
	}
	workspaceID = item.ID
	current, err := m.sessionFor(ctx, workspaceID, item.Path)
	if err != nil {
		return ExecResult{}, err
	}
	finish, err := m.beginAgentForeground(ctx, workspaceID)
	if err != nil {
		return ExecResult{}, err
	}
	defer finish()
	current.mu.Lock()
	baseCWD, err := m.resolveDirectory(workspaceID, item.Path, current.state.CWD)
	current.mu.Unlock()
	if err != nil {
		return ExecResult{}, err
	}
	cwd, effective, err := m.applyCWDDirectives(workspaceID, baseCWD, command)
	if err != nil {
		return ExecResult{}, err
	}
	provider := Provider{}
	if strings.TrimSpace(effective) == "" {
		provider, err = m.resolveSessionProvider(ctx, workspaceID)
		if err != nil {
			return ExecResult{}, err
		}
		effective = pwdCommandForProvider(provider)
	}
	requestedEffective := effective
	plan, err := m.prepareCommand(ctx, requestedEffective)
	if err != nil {
		return ExecResult{}, err
	}
	if err := m.workspaces.ValidateShellCommandContext(ctx, workspaceID, cwd, plan.Security); err != nil {
		return ExecResult{}, err
	}
	if strings.TrimSpace(provider.Executable) == "" {
		provider, err = m.resolveSessionProvider(ctx, workspaceID)
		if err != nil {
			return ExecResult{}, err
		}
	}
	metadata := executionMetadata(ctx)
	source := metadata.Source
	if source == "" {
		source = executionSource(ctx)
	}
	run, err := m.executions.Begin(ExecutionInput{
		WorkspaceID: workspaceID, Tool: "run_command", Command: plan.Effective, RequestedCommand: command, EffectiveCommand: plan.Effective, SecurityCommand: plan.Security, CWD: cwd, Shell: providerLanguage(ctx, provider), Source: source,
		CallID: metadata.CallID, SessionHash: metadata.SessionHash, ReceivedByInstanceID: metadata.ReceivedByInstanceID, ExecutedByInstanceID: metadata.ExecutedByInstanceID,
	})
	if err != nil {
		return ExecResult{}, fmt.Errorf("persist execution start: %w", err)
	}
	current.mu.Lock()
	if cwd != baseCWD {
		current.state.CWD = cwd
	}
	current.state.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	current.state.RecentCommands = append(current.state.RecentCommands, tracepkg.SanitizeCommand(requestedEffective))
	if len(current.state.RecentCommands) > maxHistory {
		current.state.RecentCommands = append([]string(nil), current.state.RecentCommands[len(current.state.RecentCommands)-maxHistory:]...)
	}
	saveErr := m.saveSession(current)
	current.mu.Unlock()
	runCtx := ctx
	stop := func() {}
	if current.ctx != nil {
		var cancel context.CancelFunc
		runCtx, cancel = context.WithCancel(ctx)
		stopAfter := context.AfterFunc(current.ctx, cancel)
		stop = func() { stopAfter(); cancel() }
	}
	defer stop()
	result, err := m.runOnce(runCtx, plan.Effective, cwd, item.Path, item.ID, m.timeout, run, provider, mergeExecutablePath(provider.Path, commandSearchPath(plan, nil)), m.nativeAgentLauncher())
	if saveErr != nil && err == nil {
		return ExecResult{}, saveErr
	}
	return result, err
}

func (m *Manager) beginAgentForeground(ctx context.Context, workspaceID string) (func(), error) {
	identity, agent := AgentIdentityFromContext(ctx)
	if !agent {
		return func() {}, nil
	}
	key := identity.key()
	if key == "" {
		return nil, errors.New("invalid managed agent identity")
	}
	m.mu.Lock()
	if _, closed := m.closedAgents[key]; closed {
		m.mu.Unlock()
		return nil, ErrAgentResourcesClosed
	}
	if m.foreground == nil {
		m.foreground = make(map[string]*agentForegroundWork)
	}
	work := m.foreground[key]
	if background := m.background[key]; background != nil && background.active > 0 && background.workspaceID != workspaceID {
		m.mu.Unlock()
		return nil, errors.New("managed agent has active background work in another workspace")
	}
	if work != nil && work.active != 0 && work.workspaceID != workspaceID {
		m.mu.Unlock()
		return nil, errors.New("managed agent has active foreground work in another workspace")
	}
	if work == nil || work.active == 0 {
		work = &agentForegroundWork{workspaceID: workspaceID, done: make(chan struct{})}
		m.foreground[key] = work
	}
	work.active++
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		work.active--
		if work.active == 0 {
			close(work.done)
			if m.foreground[key] == work {
				delete(m.foreground, key)
			}
		}
		m.mu.Unlock()
	}, nil
}

func (m *Manager) beginAgentBackground(ctx context.Context, workspaceID string) (func(), error) {
	identity, managed := AgentIdentityFromContext(ctx)
	if !managed {
		return func() {}, nil
	}
	key := identity.key()
	if key == "" {
		return nil, errors.New("invalid managed agent identity")
	}
	m.mu.Lock()
	if _, closed := m.closedAgents[key]; closed {
		m.mu.Unlock()
		return nil, ErrAgentResourcesClosed
	}
	if m.background == nil {
		m.background = make(map[string]*agentBackgroundWork)
	}
	work := m.background[key]
	if foreground := m.foreground[key]; foreground != nil && foreground.active > 0 && foreground.workspaceID != workspaceID {
		m.mu.Unlock()
		return nil, errors.New("managed agent has active foreground work in another workspace")
	}
	if work != nil && work.active > 0 && work.workspaceID != workspaceID {
		m.mu.Unlock()
		return nil, errors.New("managed agent has active background work in another workspace")
	}
	if work == nil {
		work = &agentBackgroundWork{workspaceID: workspaceID}
		m.background[key] = work
	}
	work.active++
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		work.active--
		if work.active == 0 && m.background[key] == work {
			delete(m.background, key)
		}
		m.mu.Unlock()
	}, nil
}

func (m *Manager) waitAgentForeground(ctx context.Context, identity AgentIdentity) error {
	if m == nil {
		return nil
	}
	key := identity.key()
	if key == "" {
		return errors.New("invalid managed agent identity")
	}
	m.mu.Lock()
	work := m.foreground[key]
	m.mu.Unlock()
	if work == nil {
		return nil
	}
	select {
	case <-work.done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("agent foreground commands have not stopped: %w", ctx.Err())
	}
}

func (m *Manager) ValidateBackgroundCommand(ctx context.Context, workspaceID, command string) (string, error) {
	cwd, _, err := m.prepareBackgroundCommand(ctx, workspaceID, command)
	return cwd, err
}

func (m *Manager) PreviewCommand(ctx context.Context, workspaceID, command string, background bool) (CommandPreview, error) {
	if background {
		cwd, plan, err := m.prepareBackgroundCommand(ctx, workspaceID, command)
		if err != nil {
			return CommandPreview{}, err
		}
		return CommandPreview{Requested: plan.Requested, Effective: plan.Effective, Security: plan.Security, CWD: cwd}, nil
	}
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return CommandPreview{}, err
	}
	workspaceID = item.ID
	current, err := m.sessionFor(ctx, workspaceID, item.Path)
	if err != nil {
		return CommandPreview{}, err
	}
	current.mu.Lock()
	defer current.mu.Unlock()
	baseCWD, err := m.resolveDirectory(workspaceID, item.Path, current.state.CWD)
	if err != nil {
		return CommandPreview{}, err
	}
	cwd, effective, err := m.applyCWDDirectives(workspaceID, baseCWD, command)
	if err != nil {
		return CommandPreview{}, err
	}
	if strings.TrimSpace(effective) == "" {
		provider, providerErr := m.resolveSessionProvider(ctx, workspaceID)
		if providerErr != nil {
			return CommandPreview{}, providerErr
		}
		effective = pwdCommandForProvider(provider)
	}
	plan, err := m.prepareCommand(ctx, effective)
	if err != nil {
		return CommandPreview{}, err
	}
	if err := m.workspaces.ValidateShellCommandContext(ctx, workspaceID, cwd, plan.Security); err != nil {
		return CommandPreview{}, err
	}
	return CommandPreview{Requested: plan.Requested, Effective: plan.Effective, Security: plan.Security, CWD: cwd}, nil
}

func (m *Manager) prepareBackgroundCommand(ctx context.Context, workspaceID, command string) (string, commandPlan, error) {
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return "", commandPlan{}, err
	}
	workspaceID = item.ID
	current, err := m.sessionFor(ctx, workspaceID, item.Path)
	if err != nil {
		return "", commandPlan{}, err
	}
	current.mu.Lock()
	defer current.mu.Unlock()

	cwd, err := m.resolveDirectory(workspaceID, item.Path, current.state.CWD)
	if err != nil {
		return "", commandPlan{}, err
	}
	current.state.CWD = cwd
	effectiveCWD, effective, err := m.applyCWDDirectives(workspaceID, cwd, command)
	if err != nil {
		return "", commandPlan{}, err
	}
	if strings.TrimSpace(effective) != strings.TrimSpace(command) || filepath.Clean(effectiveCWD) != filepath.Clean(cwd) {
		return "", commandPlan{}, errors.New("background process command must not contain cwd-changing directives; change the shell cwd first")
	}
	plan, err := m.prepareCommand(ctx, effective)
	if err != nil {
		return "", commandPlan{}, err
	}
	if err := m.workspaces.ValidateShellCommandContext(ctx, workspaceID, cwd, plan.Security); err != nil {
		return "", commandPlan{}, err
	}
	return cwd, plan, nil
}

func (m *Manager) sessionFor(ctx context.Context, workspaceID, workspaceRoot string) (*session, error) {
	owner := agentKey(ctx)
	key := workspaceID
	if owner != "" {
		key = workspaceID + ":" + owner
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, closed := m.closedAgents[owner]; owner != "" && closed {
		return nil, ErrAgentResourcesClosed
	}
	if existing := m.sessions[key]; existing != nil {
		return existing, nil
	}
	var state SessionState
	if owner == "" {
		var err error
		state, err = m.load(workspaceID, workspaceRoot)
		if err != nil {
			return nil, err
		}
	} else {
		now := time.Now().UTC().Format(time.RFC3339Nano)
		state = SessionState{Version: sessionStateVersion, WorkspaceID: workspaceID, CWD: workspaceRoot, StartedAt: now, UpdatedAt: now, RecentCommands: []string{}}
	}
	value := &session{state: state, agentKey: owner}
	if owner != "" {
		value.ctx, value.cancel = context.WithCancel(context.Background())
	}
	m.sessions[key] = value
	return value, nil
}

func (m *Manager) saveSession(value *session) error {
	if value.agentKey != "" {
		return nil
	}
	return m.save(value.state)
}

// CleanupAgentResources fences further use and discards all ephemeral shell
// sessions for this agent attempt, cancelling commands already running.
func (m *Manager) CleanupAgentResources(identity AgentIdentity) error {
	if err := m.fenceAgentResources(identity); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := m.waitAgentForeground(ctx, identity); err != nil {
		return err
	}
	return m.releaseAgentEnvironment(ctx, identity)
}

func (m *Manager) fenceAgentResources(identity AgentIdentity) error {
	key := identity.key()
	if key == "" {
		return errors.New("invalid managed agent identity")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closedAgents == nil {
		m.closedAgents = make(map[string]struct{})
	}
	m.closedAgents[key] = struct{}{}
	if err := fenceAgentEnvironmentRoot(identity); err != nil {
		return err
	}
	for name, current := range m.sessions {
		if current.agentKey == key {
			if current.cancel != nil {
				current.cancel()
			}
			delete(m.sessions, name)
		}
	}
	return nil
}

func (m *Manager) load(workspaceID, workspaceRoot string) (SessionState, error) {
	path, pathErr := m.statePath(workspaceID)
	if pathErr != nil {
		return SessionState{}, pathErr
	}
	data, err := os.ReadFile(path)
	if err == nil {
		var state SessionState
		if json.Unmarshal(data, &state) == nil && (state.Version == 0 || state.Version == sessionStateVersion) && state.WorkspaceID == workspaceID && strings.TrimSpace(state.CWD) != "" {
			legacy := state.Version == 0
			state.Version = sessionStateVersion
			resolved, resolveErr := m.resolveDirectory(workspaceID, workspaceRoot, state.CWD)
			if resolveErr == nil {
				state.CWD = resolved
				if state.RecentCommands == nil {
					state.RecentCommands = []string{}
				}
				if len(state.RecentCommands) > maxHistory {
					state.RecentCommands = append([]string(nil), state.RecentCommands[len(state.RecentCommands)-maxHistory:]...)
				}
				if legacy {
					if err := m.save(state); err != nil {
						return SessionState{}, err
					}
				}
				return state, nil
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return SessionState{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	state := SessionState{Version: sessionStateVersion, WorkspaceID: workspaceID, CWD: workspaceRoot, StartedAt: now, UpdatedAt: now, RecentCommands: []string{}}
	if err := m.save(state); err != nil {
		return SessionState{}, err
	}
	return state, nil
}

func (m *Manager) save(state SessionState) error {
	path, err := m.statePath(state.WorkspaceID)
	if err != nil {
		return err
	}
	state.Version = sessionStateVersion
	return statepkg.WriteJSONAtomic(path, state, 0600)
}

func (m *Manager) statePath(workspaceID string) (string, error) {
	local, err := m.workspaces.LocalState(workspaceID)
	if err != nil {
		return "", err
	}
	return local.StatePath("shell.json")
}

func (m *Manager) resolveDirectory(workspaceID, workspaceRoot, input string) (string, error) {
	resolved, err := m.workspaces.ResolvePath(workspaceID, workspaceRoot, input, true)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", fmt.Errorf("shell cwd is not a directory: %s", resolved)
	}
	return resolved, nil
}

func (m *Manager) applyCWDDirectives(workspaceID, currentCWD, command string) (string, string, error) {
	cwd := currentCWD
	rest := strings.TrimSpace(command)
	for i := 0; i < 8; i++ {
		var target string
		var matched string
		switch {
		case setLocationPattern.MatchString(rest):
			match := setLocationPattern.FindStringSubmatch(rest)
			target = match[1]
			matched = match[0]
		case cdPattern.MatchString(rest):
			match := cdPattern.FindStringSubmatch(rest)
			if len(match) > 1 {
				target = match[1]
			}
			matched = match[0]
		case pushdPattern.MatchString(rest):
			match := pushdPattern.FindStringSubmatch(rest)
			target = match[1]
			matched = match[0]
		default:
			return cwd, rest, nil
		}
		target = stripQuotes(target)
		if target != "" && target != "-" && target != "~" {
			resolved, err := m.workspaces.ResolvePath(workspaceID, cwd, target, true)
			if err != nil {
				return "", "", err
			}
			info, err := os.Stat(resolved)
			if err != nil {
				return "", "", err
			}
			if !info.IsDir() {
				return "", "", fmt.Errorf("cwd target is not a directory: %s", resolved)
			}
			cwd = resolved
		}
		rest = strings.TrimSpace(strings.TrimPrefix(rest, matched))
	}
	return cwd, rest, nil
}

func statusFromState(state SessionState) Status {
	recent := append([]string(nil), state.RecentCommands...)
	for index := range recent {
		recent[index] = tracepkg.SanitizeCommand(recent[index])
	}
	if len(recent) > 10 {
		recent = recent[len(recent)-10:]
	}
	return Status{Active: true, CWD: state.CWD, StartedAt: state.StartedAt, RecentCommands: recent}
}

func (m *Manager) runOnce(ctx context.Context, command, cwd, workspaceRoot, workspaceID string, timeout time.Duration, execution *ExecutionRun, provider Provider, shellPath []string, native NativeAgentLauncher) (ExecResult, error) {
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd, err := commandForProvider(runCtx, command, provider)
	if err != nil {
		return ExecResult{}, errors.Join(err, execution.Finish(ExecutionStatusFailed, nil, false))
	}
	cmd.Dir = cwd
	policy := m.workspacePolicySnapshot(workspaceID)
	if policy.Path == nil {
		policy.Path = m.workspaces.ShellPath()
	}
	environmentCtx := ctx
	if identity, managed := AgentIdentityFromContext(ctx); managed && policy.Mode != AgentSandboxModeHost && native != nil {
		if err := checkNativeAdmissionPreflight(runCtx, native); err != nil {
			return ExecResult{}, errors.Join(err, execution.Finish(ExecutionStatusFailed, nil, false))
		}
		if err := reserveNativeEnvironmentRoot(runCtx, NativeWorkerRootScope{WorkspaceID: workspaceID, WorkspaceRoot: workspaceRoot, Identity: identity}, native); err != nil {
			return ExecResult{}, errors.Join(err, execution.Finish(ExecutionStatusFailed, nil, false))
		}
		environmentCtx = withNativeReservationEnvironment(ctx, native)
	}
	environment, envErr := policy.environmentForCommand(environmentCtx, mergeExecutablePath(shellPath, policy.Path))
	if envErr != nil {
		return ExecResult{}, errors.Join(envErr, execution.Finish(ExecutionStatusFailed, nil, false))
	}
	cmd.Env = environment.values
	var nativeProcess AgentProcessIsolation
	hostMode := false
	if identity, managed := AgentIdentityFromContext(ctx); managed {
		hostMode = policy.Mode == AgentSandboxModeHost
		if hostMode {
			native = nil
			appendHostToolchainEnvironment(environment.agentRoot, cmd)
		}
		var cleanup func()
		request := AgentProcessRequest{
			WorkspaceID: workspaceID, WorkspaceRoot: workspaceRoot, CWD: cwd, AgentRoot: environment.agentRoot, Identity: identity,
			environmentGrant: environment.nativeGrant,
		}
		if hostMode {
			// Explicit operator-selected host execution is not an isolation boundary.
		} else if native != nil {
			err = validateNativeAgentRequest(runCtx, request, cmd)
			if err == nil {
				err = m.claimNativeAgentRequest(request, native)
			}
			if err == nil {
				nativeProcess, err = m.prepareNativeAgentProcess(runCtx, request, cmd, native, false)
			}
			if err == nil && nativeProcess == nil {
				err = ErrNativeAgentLauncherUnavailable
			}
		} else {
			cmd, cleanup, err = PrepareRestrictedAgentCommand(runCtx, request, cmd)
		}
		if err != nil {
			if nativeProcess != nil {
				if closeErr := nativeProcess.Close(); closeErr != nil {
					m.markNativeWorkerUnsafe(identity)
					err = errors.Join(err, closeErr)
				}
			}
			if cleanup != nil {
				cleanup()
			}
			return ExecResult{}, errors.Join(err, execution.Finish(ExecutionStatusFailed, nil, false))
		}
		if cleanup != nil {
			defer cleanup()
		}
	}
	configureCommandLifecycle(cmd)
	stdout, stderr := &logBuffer{}, &logBuffer{}
	cmd.Stdout = io.MultiWriter(stdout, execution.Writer("stdout"))
	cmd.Stderr = io.MultiWriter(stderr, execution.Writer("stderr"))
	var nativeOutputTruncated bool
	if nativeProcess != nil {
		var cleanupErr error
		err, nativeOutputTruncated, cleanupErr = runNativeForegroundCommand(cmd, nativeProcess)
		if cleanupErr != nil {
			if identity, managed := AgentIdentityFromContext(ctx); managed {
				m.markNativeWorkerUnsafe(identity)
			}
			return ExecResult{}, errors.Join(err, cleanupErr, execution.Finish(ExecutionStatusFailed, nil, false))
		}
	} else if hostMode {
		var cleanupErr error
		err, nativeOutputTruncated, cleanupErr = runHostForegroundCommand(cmd)
		if cleanupErr != nil {
			return ExecResult{}, errors.Join(err, cleanupErr, execution.Finish(ExecutionStatusFailed, nil, false))
		}
	} else {
		err = cmd.Run()
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ExecResult{}, errors.Join(ctxErr, execution.Finish(ExecutionStatusCancelled, nil, false))
	}
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return ExecResult{}, errors.Join(fmt.Errorf("command timed out after %s", timeout), execution.Finish(ExecutionStatusTimedOut, nil, true))
	}
	exitCode := 0
	if err != nil {
		var exited bool
		exitCode, exited = agentProcessExitCode(err)
		if !exited {
			return ExecResult{}, errors.Join(err, execution.Finish(ExecutionStatusFailed, nil, false))
		}
	}
	status := ExecutionStatusSuccess
	if exitCode != 0 {
		status = ExecutionStatusFailed
	}
	finishErr := execution.Finish(status, &exitCode, false)
	stdoutText, stdoutTruncated := stdout.snapshot()
	stderrText, stderrTruncated := stderr.snapshot()
	result := ExecResult{Command: tracepkg.SanitizeCommand(command), CWD: cwd, Stdout: strings.TrimSpace(stdoutText), Stderr: strings.TrimSpace(stderrText), StdoutTruncated: stdoutTruncated || nativeOutputTruncated, StderrTruncated: stderrTruncated || nativeOutputTruncated, ExitCode: exitCode, TimedOut: false}
	if finishErr != nil {
		return result, finishErr
	}
	return result, nil
}

// Host mode retains process-group cleanup without claiming an OS sandbox.
// Explicit pipes let us reap the shell leader before its descendants finish
// writing, then terminate the group before draining the remaining output.
func runHostForegroundCommand(cmd *exec.Cmd) (error, bool, error) {
	stdoutWriter, stderrWriter := cmd.Stdout, cmd.Stderr
	stdoutPipe, stderrPipe, closeWriters, err := openProcessPipes(cmd, false)
	if err != nil {
		return err, false, nil
	}
	if err := cmd.Start(); err != nil {
		closeWriters()
		_ = stdoutPipe.Close()
		_ = stderrPipe.Close()
		return err, false, nil
	}
	closeWriters()
	var outputWG sync.WaitGroup
	outputWG.Add(2)
	go func() {
		defer outputWG.Done()
		_, _ = io.Copy(stdoutWriter, stdoutPipe)
	}()
	go func() {
		defer outputWG.Done()
		_, _ = io.Copy(stderrWriter, stderrPipe)
	}()
	waitErr := cmd.Wait()
	stopErr := signalCommandTree(cmd, true)
	if errors.Is(stopErr, os.ErrProcessDone) {
		stopErr = nil
	}
	outputErr := waitIsolatedProcessOutput(&outputWG, stdoutPipe, stderrPipe)
	if errors.Is(outputErr, ErrNativeOutputReaderStuck) {
		stopErr = errors.Join(stopErr, outputErr)
	}
	return waitErr, outputErr != nil, stopErr
}

func runNativeForegroundCommand(cmd *exec.Cmd, process AgentProcessIsolation) (error, bool, error) {
	if process == nil || cmd == nil {
		return ErrNativeAgentLauncherUnavailable, false, nil
	}
	if waiter, ok := process.(AgentProcessWaiter); ok {
		return runIsolatedForegroundCommand(cmd, waiter)
	}
	if err := process.Start(); err != nil {
		var stopErr error
		if cmd.ProcessState == nil {
			stopErr = process.Terminate(true)
			if errors.Is(stopErr, os.ErrProcessDone) {
				stopErr = nil
			}
			if cmd.Process != nil && stopErr == nil {
				_ = cmd.Wait()
			}
		}
		return err, false, errors.Join(stopErr, process.Close())
	}
	result := cmd.Wait()
	outputTruncated := errors.Is(result, exec.ErrWaitDelay)
	if outputTruncated {
		result = nil
	}
	stopErr := process.Terminate(true)
	if errors.Is(stopErr, os.ErrProcessDone) {
		stopErr = nil
	}
	return result, outputTruncated, errors.Join(stopErr, process.Close())
}

func commandForProvider(ctx context.Context, command string, provider Provider) (*exec.Cmd, error) {
	if granted, ok := controlguard.ApprovalFromContext(ctx); ok {
		if strings.TrimSpace(command) != strings.TrimSpace(granted.Invocation.Command) {
			return nil, errors.New("approved control-plane command does not match shell invocation")
		}
		executable, err := os.Executable()
		if err != nil {
			return nil, fmt.Errorf("resolve approved control-plane executable: %w", err)
		}
		return exec.CommandContext(ctx, executable, granted.Invocation.Args...), nil
	}
	if strings.TrimSpace(provider.Executable) == "" {
		return nil, &ShellUnavailableError{GOOS: runtime.GOOS}
	}
	switch provider.Kind {
	case ProviderGitBash:
		return exec.CommandContext(ctx, provider.Executable, "--noprofile", "--norc", "-c", command), nil
	case ProviderPowerShell7:
		return exec.CommandContext(ctx, provider.Executable, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command), nil
	case ProviderWindowsPowerShell:
		return exec.CommandContext(ctx, provider.Executable, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", transpileCompoundOperators(command)), nil
	default:
		return exec.CommandContext(ctx, provider.Executable, "-c", command), nil
	}
}

func providerLanguage(ctx context.Context, provider Provider) string {
	if _, ok := controlguard.ApprovalFromContext(ctx); ok {
		return ""
	}
	return provider.Language
}

func (m *Manager) resolveSessionProvider(ctx context.Context, workspaceID string) (Provider, error) {
	if _, ok := controlguard.ApprovalFromContext(ctx); ok {
		return Provider{}, nil
	}
	if m == nil || m.resolver == nil {
		return Provider{}, errors.New("shell provider resolver is unavailable")
	}
	policy := m.workspacePolicySnapshot(workspaceID)
	if policy.Path == nil {
		policy.Path = m.workspaces.ShellPath()
	}
	return m.resolver.Resolve(policy.Path)
}

func shellMarkdownLanguage(shell string) string {
	base := strings.ToLower(filepath.Base(strings.TrimSpace(shell)))
	switch base {
	case "bash", "bash.exe":
		return "bash"
	case "zsh", "zsh.exe":
		return "zsh"
	case "fish", "fish.exe":
		return "fish"
	case "sh", "sh.exe", "dash", "dash.exe", "ash", "ash.exe":
		return "sh"
	case "pwsh", "pwsh.exe", "powershell", "powershell.exe":
		return "powershell"
	case "cmd", "cmd.exe":
		return "batch"
	default:
		return "shell"
	}
}

func transpileCompoundOperators(command string) string {
	if !strings.Contains(command, "&&") && !strings.Contains(command, "||") {
		return command
	}
	type token struct {
		kind  string
		value string
	}
	tokens := make([]token, 0)
	var current strings.Builder
	inSingle := false
	inDouble := false
	for i := 0; i < len(command); {
		char := command[i]
		if char == '\'' && !inDouble {
			inSingle = !inSingle
			current.WriteByte(char)
			i++
			continue
		}
		if char == '"' && !inSingle {
			inDouble = !inDouble
			current.WriteByte(char)
			i++
			continue
		}
		if !inSingle && !inDouble && i+1 < len(command) {
			op := command[i : i+2]
			if op == "&&" || op == "||" {
				if text := strings.TrimSpace(current.String()); text != "" {
					tokens = append(tokens, token{kind: "text", value: text})
				}
				tokens = append(tokens, token{kind: op, value: op})
				current.Reset()
				i += 2
				continue
			}
		}
		current.WriteByte(char)
		i++
	}
	if text := strings.TrimSpace(current.String()); text != "" {
		tokens = append(tokens, token{kind: "text", value: text})
	}
	if len(tokens) <= 1 {
		return command
	}
	result := tokens[0].value + "; $__chatgptMcpSuccess = $?"
	for i := 1; i+1 < len(tokens); i += 2 {
		next := tokens[i+1].value
		if tokens[i].kind == "&&" {
			result += "; if ($__chatgptMcpSuccess) { " + next + "; $__chatgptMcpSuccess = $? }"
		} else {
			result += "; if (-not $__chatgptMcpSuccess) { " + next + "; $__chatgptMcpSuccess = $? }"
		}
	}
	return result
}

func stripQuotes(value string) string {
	return strings.Trim(strings.TrimSpace(value), `"'`)
}

func pwdCommandForProvider(provider Provider) string {
	if provider.Language == "powershell" {
		return "(Get-Location).Path"
	}
	return "pwd"
}
