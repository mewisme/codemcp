package chatgptweb

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

type backendTestRuntime struct {
	mu              sync.Mutex
	tabs            map[string]*backendTestTab
	leases          map[string]browser.LeaseSnapshot
	acquired        []string
	released        []string
	touched         []string
	acquireStarted  chan struct{}
	acquireGate     <-chan struct{}
	releaseStarted  chan<- struct{}
	releaseGate     <-chan struct{}
	blockReleaseKey string
}

func newBackendTestRuntime() *backendTestRuntime {
	return &backendTestRuntime{tabs: map[string]*backendTestTab{}, leases: map[string]browser.LeaseSnapshot{}}
}

func (runtime *backendTestRuntime) Acquire(ctx context.Context, agentID string) (browser.LeaseSnapshot, error) {
	if runtime.acquireStarted != nil {
		select {
		case runtime.acquireStarted <- struct{}{}:
		default:
		}
	}
	if runtime.acquireGate != nil {
		select {
		case <-ctx.Done():
			return browser.LeaseSnapshot{}, ctx.Err()
		case <-runtime.acquireGate:
		}
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.tabs[agentID] != nil {
		return browser.LeaseSnapshot{}, browser.ErrLeaseExists
	}
	tab := &backendTestTab{id: agentID, done: make(chan struct{})}
	runtime.tabs[agentID] = tab
	runtime.acquired = append(runtime.acquired, agentID)
	lease := browser.LeaseSnapshot{AgentID: agentID, TabID: tab.id, State: browser.LeaseActive}
	runtime.leases[agentID] = lease
	return lease, nil
}

func (runtime *backendTestRuntime) Tab(agentID string) (browser.BrowserTab, bool) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	tab, ok := runtime.tabs[agentID]
	return tab, ok
}

func (runtime *backendTestRuntime) Lease(agentID string) (browser.LeaseSnapshot, bool) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	lease, ok := runtime.leases[agentID]
	return lease, ok
}

func (runtime *backendTestRuntime) Touch(agentID string) error {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	lease, ok := runtime.leases[agentID]
	if runtime.tabs[agentID] == nil || !ok {
		return browser.ErrLeaseNotFound
	}
	if lease.State != browser.LeaseActive {
		return errors.New(lease.Failure)
	}
	runtime.touched = append(runtime.touched, agentID)
	return nil
}

func (runtime *backendTestRuntime) Release(ctx context.Context, agentID string) error {
	runtime.mu.Lock()
	if runtime.tabs[agentID] == nil {
		runtime.mu.Unlock()
		return browser.ErrLeaseNotFound
	}
	delete(runtime.tabs, agentID)
	delete(runtime.leases, agentID)
	runtime.released = append(runtime.released, agentID)
	gate, started, blocked := runtime.releaseGate, runtime.releaseStarted, runtime.blockReleaseKey == agentID
	runtime.mu.Unlock()
	if blocked && gate != nil {
		if started != nil {
			select {
			case started <- struct{}{}:
			default:
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-gate:
		}
	}
	return nil
}

func (runtime *backendTestRuntime) counts() (int, int) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return len(runtime.acquired), len(runtime.released)
}

func (runtime *backendTestRuntime) touchedCount() int {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return len(runtime.touched)
}

func (runtime *backendTestRuntime) setLeaseState(agentID string, state browser.LeaseState, failure string) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	lease := runtime.leases[agentID]
	lease.State = state
	lease.Failure = failure
	runtime.leases[agentID] = lease
}

type backendTestTab struct {
	id   string
	done chan struct{}
}

func (tab *backendTestTab) ID() string                              { return tab.id }
func (*backendTestTab) Navigate(context.Context, string) error      { return nil }
func (*backendTestTab) Evaluate(context.Context, string, any) error { return nil }
func (tab *backendTestTab) Done() <-chan struct{}                   { return tab.done }
func (*backendTestTab) Err() error                                  { return nil }
func (*backendTestTab) Close(context.Context) error                 { return nil }

type backendTestDriver struct {
	mu             sync.Mutex
	startRequest   TurnRequest
	startCalled    chan struct{}
	startGate      chan struct{}
	startResult    TurnResult
	startErr       error
	followUps      []string
	followUpResult TurnResult
	followUpErr    error
	cancels        int
	state          TurnState
}

// A controllable provider implementing the same optional liveness capability
// as the real DOM driver. It verifies the backend wires observations to the
// authoritative generation rather than treating browser lease Touch as work.
type livenessBackendTestDriver struct {
	backendTestDriver
	observer   func(TurnLiveness)
	observerMu sync.Mutex
}

type reasoningBackendTestDriver struct {
	backendTestDriver
	observerMu sync.Mutex
	observer   func(string)
}

func (driver *reasoningBackendTestDriver) SetReasoningObserver(observer func(string)) {
	driver.observerMu.Lock()
	driver.observer = observer
	driver.observerMu.Unlock()
}

func (driver *reasoningBackendTestDriver) emit(text string) {
	driver.observerMu.Lock()
	observer := driver.observer
	driver.observerMu.Unlock()
	if observer != nil {
		observer(text)
	}
}

func TestChatGPTWebBackendForwardsReasoningToCorrectAttempt(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := newBackendTestManager(t, 1)
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	runtime := newBackendTestRuntime()
	started := make(chan struct{}, 1)
	gate := make(chan struct{})
	defer close(gate)
	var driver *reasoningBackendTestDriver
	registerBackendTestAdapter(t, manager, runtime, 1, func(browser.BrowserTab) (AgentTurnDriver, error) {
		driver = &reasoningBackendTestDriver{backendTestDriver: backendTestDriver{
			startCalled: started, startGate: gate, startResult: TurnResult{State: TurnFinal},
		}}
		return driver, nil
	})
	owner, err := managedagent.NewMCPController("reasoning-backend-owner")
	if err != nil {
		t.Fatal(err)
	}
	spawned, err := manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "task", Backend: AgentBackendID},
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("reasoning-capable driver never started")
	}
	driver.emit("Visible thought one")
	driver.emit("Visible thought two")
	history, err := manager.ReasoningHistory(t.Context(), owner, spawned.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(history) != 2 || history[0].Source != managedagent.ReasoningSourceBackend ||
		history[0].Content != "Visible thought one" || history[1].Content != "Visible thought two" ||
		history[0].AgentID != spawned.ID || history[0].AttemptGeneration != 1 {
		t.Fatalf("backend reasoning forwarding: %#v", history)
	}
}

func (driver *livenessBackendTestDriver) SetLivenessObserver(observer func(TurnLiveness)) {
	driver.observerMu.Lock()
	driver.observer = observer
	driver.observerMu.Unlock()
}

func (driver *livenessBackendTestDriver) emit(sample TurnLiveness) {
	driver.observerMu.Lock()
	observer := driver.observer
	driver.observerMu.Unlock()
	if observer != nil {
		observer(sample)
	}
}

func TestChatGPTWebBackendLivenessFencesOnlyAfterBoundedProviderGrace(t *testing.T) {
	var clock atomic.Int64
	clock.Store(time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC).UnixNano())
	now := func() time.Time { return time.Unix(0, clock.Load()).UTC() }
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: AgentBackendID, Now: now, MaxAttempts: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	runtime := newBackendTestRuntime()
	started := make(chan struct{}, 1)
	startGate := make(chan struct{})
	defer close(startGate)
	var driver *livenessBackendTestDriver
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) {
		driver = &livenessBackendTestDriver{backendTestDriver: backendTestDriver{
			startCalled: started, startGate: startGate,
			startResult: TurnResult{State: TurnFinal},
		}}
		return driver, nil
	})
	owner := managedagent.OperatorController()
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "reasoning test", Backend: AgentBackendID},
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("backend model turn did not begin")
	}
	bootstrap := driver.request().Bootstrap
	token := regexp.MustCompile(`one-time token: ([A-Za-z0-9_-]+)\.`).FindStringSubmatch(bootstrap)
	if len(token) != 2 {
		t.Fatal("missing claim token")
	}
	if _, err := manager.ConsumeClaim(spawned.ID, token[1], "slow-model-child"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("slow-model-child")
	claimed, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	clock.Add(int64(11 * time.Minute))
	driver.emit(TurnLiveness{Busy: true, Progressed: true})
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("backend generating caused false recovery: %d", count)
	}
	active, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || !active.ProviderActive || active.ProviderProgressAt == nil ||
		!active.LastActivityAt.Equal(*claimed.LastActivityAt) {
		t.Fatalf("backend did not forward provider evidence: %#v err=%v", active, err)
	}
	clock.Add(int64(19 * time.Minute))
	driver.emit(TurnLiveness{Busy: true})
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("provider activity bypassed hard ceiling: %d", count)
	}
	old, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || old.AttemptGeneration != 2 || old.ProviderActive {
		t.Fatalf("failed to fence old backend generation: %#v err=%v", old, err)
	}
	driver.emit(TurnLiveness{Busy: true, Progressed: true})
	latest, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || latest.Revision != old.Revision || latest.ProviderActive {
		t.Fatalf("stale driver revived fenced generation: %#v err=%v", latest, err)
	}
	if err := manager.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestChatGPTWebUnclaimedFinishedTurnRetriesWithNewPhysicalTab(t *testing.T) {
	var clock atomic.Int64
	clock.Store(time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC).UnixNano())
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: AgentBackendID,
		Now:            func() time.Time { return time.Unix(0, clock.Load()).UTC() },
		RetryBackoff:   time.Millisecond, MaxRetryBackoff: 5 * time.Millisecond,
		WatchdogInterval: time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	runtime := newBackendTestRuntime()
	started := make(chan struct{}, 3)
	var driversMu sync.Mutex
	var drivers []*backendTestDriver
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) {
		driver := &backendTestDriver{startCalled: started, startResult: TurnResult{State: TurnFinal, Text: "I did not claim"}}
		driversMu.Lock()
		drivers = append(drivers, driver)
		driversMu.Unlock()
		return driver, nil
	})
	owner := managedagent.OperatorController()
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "claim before working", Backend: AgentBackendID},
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("initial turn never ran")
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		state, err := manager.Get(t.Context(), owner, spawned.ID)
		if err != nil {
			t.Fatal(err)
		}
		if state.State == managedagent.StateIdle {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("unclaimed provider did not finish browser turn: %#v", state)
		}
		time.Sleep(time.Millisecond)
	}
	// A final browser turn without a valid claim is fenced after the short
	// claim-response grace, not after the full credential expiry.
	clock.Add(int64(managedagent.UnclaimedFinalGrace))
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("unclaimed idle agent escaped early fencing: %d", count)
	}
	if err := manager.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("unclaimed replacement never started")
	}
	driversMu.Lock()
	if len(drivers) != 2 {
		t.Fatalf("driver count=%d", len(drivers))
	}
	first, second := drivers[0], drivers[1]
	driversMu.Unlock()
	if !strings.Contains(second.request().Bootstrap, "generation 2") ||
		first.request().Bootstrap == second.request().Bootstrap {
		t.Fatal("replacement did not get fresh recovery bootstrap")
	}
	if _, ok := runtime.Tab(managedagent.AttemptResourceKey(spawned.ID, 2)); !ok {
		t.Fatal("replacement did not acquire generation-specific browser tab")
	}
	status, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || status.AttemptGeneration != 2 || status.ID != spawned.ID {
		t.Fatalf("unclaimed browser retry identity=%#v err=%v", status, err)
	}
}

func (driver *backendTestDriver) Start(ctx context.Context, request TurnRequest) (TurnResult, error) {
	driver.mu.Lock()
	driver.startRequest = request
	driver.state = TurnGenerating
	called, gate, result, err := driver.startCalled, driver.startGate, driver.startResult, driver.startErr
	driver.mu.Unlock()
	if called != nil {
		select {
		case called <- struct{}{}:
		default:
		}
	}
	if gate != nil {
		select {
		case <-ctx.Done():
			return TurnResult{}, ctx.Err()
		case <-gate:
		}
	}
	driver.mu.Lock()
	if err == nil {
		driver.state = TurnFinal
	}
	driver.mu.Unlock()
	return result, err
}

func (driver *backendTestDriver) FollowUp(_ context.Context, message string) (TurnResult, error) {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	driver.followUps = append(driver.followUps, message)
	if driver.followUpErr == nil {
		driver.state = TurnFinal
	}
	return driver.followUpResult, driver.followUpErr
}

func (driver *backendTestDriver) Cancel(context.Context) error {
	driver.mu.Lock()
	driver.cancels++
	driver.state = TurnCancelled
	driver.mu.Unlock()
	return nil
}

func (driver *backendTestDriver) State() TurnState {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	return driver.state
}
func (driver *backendTestDriver) request() TurnRequest {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	return driver.startRequest
}
func (driver *backendTestDriver) followUpSnapshot() []string {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	return append([]string(nil), driver.followUps...)
}

func newBackendTestManager(t *testing.T, maxParallel int) *managedagent.Manager {
	t.Helper()
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: AgentBackendID, GlobalCapacity: managedagent.Capacity{MaxParallel: maxParallel}, PollInterval: time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	return manager
}

func TestManagedAgentRecoveryCreatesFreshChatGPTWebTabAndBootstrap(t *testing.T) {
	var clock atomic.Int64
	clock.Store(time.Date(2026, 10, 9, 1, 0, 0, 0, time.UTC).UnixNano())
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: AgentBackendID, RetryBackoff: time.Millisecond, WatchdogInterval: time.Millisecond,
		MaxRetryBackoff: 4 * time.Millisecond,
		Now:             func() time.Time { return time.Unix(0, clock.Load()).UTC() },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	runtime := newBackendTestRuntime()
	releaseGate := make(chan struct{})
	releaseStarted := make(chan struct{}, 1)
	var releaseOnce sync.Once
	releaseOld := func() { releaseOnce.Do(func() { close(releaseGate) }) }
	t.Cleanup(releaseOld)
	started := make(chan struct{}, 4)
	var driversMu sync.Mutex
	var drivers []*backendTestDriver
	registerBackendTestAdapter(t, manager, runtime, 2, func(tab browser.BrowserTab) (AgentTurnDriver, error) {
		driver := &backendTestDriver{startCalled: started, startResult: TurnResult{State: TurnFinal, Text: "provider turn complete"}}
		driversMu.Lock()
		drivers = append(drivers, driver)
		driversMu.Unlock()
		return driver, nil
	})
	owner, _ := managedagent.NewMCPController("recovery-parent")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "implement the original task", Model: "GPT-5.6 Sol"},
	})
	if err != nil {
		t.Fatal(err)
	}
	runtime.mu.Lock()
	runtime.releaseGate = releaseGate
	runtime.releaseStarted = releaseStarted
	runtime.blockReleaseKey = string(spawned.ID)
	runtime.mu.Unlock()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("initial browser agent never started")
	}
	driversMu.Lock()
	initialDriver := drivers[0]
	driversMu.Unlock()
	firstBootstrap := initialDriver.request().Bootstrap
	firstToken := regexp.MustCompile(`one-time token: ([A-Za-z0-9_-]+)\.`).FindStringSubmatch(firstBootstrap)
	if len(firstToken) != 2 {
		t.Fatal("missing initial claim credential")
	}
	if _, err := manager.ConsumeClaim(spawned.ID, firstToken[1], "browser-child-1"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("browser-child-1")
	if err := manager.SaveCheckpoint("browser-child-1", "Updated source and validated backend tests"); err != nil {
		t.Fatal(err)
	}
	oldTab, ok := runtime.Tab(string(spawned.ID))
	if !ok {
		t.Fatal("first browser tab was not created")
	}
	clock.Add(int64(11 * time.Minute))
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("missing browser stall detection: %d", count)
	}
	if err := manager.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-releaseStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("stale resource cleanup never entered bounded release")
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("replacement browser agent never started")
	}
	driversMu.Lock()
	if len(drivers) != 2 {
		t.Fatalf("provider drivers=%d, want two independent driver instances", len(drivers))
	}
	replacement := drivers[1]
	driversMu.Unlock()
	secondRequest := replacement.request()
	secondToken := regexp.MustCompile(`one-time token: ([A-Za-z0-9_-]+)\.`).FindStringSubmatch(secondRequest.Bootstrap)
	if len(secondToken) != 2 || secondToken[1] == firstToken[1] {
		t.Fatal("replacement claim token not fresh")
	}
	if secondRequest.Bootstrap == firstBootstrap {
		t.Fatal("recovery reused the initial bootstrap")
	}
	if strings.Contains(secondRequest.Bootstrap, firstToken[1]) {
		t.Fatal("recovery bootstrap leaked the previous claim token")
	}
	if _, err := manager.ConsumeClaim(spawned.ID, firstToken[1], "replayed-browser-child"); err == nil {
		t.Fatal("previous generation claim token was accepted during recovery")
	} else if strings.Contains(err.Error(), firstToken[1]) || strings.Contains(err.Error(), secondToken[1]) {
		t.Fatal("claim rejection diagnostic exposed a claim token")
	}
	for _, expected := range []string{
		"generation 2", "Updated source and validated backend tests",
		"filesystem", "Git worktree", "running processes", "runtime state",
	} {
		if !strings.Contains(secondRequest.Bootstrap, expected) {
			t.Fatalf("continuation bootstrap missing %q", expected)
		}
	}
	if secondRequest.Prompt != "implement the original task" {
		t.Fatalf("original delegation lost: %q", secondRequest.Prompt)
	}
	if acquired, _ := runtime.counts(); acquired != 2 {
		t.Fatalf("replacement did not obtain a fresh lease: acquired=%d", acquired)
	}
	newTab, ok := runtime.Tab(managedagent.AttemptResourceKey(spawned.ID, 2))
	if !ok || newTab == oldTab {
		t.Fatal("old browser tab was reused")
	}
	if stats := manager.OrphanStats(); stats.Pending != 1 || stats.Cleaning != 1 {
		t.Fatalf("replacement waited for orphan cleanup: %#v", stats)
	}
	releaseOld()
	cleanupDeadline := time.Now().Add(3 * time.Second)
	for {
		_, released := runtime.counts()
		if released >= 1 {
			break
		}
		if time.Now().After(cleanupDeadline) {
			t.Fatal("stale tab lease was never released")
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, secondToken[1], "browser-child-2"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, secondToken[1], "replayed-browser-child-2"); err == nil {
		t.Fatal("consumed recovery claim token was accepted twice")
	} else if strings.Contains(err.Error(), secondToken[1]) {
		t.Fatal("replayed claim diagnostic exposed a claim token")
	}
	manager.FinishClaimActivity("browser-child-2")
	if old, ok := manager.SessionBinding("browser-child-1"); !ok || old.Active {
		t.Fatalf("old child retained claim: %#v", old)
	}
	current, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || current.ID != spawned.ID || current.AttemptGeneration != 2 || current.RecoveryState != managedagent.RecoveryNone {
		t.Fatalf("browser replacement agent=%#v err=%v", current, err)
	}
}

func registerBackendTestAdapter(t *testing.T, manager *managedagent.Manager, runtime *backendTestRuntime, maxAgents int, factory func(browser.BrowserTab) (AgentTurnDriver, error)) {
	t.Helper()
	backend, err := NewAgentBackend(AgentBackendOptions{
		Manager: manager,
		Settings: func(context.Context) (AgentBackendSettings, error) {
			return AgentBackendSettings{Available: true, MaxAgents: maxAgents, ConnectorName: "CodeMCP"}, nil
		},
		Runtime: func(context.Context, int) (AgentBackendRuntime, error) { return runtime, nil },
		Driver:  factory,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
}

func TestPreferredBackendConnectorsPreserveCircularFallback(t *testing.T) {
	configured := []string{"WSL", "HWSL", "Other"}
	for _, tc := range []struct {
		preferred string
		want      string
	}{
		{"", "WSL,HWSL,Other,WSL,HWSL,Other"},
		{" HWSL ", "HWSL,Other,WSL,HWSL,Other,WSL"},
		{"other", "Other,WSL,HWSL,Other,WSL,HWSL"},
		{"Unknown", "WSL,HWSL,Other,WSL,HWSL,Other"},
	} {
		t.Run(tc.preferred, func(t *testing.T) {
			rotated := preferredBackendConnectors(configured, tc.preferred)
			if got := strings.Join(orderedConnectorAttempts(rotated, 2), ","); got != tc.want {
				t.Fatalf("connector circular routing=%q, want %q", got, tc.want)
			}
			if got := strings.Join(configured, ","); got != "WSL,HWSL,Other" {
				t.Fatalf("caller settings mutated: %q", got)
			}
		})
	}
}

func TestManagedBackendHonorsExplicitConnectorPreference(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	called := make(chan struct{}, 1)
	gate := make(chan struct{})
	defer close(gate)
	driver := &backendTestDriver{startCalled: called, startGate: gate, startResult: TurnResult{State: TurnFinal, Text: "done"}}
	backend, err := NewAgentBackend(AgentBackendOptions{
		Manager: manager,
		Settings: func(context.Context) (AgentBackendSettings, error) {
			return AgentBackendSettings{Available: true, MaxAgents: 2, ConnectorNames: []string{"WSL", "HWSL"}}, nil
		},
		Runtime: func(context.Context, int) (AgentBackendRuntime, error) { return runtime, nil },
		Driver:  func(browser.BrowserTab) (AgentTurnDriver, error) { return driver, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner, _ := managedagent.NewMCPController("parent-session-preferred")
	spawned, err := manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "inspect", ConnectorName: "HWSL",
	}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-called:
	case <-time.After(time.Second):
		t.Fatal("backend driver did not start")
	}
	request := driver.request()
	if got := strings.Join(request.ConnectorNames, ","); got != "HWSL,WSL" || request.ConnectorName != "HWSL" || !request.RequireConnector {
		t.Fatalf("subagent didn't inherit preferred connector and circular fallback: %#v", request)
	}
	if _, ok := runtime.Tab(managedagent.AttemptResourceKey(spawned.ID, 1)); !ok {
		t.Fatal("managed agent was not bound to backend tab")
	}
}

func TestAgentBackendClaimCompletionFinalAndRelease(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	startCalled := make(chan struct{}, 1)
	startGate := make(chan struct{})
	var driversMu sync.Mutex
	drivers := map[string]*backendTestDriver{}
	registerBackendTestAdapter(t, manager, runtime, 2, func(tab browser.BrowserTab) (AgentTurnDriver, error) {
		driver := &backendTestDriver{startCalled: startCalled, startGate: startGate, startResult: TurnResult{State: TurnFinal, Text: "final child answer"}}
		driversMu.Lock()
		drivers[tab.ID()] = driver
		driversMu.Unlock()
		return driver, nil
	})
	owner, _ := managedagent.NewMCPController("parent-session")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "inspect the delegated issue", Model: "GPT-5.6 Sol", Effort: "high",
	}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-startCalled:
	case <-time.After(time.Second):
		t.Fatal("ChatGPT Web driver did not start")
	}
	driversMu.Lock()
	driver := drivers[string(spawned.ID)]
	driversMu.Unlock()
	if driver == nil {
		t.Fatal("driver was not associated with managed agent")
	}
	request := driver.request()
	if request.Prompt != "inspect the delegated issue" || request.WorkspaceID != "ws_test" || request.Model != "GPT-5.6 Sol" || request.Effort != EffortHigh || request.ConnectorName != "CodeMCP" || !request.RequireConnector {
		t.Fatalf("driver request=%#v", request)
	}
	for _, required := range []string{string(spawned.ID), "Workspace ID: ws_test", "agent_claim", "project_context", "memory enabled", "no parent transcript", "agent_complete", "result_markdown", "canonical result", "final CodeMCP tool call"} {
		if !strings.Contains(request.Bootstrap, required) {
			t.Fatalf("bootstrap missing %q: %q", required, request.Bootstrap)
		}
	}
	tokenMatch := regexp.MustCompile(`one-time token: ([A-Za-z0-9_-]+)\.`).FindStringSubmatch(request.Bootstrap)
	if len(tokenMatch) != 2 {
		t.Fatalf("claim token missing from private bootstrap: %q", request.Bootstrap)
	}
	if _, bound := manager.SessionBinding("child-session"); bound {
		t.Fatal("child session was bound before agent_claim")
	}
	binding, err := manager.ConsumeClaim(spawned.ID, tokenMatch[1], "child-session")
	if err != nil {
		t.Fatal(err)
	}
	if binding.AgentID != spawned.ID || binding.WorkspaceID != "ws_test" || binding.Backend != AgentBackendID || !binding.Active {
		t.Fatalf("claim binding=%#v", binding)
	}
	if err := manager.ObserveAcceptedCompletion(managedagent.CompletionEvent{AgentID: spawned.ID, WorkspaceID: "ws_test", Status: managedagent.StateCompleted}); err != nil {
		t.Fatal(err)
	}
	pending, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || pending.State != managedagent.StateCompletionPending {
		t.Fatalf("pending snapshot=%#v err=%v", pending, err)
	}
	if _, released := runtime.counts(); released != 0 {
		t.Fatal("tab released before same browser turn produced final answer")
	}
	sub, _ := manager.SubscribeEventsSnapshot("ws_test", 16)
	defer sub.Close()
	close(startGate)
	// The browser backend itself must publish the terminal event; this path
	// must not rely on agent_wait/Get polling to notice the final turn.
	terminalEventObserved := false
	eventDeadline := time.After(time.Second)
	for !terminalEventObserved {
		select {
		case event := <-sub.Events:
			if event.Agent.ID == spawned.ID && event.Agent.State == managedagent.StateCompleted {
				terminalEventObserved = true
			}
		case <-eventDeadline:
			t.Fatal("browser final was not pushed to Agent Manager without an agent_wait poll")
		}
	}
	terminal := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateCompleted)
	if terminal.Result != "final child answer" {
		t.Fatalf("terminal result=%#v", terminal)
	}
	acquired, released := runtime.counts()
	if acquired != 1 {
		t.Fatalf("browser leases acquired=%d want=1", acquired)
	}
	deadline := time.After(time.Second)
	for released != 1 {
		select {
		case <-deadline:
			t.Fatalf("terminal cleanup did not release browser lease: %d", released)
		case <-time.After(time.Millisecond):
			_, released = runtime.counts()
		}
	}
	if _, err := manager.Send(context.Background(), owner, spawned.ID, managedagent.Message{Content: "must reject"}); err == nil {
		t.Fatal("terminal managed agent accepted follow-up")
	}
	if active, ok := manager.SessionBinding("child-session"); !ok || active.Active {
		t.Fatalf("terminal claim binding=%#v ok=%t", active, ok)
	}
}

func TestAgentBackendCanonicalCompletionReleasesWithoutAssistantTurnFinal(t *testing.T) {
	manager := newBackendTestManager(t, 1)
	runtime := newBackendTestRuntime()
	started := make(chan struct{}, 1)
	gate := make(chan struct{})
	defer close(gate)
	registerBackendTestAdapter(t, manager, runtime, 1, func(browser.BrowserTab) (AgentTurnDriver, error) {
		return &backendTestDriver{startCalled: started, startGate: gate, startResult: TurnResult{State: TurnFinal, Text: "late browser final"}}, nil
	})
	owner := managedagent.OperatorController()
	agent, err := manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "delegated work", Backend: AgentBackendID}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("browser did not enter its assistant turn")
	}
	const canonical = "# Accepted canonical Markdown\n\n**final result**"
	event := managedagent.CompletionEvent{AgentID: agent.ID, WorkspaceID: "ws_test", Status: managedagent.StateCompleted, AttemptGeneration: agent.AttemptGeneration, ResultMarkdown: canonical}
	if err := manager.CommitAcceptedCompletion(event, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	terminal, err := manager.Get(t.Context(), owner, agent.ID)
	if err != nil || terminal.State != managedagent.StateCompleted || terminal.Result != canonical || terminal.ResultFormat != managedagent.ResultFormatMarkdown {
		t.Fatalf("canonical completion waited for browser turn: terminal=%#v err=%v", terminal, err)
	}
	if _, released := runtime.counts(); released != 0 {
		t.Fatal("native WebView closed before tool-response safety grace")
	}
	deadline := time.After(3 * time.Second)
	for {
		_, released := runtime.counts()
		if released == 1 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("canonical completion did not release WebView without browser final")
		case <-time.After(time.Millisecond):
		}
	}
}

func TestAgentBackendCanonicalCompletionPreservesUnboundedMarkdownOverBrowserFallback(t *testing.T) {
	manager := newBackendTestManager(t, 1)
	runtime := newBackendTestRuntime()
	started := make(chan struct{}, 1)
	gate := make(chan struct{})
	defer func() {
		select {
		case <-gate:
		default:
			close(gate)
		}
	}()
	registerBackendTestAdapter(t, manager, runtime, 1, func(browser.BrowserTab) (AgentTurnDriver, error) {
		return &backendTestDriver{startCalled: started, startGate: gate,
			startResult: TurnResult{State: TurnFinal, Text: "browser DOM plaintext fallback"}}, nil
	})
	owner := managedagent.OperatorController()
	agent, err := manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "delegated work", Backend: AgentBackendID},
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("browser did not enter its assistant turn")
	}
	canonical := "# Canonical answer\n\n" + strings.Repeat("**full Markdown**\n", managedagent.MaxResultBytes/8)
	if len(canonical) <= managedagent.MaxResultBytes {
		t.Fatal("fixture must exceed the browser result size bound")
	}
	event := managedagent.CompletionEvent{AgentID: agent.ID, WorkspaceID: "ws_test",
		Status: managedagent.StateCompleted, AttemptGeneration: agent.AttemptGeneration, ResultMarkdown: canonical}
	if err := manager.CommitAcceptedCompletion(event, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	before, err := manager.Get(t.Context(), owner, agent.ID)
	if err != nil || before.Result != canonical || before.ResultFormat != managedagent.ResultFormatMarkdown {
		t.Fatalf("canonical Markdown was truncated or replaced before browser final: bytes=%d err=%v", len(before.Result), err)
	}
	close(gate)
	// The late browser completion and any subsequent snapshots must not
	// replace the trusted result, including when it exceeds the DOM limit.
	deadline := time.After(3 * time.Second)
	for {
		_, released := runtime.counts()
		if released == 1 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("terminal canonical result did not release the browser tab")
		case <-time.After(time.Millisecond):
		}
	}
	after, err := manager.Get(t.Context(), owner, agent.ID)
	if err != nil || after.State != managedagent.StateCompleted || after.Result != canonical ||
		after.ResultFormat != managedagent.ResultFormatMarkdown {
		t.Fatalf("late browser final changed canonical Markdown: bytes=%d state=%s format=%s err=%v",
			len(after.Result), after.State, after.ResultFormat, err)
	}
}

func TestAgentBackendIdleFollowUpReusesTabAndCapacity(t *testing.T) {
	manager := newBackendTestManager(t, 3)
	runtime := newBackendTestRuntime()
	var driversMu sync.Mutex
	drivers := map[string]*backendTestDriver{}
	registerBackendTestAdapter(t, manager, runtime, 1, func(tab browser.BrowserTab) (AgentTurnDriver, error) {
		driver := &backendTestDriver{startResult: TurnResult{State: TurnFinal, Text: "idle first"}, followUpResult: TurnResult{State: TurnFinal, Text: "idle second"}}
		driversMu.Lock()
		drivers[tab.ID()] = driver
		driversMu.Unlock()
		return driver, nil
	})
	owner, _ := managedagent.NewMCPController("owner")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "first"}})
	if err != nil {
		t.Fatal(err)
	}
	idle := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	if idle.Result != "idle first" {
		t.Fatalf("idle snapshot=%#v", idle)
	}
	if _, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "must exceed backend capacity"}}); !errors.Is(err, managedagent.ErrCapacityReached) {
		t.Fatalf("second spawn error=%v", err)
	}
	if _, err := manager.Send(context.Background(), owner, spawned.ID, managedagent.Message{Content: "continue same chat"}); err != nil {
		t.Fatal(err)
	}
	second := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	if second.Result != "idle second" || second.Turn != 2 {
		t.Fatalf("second idle=%#v", second)
	}
	driversMu.Lock()
	driver := drivers[string(spawned.ID)]
	driversMu.Unlock()
	if got := driver.followUpSnapshot(); len(got) != 1 || got[0] != "continue same chat" {
		t.Fatalf("follow-ups=%v", got)
	}
	acquired, released := runtime.counts()
	if acquired != 1 || released != 0 {
		t.Fatalf("follow-up changed tab lease acquired=%d released=%d", acquired, released)
	}
	if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	waitBackendTestRelease(t, runtime, 1)
}

func TestAgentBackendRetainsTypedCaptureUntilNativeTabRelease(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	const markdown = "# Source Markdown\n\n**verified**"
	driver := &backendTestDriver{
		startResult:    TurnResult{State: TurnFinal, Text: markdown, ResultFormat: managedagent.ResultFormatMarkdown},
		followUpResult: TurnResult{State: TurnFinal, Text: "fallback answer", ResultFormat: managedagent.ResultFormatPlaintext},
	}
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) { return driver, nil })
	owner := managedagent.OperatorController()
	spawned, err := manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "original task", Backend: AgentBackendID},
	})
	if err != nil {
		t.Fatal(err)
	}
	first := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	if first.Result != markdown || first.ResultFormat != managedagent.ResultFormatMarkdown {
		t.Fatalf("capture not persisted in backend snapshot: %#v", first)
	}
	acquired, released := runtime.counts()
	if acquired != 1 || released != 0 {
		t.Fatalf("native tab released before user follow-up: acquired=%d released=%d", acquired, released)
	}
	if _, err := manager.Send(t.Context(), owner, spawned.ID, managedagent.Message{Content: "follow up"}); err != nil {
		t.Fatal(err)
	}
	second := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	if second.Result != "fallback answer" || second.ResultFormat != managedagent.ResultFormatPlaintext || second.Turn != 2 {
		t.Fatalf("follow-up did not replace the typed result: %#v", second)
	}
	if _, err := manager.Cancel(t.Context(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	waitBackendTestRelease(t, runtime, 1)
	final, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || final.Result != second.Result || final.ResultFormat != second.ResultFormat {
		t.Fatalf("typed result not retained after native tab release: %#v err=%v", final, err)
	}
}

func TestAgentBackendPlainConnectorRouteKeepsIndependentResultFormat(t *testing.T) {
	result := TurnResult{
		State: TurnFinal, Text: "# Captured Markdown", ResultFormat: managedagent.ResultFormatMarkdown,
		ConnectorRoute: ConnectorRoutePlainText,
	}
	backend := &AgentBackend{}
	handle := &agentBackendHandle{phase: managedagent.BackendPhaseWorking}
	backend.finishIdle(handle, result)
	if handle.resultFormat != managedagent.ResultFormatMarkdown ||
		!strings.Contains(handle.result, "Plugin activation was not verified") {
		t.Fatalf("connector fallback discarded captured Markdown: result=%q format=%q", handle.result, handle.resultFormat)
	}
	result.ResultFormat = managedagent.ResultFormatPlaintext
	handle = &agentBackendHandle{phase: managedagent.BackendPhaseWorking}
	backend.finishIdle(handle, result)
	if handle.resultFormat != managedagent.ResultFormatPlaintext {
		t.Fatalf("uncaptured result must remain plaintext: result=%q format=%q", handle.result, handle.resultFormat)
	}
}

func TestManagedChildBootstrapDoesNotMandateWritingBlock(t *testing.T) {
	bootstrap := buildAgentBootstrap(managedagent.BackendSpawnRequest{
		AgentID: "agent_0123456789abcdef", WorkspaceID: "ws_test",
		AttemptGeneration: 2, Continuation: "last attempt was interrupted",
	}, "fixture-claim-token")
	if strings.Contains(strings.ToLower(bootstrap), "writingblock") ||
		!strings.Contains(bootstrap, "agent_claim") ||
		!strings.Contains(bootstrap, "project_context") ||
		!strings.Contains(bootstrap, "agent_complete") {
		t.Fatal("managed child bootstrap replaced canonical claim/context/completion instructions")
	}
}

func TestManagedChildBootstrapRequiresUsefulReasoningProgressWithoutPrivateThoughts(t *testing.T) {
	bootstrap := buildAgentBootstrap(managedagent.BackendSpawnRequest{
		AgentID: "agent_0123456789abcdef", WorkspaceID: "ws_test",
		AttemptGeneration: 1,
	}, "fixture-claim-token")
	for _, required := range []string{
		"agent_claim", "project_context", "agent_reasoning(content)",
		"meaningful milestones", "user-facing intermediate responses",
		"NOT private chain-of-thought", "never include credentials",
		"one JSON argument", `{"content":"a concrete progress update"}`,
		"agent_complete(result_markdown)",
	} {
		if !strings.Contains(bootstrap, required) {
			t.Fatalf("managed child bootstrap is missing %q", required)
		}
	}
	if strings.Index(bootstrap, "agent_claim") > strings.Index(bootstrap, "agent_reasoning(content)") {
		t.Fatal("reasoning instructions must follow the claim requirement")
	}
	if strings.Index(bootstrap, "agent_reasoning(content)") > strings.Index(bootstrap, "agent_complete(result_markdown)") {
		t.Fatal("reasoning progress must precede the terminal result instruction")
	}
}

func TestAgentBackendReadinessFailsClosed(t *testing.T) {
	manager := newBackendTestManager(t, 5)
	backend, err := NewAgentBackend(AgentBackendOptions{
		Manager: manager,
		Settings: func(context.Context) (AgentBackendSettings, error) {
			return AgentBackendSettings{Available: false, Reason: "needs_login", MaxAgents: 5, ConnectorName: "CodeMCP"}, nil
		},
		Runtime: func(context.Context, int) (AgentBackendRuntime, error) { return newBackendTestRuntime(), nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner, _ := managedagent.NewMCPController("owner")
	if _, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: "ws_test", Prompt: "must not silently fall back"}}); !errors.Is(err, managedagent.ErrBackendUnavailable) || !strings.Contains(err.Error(), "needs_login") {
		t.Fatalf("spawn readiness error=%v", err)
	}
}

func TestAgentBackendBoundedWaitPollingKeepsWorkingTurnAlive(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	startCalled := make(chan struct{}, 1)
	startGate := make(chan struct{})
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) {
		return &backendTestDriver{
			startCalled: startCalled,
			startGate:   startGate,
			startResult: TurnResult{State: TurnFinal, Text: "finished after tool rounds"},
		}, nil
	})
	owner, _ := managedagent.NewMCPController("owner-bounded-wait")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "perform several tool rounds",
	}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-startCalled:
	case <-time.After(time.Second):
		t.Fatal("ChatGPT Web turn did not start")
	}

	started := time.Now()
	for range 3 {
		snapshot, err := manager.Wait(context.Background(), owner, spawned.ID, spawned.Revision, 5*time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.State != managedagent.StateWorking {
			t.Fatalf("bounded wait snapshot=%#v", snapshot)
		}
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("bounded ChatGPT waits held parent too long: %s", elapsed)
	}
	if touches := runtime.touchedCount(); touches < 3 {
		t.Fatalf("working lease touches=%d want>=3", touches)
	}

	close(startGate)
	idle := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	if idle.Result != "finished after tool rounds" {
		t.Fatalf("idle after tool rounds=%#v", idle)
	}
}

func TestAgentBackendCancelDuringAcquireReleasesLateLease(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	started := make(chan struct{}, 1)
	gate := make(chan struct{})
	runtime.acquireStarted = started
	runtime.acquireGate = gate
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) {
		return &backendTestDriver{startResult: TurnResult{State: TurnFinal, Text: "unused"}}, nil
	})
	owner, _ := managedagent.NewMCPController("owner-cancel-acquire")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "cancel while acquiring",
	}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("browser acquire did not start")
	}
	if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	close(gate)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		acquired, released := runtime.counts()
		if acquired == 1 && released == 1 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	acquired, released := runtime.counts()
	t.Fatalf("late browser lease leaked: acquired=%d released=%d", acquired, released)
}

func TestAgentBackendBrowserLeaseFailureBecomesStickyManagedFailure(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	startCalled := make(chan struct{}, 1)
	startGate := make(chan struct{})
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) {
		return &backendTestDriver{
			startCalled: startCalled,
			startGate:   startGate,
			startResult: TurnResult{State: TurnFinal, Text: "# late final must not revive crash",
				ResultFormat: managedagent.ResultFormatMarkdown},
		}, nil
	})
	owner, _ := managedagent.NewMCPController("owner-browser-crash")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "work through browser crash",
	}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-startCalled:
	case <-time.After(time.Second):
		t.Fatal("driver did not enter active turn")
	}
	runtime.setLeaseState(string(spawned.ID), browser.LeaseFailed, "browser disconnected during active turn")
	failed, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || failed.State != managedagent.StateFailed || !strings.Contains(failed.Error, "browser disconnected") {
		t.Fatalf("browser crash snapshot=%#v err=%v", failed, err)
	}
	close(startGate)
	time.Sleep(10 * time.Millisecond)
	again, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || again.State != managedagent.StateFailed ||
		again.ResultFormat == managedagent.ResultFormatMarkdown {
		t.Fatalf("late final revived failed browser agent: %#v err=%v", again, err)
	}
	acquired, released := runtime.counts()
	if acquired != 1 || released != 1 {
		t.Fatalf("browser crash cleanup acquired=%d released=%d", acquired, released)
	}
}

func TestAgentBackendSendFailsWhenIdleBrowserLeaseExpired(t *testing.T) {
	manager := newBackendTestManager(t, 2)
	runtime := newBackendTestRuntime()
	driver := &backendTestDriver{startResult: TurnResult{State: TurnFinal, Text: "idle"}, followUpResult: TurnResult{State: TurnFinal, Text: "must not run"}}
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) { return driver, nil })
	owner, _ := managedagent.NewMCPController("owner-expired-send")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "become idle",
	}})
	if err != nil {
		t.Fatal(err)
	}
	waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	runtime.setLeaseState(string(spawned.ID), browser.LeaseExpired, "idle browser lease expired")
	if _, err := manager.Send(context.Background(), owner, spawned.ID, managedagent.Message{Content: "too late"}); err == nil {
		t.Fatal("send unexpectedly accepted expired browser lease")
	}
	failed, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || failed.State != managedagent.StateFailed || !strings.Contains(failed.Error, "idle browser lease expired") {
		t.Fatalf("expired send snapshot=%#v err=%v", failed, err)
	}
	if got := driver.followUpSnapshot(); len(got) != 0 {
		t.Fatalf("expired lease started hidden follow-up: %v", got)
	}
	waitBackendTestRelease(t, runtime, 1)
}

func TestAgentBackendMapsAuthenticationAndConnectorLossToManagedFailure(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want string
	}{
		{name: "authentication", err: driverError(ErrorAuthentication, "follow-up", "ChatGPT session expired", nil), want: "session expired"},
		{name: "connector", err: driverError(ErrorConnectorMismatch, "connector", "CodeMCP connector disappeared", nil), want: "connector disappeared"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			manager := newBackendTestManager(t, 2)
			runtime := newBackendTestRuntime()
			driver := &backendTestDriver{startResult: TurnResult{State: TurnFinal, Text: "idle"}, followUpErr: test.err}
			registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) { return driver, nil })
			owner, _ := managedagent.NewMCPController("owner-loss-" + test.name)
			spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
				WorkspaceID: "ws_test", Prompt: "become idle",
			}})
			if err != nil {
				t.Fatal(err)
			}
			waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
			if _, err := manager.Send(context.Background(), owner, spawned.ID, managedagent.Message{Content: "follow up"}); err != nil {
				t.Fatal(err)
			}
			failed := waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateFailed)
			if !strings.Contains(strings.ToLower(failed.Error), strings.ToLower(test.want)) {
				t.Fatalf("mapped failure=%#v", failed)
			}
			waitBackendTestRelease(t, runtime, 1)
		})
	}
}

func TestAgentBackendManagedIdleExpiryReleasesTab(t *testing.T) {
	now := time.Date(2026, 10, 4, 0, 0, 0, 0, time.UTC)
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: AgentBackendID,
		GlobalCapacity: managedagent.Capacity{MaxParallel: 2},
		PollInterval:   time.Millisecond,
		IdleTTL:        time.Minute,
		Now:            func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	runtime := newBackendTestRuntime()
	registerBackendTestAdapter(t, manager, runtime, 2, func(browser.BrowserTab) (AgentTurnDriver, error) {
		return &backendTestDriver{startResult: TurnResult{State: TurnFinal, Text: "idle"}}, nil
	})
	owner, _ := managedagent.NewMCPController("owner-idle-expiry")
	spawned, err := manager.Spawn(context.Background(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: "ws_test", Prompt: "idle until expiry",
	}})
	if err != nil {
		t.Fatal(err)
	}
	waitBackendTestState(t, manager, owner, spawned.ID, managedagent.StateIdle)
	now = now.Add(2 * time.Minute)
	if expired := manager.SweepExpired(context.Background()); expired != 1 {
		t.Fatalf("expired=%d want=1", expired)
	}
	snapshot, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || snapshot.State != managedagent.StateExpired {
		t.Fatalf("expired snapshot=%#v err=%v", snapshot, err)
	}
	waitBackendTestRelease(t, runtime, 1)
}

func waitBackendTestRelease(t *testing.T, runtime *backendTestRuntime, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, released := runtime.counts()
		if released == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("asynchronous browser tab release count=%d want=%d", released, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func waitBackendTestState(t *testing.T, manager *managedagent.Manager, owner managedagent.Controller, id managedagent.ID, want managedagent.State) managedagent.Snapshot {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		snapshot, err := manager.Get(context.Background(), owner, id)
		if err == nil && snapshot.State == want {
			return snapshot
		}
		time.Sleep(time.Millisecond)
	}
	snapshot, err := manager.Get(context.Background(), owner, id)
	t.Fatalf("agent %s state=%s err=%v want=%s", id, snapshot.State, err, want)
	return managedagent.Snapshot{}
}
