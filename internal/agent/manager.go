package agent

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"go.mewis.me/codemcp/internal/sequence"
)

const (
	DefaultMaxParallel = 5
	DefaultMaxTerminal = 256
	DefaultMaxAttempts = 3
	DefaultMaxOrphans  = 8
	// Backend calls can ignore context cancellation; keep the number executing
	// and the total outstanding cleanup ownership independently bounded.
	DefaultCleanupWorkers = 8
	// The claimed tool caller must have time to receive the successful
	// agent_complete response before the browser hosting it is closed.
	canonicalCompletionCloseGrace = time.Second
)

var (
	// Terminal results must remain readable after native WebView release
	// for as long as the owning Go runtime is alive. The maxTerminal count
	// still bounds retained records; callers can set a positive TerminalTTL
	// when they need time-based eviction.
	DefaultTerminalTTL          = time.Duration(0)
	DefaultIdleTTL              = 15 * time.Minute
	DefaultPollInterval         = 100 * time.Millisecond
	DefaultStallTimeout         = 10 * time.Minute
	DefaultProviderGraceTimeout = 30 * time.Minute
	DefaultProviderEvidenceTTL  = 30 * time.Second
	DefaultWatchdogInterval     = 5 * time.Second
	DefaultOrphanCleanupTimeout = 5 * time.Second
	DefaultOrphanRetryInterval  = 30 * time.Second
	DefaultRetryBackoff         = 2 * time.Second
	DefaultMaxRetryBackoff      = 30 * time.Second
)

type ManagerOptions struct {
	DefaultBackend       BackendID
	GlobalCapacity       Capacity
	MaxTerminal          int
	TerminalTTL          time.Duration
	IdleTTL              time.Duration
	PollInterval         time.Duration
	ClaimTTL             time.Duration
	StallTimeout         time.Duration
	UnclaimedTimeout     time.Duration
	ProviderGraceTimeout time.Duration
	ProviderEvidenceTTL  time.Duration
	WatchdogInterval     time.Duration
	MaxOrphans           int
	OrphanCleanupTimeout time.Duration
	OrphanRetryInterval  time.Duration
	MaxAttempts          int
	RetryBackoff         time.Duration
	MaxRetryBackoff      time.Duration
	Now                  func() time.Time
}

type ManagedSpawnRequest struct {
	Input    SpawnInput
	ParentID ID
	Depth    int
}

type Manager struct {
	// Lock ordering: Manager.mu protects entries, claim/session authority,
	// activity, completion, and recovery generation. Never acquire it while
	// calling backend/provider operations. A current generation must be fenced
	// under this lock before any later generation can receive claim authority.
	mu sync.RWMutex

	backends      map[BackendID]Backend
	entries       map[ID]*entry
	events        *sequence.Stream[Event]
	terminalOrder []ID
	closed        bool

	defaultBackend       BackendID
	globalCapacity       Capacity
	maxTerminal          int
	terminalTTL          time.Duration
	idleTTL              time.Duration
	pollInterval         time.Duration
	claimTTL             time.Duration
	stallTimeout         time.Duration
	unclaimedTimeout     time.Duration
	providerGraceTimeout time.Duration
	providerEvidenceTTL  time.Duration
	watchdogInterval     time.Duration
	watchdogStop         chan struct{}
	watchdogDone         chan struct{}
	watchdogMaintenance  func()
	recoveryWorkers      sync.WaitGroup
	// Terminal state is published before browser/backend handle cleanup.
	// Shutdown waits for bounded cleanup, including a timeout for stuck hosts.
	terminalCleanupWorkers sync.WaitGroup
	cleanupSlots           chan struct{}
	cleanupOutstanding     atomic.Int64
	cleanupFailure         error
	cleanupJoinStarted     bool
	shutdownDone           chan struct{}
	shutdownError          error
	orphanWorkers          sync.WaitGroup
	orphans                map[string]*orphanAttempt
	terminalRetrySequence  uint64
	maxOrphans             int
	orphanCleanupTimeout   time.Duration
	orphanRetryInterval    time.Duration
	maxAttempts            int
	retryBackoff           time.Duration
	maxRetryBackoff        time.Duration
	now                    func() time.Time
	claimedSessions        map[[32]byte]sessionClaimBinding
}

// SetWatchdogMaintenance registers best-effort external resource reaping.
// The callback runs without holding Manager.mu and must be safe to retry.
// Register before StartWatchdog to avoid replacing an active callback.
func (manager *Manager) SetWatchdogMaintenance(maintenance func()) error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed || manager.watchdogStop != nil {
		return ErrManagerClosed
	}
	manager.watchdogMaintenance = maintenance
	return nil
}

func NewManager(options ManagerOptions) (*Manager, error) {
	if options.GlobalCapacity.MaxParallel == 0 {
		options.GlobalCapacity.MaxParallel = DefaultMaxParallel
	}
	if err := options.GlobalCapacity.Validate(); err != nil {
		return nil, fmt.Errorf("global capacity: %w", err)
	}
	if options.DefaultBackend != "" {
		id, err := NormalizeBackendID(string(options.DefaultBackend))
		if err != nil {
			return nil, fmt.Errorf("default backend: %w", err)
		}
		options.DefaultBackend = id
	}
	if options.MaxTerminal == 0 {
		options.MaxTerminal = DefaultMaxTerminal
	}
	if options.MaxTerminal < 1 {
		return nil, errors.New("max terminal records must be positive")
	}
	if options.TerminalTTL == 0 {
		options.TerminalTTL = DefaultTerminalTTL
	}
	if options.TerminalTTL < 0 {
		return nil, errors.New("terminal ttl cannot be negative")
	}
	if options.IdleTTL == 0 {
		options.IdleTTL = DefaultIdleTTL
	}
	if options.IdleTTL < 0 {
		return nil, errors.New("idle ttl cannot be negative")
	}
	if options.PollInterval == 0 {
		options.PollInterval = DefaultPollInterval
	}
	if options.PollInterval < 0 {
		return nil, errors.New("poll interval cannot be negative")
	}
	if options.ClaimTTL == 0 {
		options.ClaimTTL = DefaultClaimTTL
	}
	if options.ClaimTTL < 0 {
		return nil, errors.New("claim ttl cannot be negative")
	}
	if options.StallTimeout == 0 {
		options.StallTimeout = DefaultStallTimeout
	}
	if options.StallTimeout < 0 {
		return nil, errors.New("stall timeout cannot be negative")
	}
	if options.UnclaimedTimeout == 0 {
		// A backend cannot claim after its initial single-use credential expires.
		options.UnclaimedTimeout = options.ClaimTTL
	}
	if options.UnclaimedTimeout < 0 {
		return nil, errors.New("unclaimed timeout cannot be negative")
	}
	if options.ProviderGraceTimeout == 0 {
		options.ProviderGraceTimeout = DefaultProviderGraceTimeout
	}
	if options.ProviderGraceTimeout < 0 {
		return nil, errors.New("provider grace timeout cannot be negative")
	}
	if options.ProviderEvidenceTTL == 0 {
		options.ProviderEvidenceTTL = DefaultProviderEvidenceTTL
	}
	if options.ProviderEvidenceTTL < 0 {
		return nil, errors.New("provider evidence ttl cannot be negative")
	}
	if options.WatchdogInterval == 0 {
		options.WatchdogInterval = DefaultWatchdogInterval
	}
	if options.WatchdogInterval < 0 {
		return nil, errors.New("watchdog interval cannot be negative")
	}
	if options.MaxOrphans == 0 {
		options.MaxOrphans = DefaultMaxOrphans
	}
	if options.MaxOrphans < 1 || options.MaxOrphans > 64 {
		return nil, errors.New("managed agent orphan ceiling must be between 1 and 64")
	}
	if options.OrphanCleanupTimeout == 0 {
		options.OrphanCleanupTimeout = DefaultOrphanCleanupTimeout
	}
	if options.OrphanCleanupTimeout < 0 {
		return nil, errors.New("managed agent orphan cleanup timeout cannot be negative")
	}
	if options.OrphanRetryInterval == 0 {
		options.OrphanRetryInterval = DefaultOrphanRetryInterval
	}
	if options.OrphanRetryInterval < 0 {
		return nil, errors.New("managed agent orphan retry interval cannot be negative")
	}
	if options.MaxAttempts == 0 {
		options.MaxAttempts = DefaultMaxAttempts
	}
	if options.MaxAttempts < 1 || options.MaxAttempts > 16 {
		return nil, errors.New("max attempts must be between 1 and 16")
	}
	if options.RetryBackoff == 0 {
		options.RetryBackoff = DefaultRetryBackoff
	}
	if options.MaxRetryBackoff == 0 {
		options.MaxRetryBackoff = DefaultMaxRetryBackoff
	}
	if options.RetryBackoff < 0 || options.MaxRetryBackoff < 0 || options.RetryBackoff > options.MaxRetryBackoff {
		return nil, errors.New("retry backoff must be positive and not exceed its cap")
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	return &Manager{
		backends: map[BackendID]Backend{}, entries: map[ID]*entry{},
		events:         newManagerEventStream(),
		defaultBackend: options.DefaultBackend, globalCapacity: options.GlobalCapacity,
		maxTerminal: options.MaxTerminal, terminalTTL: options.TerminalTTL,
		idleTTL: options.IdleTTL, pollInterval: options.PollInterval, claimTTL: options.ClaimTTL,
		stallTimeout: options.StallTimeout, unclaimedTimeout: options.UnclaimedTimeout,
		providerGraceTimeout: options.ProviderGraceTimeout, providerEvidenceTTL: options.ProviderEvidenceTTL,
		watchdogInterval: options.WatchdogInterval, maxAttempts: options.MaxAttempts,
		cleanupSlots: make(chan struct{}, DefaultCleanupWorkers),
		maxOrphans:   options.MaxOrphans, orphanCleanupTimeout: options.OrphanCleanupTimeout,
		orphanRetryInterval: options.OrphanRetryInterval, orphans: map[string]*orphanAttempt{},
		retryBackoff: options.RetryBackoff, maxRetryBackoff: options.MaxRetryBackoff,
		now: options.Now, claimedSessions: map[[32]byte]sessionClaimBinding{},
	}, nil
}

func (manager *Manager) RegisterBackend(backend Backend) error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	if backend == nil {
		return errors.New("managed agent backend is required")
	}
	id, err := NormalizeBackendID(string(backend.ID()))
	if err != nil {
		return err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return ErrManagerClosed
	}
	if _, exists := manager.backends[id]; exists {
		return fmt.Errorf("managed agent backend %q is already registered", id)
	}
	manager.backends[id] = backend
	return nil
}

func (manager *Manager) Configure(defaultBackend BackendID, globalCapacity Capacity) error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	if defaultBackend != "" {
		normalized, err := NormalizeBackendID(string(defaultBackend))
		if err != nil {
			return fmt.Errorf("default backend: %w", err)
		}
		defaultBackend = normalized
	}
	if globalCapacity.MaxParallel == 0 {
		globalCapacity.MaxParallel = DefaultMaxParallel
	}
	if err := globalCapacity.Validate(); err != nil {
		return fmt.Errorf("global capacity: %w", err)
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return ErrManagerClosed
	}
	manager.defaultBackend = defaultBackend
	manager.globalCapacity = globalCapacity
	return nil
}

// WaitBackendRunnable lets an asynchronous backend defer externally visible
// work until Spawn has installed its handle and advanced the managed record out
// of the starting state.
func (manager *Manager) WaitBackendRunnable(ctx context.Context, id ID) error {
	return manager.WaitBackendAttemptRunnable(ctx, id, 0)
}

// WaitBackendAttemptRunnable rejects callbacks from earlier generations before
// an asynchronous backend can acquire or mutate a resource. Generation zero
// preserves the existing non-attempt-aware test/adapter contract.
func (manager *Manager) WaitBackendAttemptRunnable(ctx context.Context, id ID, generation uint64) error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	if err := ValidateID(id); err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		manager.mu.RLock()
		item := manager.entries[id]
		if item == nil {
			manager.mu.RUnlock()
			return ErrAgentNotFound
		}
		state := item.record.State
		currentGeneration := item.record.AttemptGeneration
		recovering := item.record.RecoveryState != RecoveryNone
		notify := item.notify
		manager.mu.RUnlock()
		if generation != 0 && generation != currentGeneration {
			return ErrClaimRejected
		}
		switch state {
		case StateStarting:
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-notify:
				continue
			}
		case StateWorking, StateIdle, StateCompletionPending:
			if recovering {
				if generation != 0 {
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-notify:
						continue
					}
				}
				return ErrClaimRejected
			}
			return nil
		default:
			if state.Terminal() {
				return fmt.Errorf("managed agent became terminal before backend start: %s", state)
			}
			return fmt.Errorf("managed agent backend cannot start from state %s", state)
		}
	}
}

func (manager *Manager) Spawn(ctx context.Context, controller Controller, request ManagedSpawnRequest) (Snapshot, error) {
	if manager == nil {
		return Snapshot{}, errors.New("managed agent manager is unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := controller.Validate(); err != nil {
		return Snapshot{}, err
	}
	input, err := NormalizeSpawnInput(request.Input)
	if err != nil {
		return Snapshot{}, err
	}
	if request.Depth == 0 {
		request.Depth = 1
	}
	if err := ValidateDelegation(request.ParentID, request.Depth); err != nil {
		return Snapshot{}, err
	}

	manager.mu.RLock()
	if manager.closed {
		manager.mu.RUnlock()
		return Snapshot{}, ErrManagerClosed
	}
	backends := make(map[BackendID]Backend, len(manager.backends))
	for id, backend := range manager.backends {
		backends[id] = backend
	}
	defaultBackend := manager.defaultBackend
	manager.mu.RUnlock()

	backend, readiness, err := ResolveBackend(ctx, backends, input.Backend, defaultBackend)
	if err != nil {
		return Snapshot{}, err
	}
	backendID, _ := NormalizeBackendID(string(backend.ID()))
	if input.EffortLevel != 0 && backendID != "chatgpt-web" {
		return Snapshot{}, errors.New("effort_level requires the ChatGPT Web backend")
	}
	_, err = EffectiveCapacity(manager.globalCapacity, readiness.Capacity)
	if err != nil {
		return Snapshot{}, err
	}
	id, err := NewID()
	if err != nil {
		return Snapshot{}, err
	}
	now := manager.now().UTC()
	record := Record{
		ID: id, Backend: backendID, WorkspaceID: input.WorkspaceID,
		ParentID: request.ParentID, Depth: request.Depth, Model: input.Model,
		State:             StateStarting,
		AttemptGeneration: 1,
		CreatedAt:         now, UpdatedAt: now, Turn: 0, Revision: 1, Owner: controller,
	}
	item := newEntry(record, backend, manager.publishAgentLocked)
	item.originalSpawn = input

	manager.mu.Lock()
	manager.pruneTerminalLocked(now)
	if manager.closed {
		manager.mu.Unlock()
		return Snapshot{}, ErrManagerClosed
	}
	if manager.activeCountLocked() >= manager.globalCapacity.MaxParallel {
		manager.mu.Unlock()
		return Snapshot{}, fmt.Errorf("%w: global limit %d", ErrCapacityReached, manager.globalCapacity.MaxParallel)
	}
	// Logical terminalization cannot free physical backend capacity before
	// its cleanup completes. Reserve a future disposal slot for every live
	// attempt; otherwise a backend ignoring ctx could accumulate infinitely
	// many orphaned native resources under rapid spawn/cancel churn.
	if int(manager.cleanupOutstanding.Load())+manager.activeCountLocked() >= MaxParallelLimit {
		manager.mu.Unlock()
		return Snapshot{}, fmt.Errorf("%w: backend cleanup is saturated", ErrCapacityReached)
	}
	backendLimit := readiness.Capacity.MaxParallel
	if manager.backendActiveCountLocked(backendID) >= backendLimit {
		manager.mu.Unlock()
		return Snapshot{}, fmt.Errorf("%w: backend %s limit %d", ErrCapacityReached, backendID, backendLimit)
	}
	manager.entries[id] = item
	manager.publishAgentLocked(item)
	manager.mu.Unlock()

	spawnRequest := BackendSpawnRequest{
		AgentID: id, AttemptGeneration: 1, WorkspaceID: input.WorkspaceID, Prompt: input.Prompt,
		Model:       input.Model,
		EffortLevel: input.EffortLevel,
		ParentID:    request.ParentID, Depth: request.Depth,
	}
	handle, spawnErr := backend.Spawn(ctx, spawnRequest)
	now = manager.now()
	manager.mu.Lock()
	current := manager.entries[id]
	if current == nil {
		job := manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle, cancelFirst: true})
		manager.mu.Unlock()
		manager.launchCleanup(job)
		return Snapshot{}, ErrAgentNotFound
	}
	// A concurrent Cancel or Shutdown wins while Spawn is outside the lock.
	// Never replace its terminal state/error with a late backend failure,
	// and still reclaim a handle returned by the losing Spawn attempt.
	if current.record.State.Terminal() {
		snapshot := current.record.Snapshot()
		job := manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle, cancelFirst: true})
		manager.mu.Unlock()
		manager.launchCleanup(job)
		return snapshot, fmt.Errorf("managed agent terminated during spawn: %s", snapshot.State)
	}
	if spawnErr != nil {
		_ = manager.markTerminalLocked(current, StateFailed, "", BoundError(spawnErr), now)
		snapshot := current.record.Snapshot()
		job := manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle, cancelFirst: true})
		manager.mu.Unlock()
		manager.launchCleanup(job)
		return snapshot, fmt.Errorf("spawn managed agent: %w", spawnErr)
	}
	if handle == nil {
		nilHandleErr := errors.New("managed agent backend returned nil handle")
		_ = manager.markTerminalLocked(current, StateFailed, "", nilHandleErr.Error(), now)
		snapshot := current.record.Snapshot()
		manager.mu.Unlock()
		return snapshot, nilHandleErr
	}
	current.handle = handle
	current.record.Turn = 1
	current.record.AttemptStartedAt = now.UTC()
	if err := current.transitionLocked(StateWorking, now); err != nil {
		job := manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle, cancelFirst: true})
		manager.mu.Unlock()
		manager.launchCleanup(job)
		return Snapshot{}, err
	}
	snapshot := current.record.Snapshot()
	manager.mu.Unlock()
	return snapshot, nil
}

func (manager *Manager) Get(ctx context.Context, controller Controller, id ID) (Snapshot, error) {
	if manager == nil {
		return Snapshot{}, errors.New("managed agent manager is unavailable")
	}
	if err := controller.Validate(); err != nil {
		return Snapshot{}, err
	}
	if err := ValidateID(id); err != nil {
		return Snapshot{}, err
	}
	if err := manager.refresh(ctx, controller, id); err != nil && !errors.Is(err, ErrAgentNotFound) {
		return Snapshot{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.pruneTerminalLocked(manager.now())
	item, err := manager.authorizedEntryLocked(controller, id)
	if err != nil {
		return Snapshot{}, err
	}
	return item.record.Snapshot(), nil
}

func (manager *Manager) List(ctx context.Context, controller Controller) ([]Snapshot, error) {
	if manager == nil {
		return nil, errors.New("managed agent manager is unavailable")
	}
	if err := controller.Validate(); err != nil {
		return nil, err
	}
	manager.mu.RLock()
	ids := make([]ID, 0, len(manager.entries))
	for id, item := range manager.entries {
		if controller.CanControl(item.record.Owner) {
			ids = append(ids, id)
		}
	}
	manager.mu.RUnlock()
	for _, id := range ids {
		_ = manager.refresh(ctx, controller, id)
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.pruneTerminalLocked(manager.now())
	result := make([]Snapshot, 0, len(ids))
	for _, item := range manager.entries {
		if controller.CanControl(item.record.Owner) {
			result = append(result, item.record.Snapshot())
		}
	}
	sortSnapshots(result)
	return result, nil
}

func (manager *Manager) Send(ctx context.Context, controller Controller, id ID, message Message) (Snapshot, error) {
	if manager == nil {
		return Snapshot{}, errors.New("managed agent manager is unavailable")
	}
	if err := controller.Validate(); err != nil {
		return Snapshot{}, err
	}
	if err := message.Validate(); err != nil {
		return Snapshot{}, err
	}
	manager.mu.Lock()
	item, err := manager.authorizedEntryLocked(controller, id)
	if err != nil {
		manager.mu.Unlock()
		return Snapshot{}, err
	}
	if item.record.RecoveryState != RecoveryNone {
		manager.mu.Unlock()
		return Snapshot{}, fmt.Errorf("%w: recovering attempt %d", ErrAgentBusy, item.record.AttemptGeneration)
	}
	if item.record.State != StateIdle {
		state := item.record.State
		manager.mu.Unlock()
		if state.Terminal() || state == StateCompletionPending || state == StateWorking || state == StateStarting {
			return Snapshot{}, fmt.Errorf("%w: state %s", ErrAgentBusy, state)
		}
		return Snapshot{}, fmt.Errorf("%w: state %s", ErrAgentNotIdle, state)
	}
	backend, handle := item.backend, item.handle
	generation := item.record.AttemptGeneration
	item.record.Turn++
	if err := item.transitionLocked(StateWorking, manager.now()); err != nil {
		manager.mu.Unlock()
		return Snapshot{}, err
	}
	started := item.record.Snapshot()
	manager.mu.Unlock()

	if err := backend.Send(ctx, handle, message); err != nil {
		manager.failBackend(id, item, generation, err)
		return Snapshot{}, fmt.Errorf("send managed agent message: %w", err)
	}
	return started, nil
}

func (manager *Manager) Cancel(ctx context.Context, controller Controller, id ID) (Snapshot, error) {
	if manager == nil {
		return Snapshot{}, errors.New("managed agent manager is unavailable")
	}
	if err := controller.Validate(); err != nil {
		return Snapshot{}, err
	}
	manager.mu.Lock()
	item, err := manager.authorizedEntryLocked(controller, id)
	if err != nil {
		manager.mu.Unlock()
		return Snapshot{}, err
	}
	if item.record.State.Terminal() {
		snapshot := item.record.Snapshot()
		manager.mu.Unlock()
		return snapshot, nil
	}
	backend, handle := item.backend, item.handle
	if err := manager.markTerminalLocked(item, StateCancelled, item.record.Result, item.record.Error, manager.now()); err != nil {
		manager.mu.Unlock()
		return Snapshot{}, err
	}
	job := manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle, cancelFirst: true})
	snapshot := item.record.Snapshot()
	manager.mu.Unlock()
	manager.launchCleanup(job)
	return snapshot, nil
}

func (manager *Manager) refresh(ctx context.Context, controller Controller, id ID) error {
	if ctx == nil {
		ctx = context.Background()
	}
	manager.mu.RLock()
	item, err := manager.authorizedEntryLocked(controller, id)
	if err != nil {
		manager.mu.RUnlock()
		return err
	}
	if item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone || item.record.State == StateStarting || item.handle == nil {
		manager.mu.RUnlock()
		return nil
	}
	backend, handle := item.backend, item.handle
	generation := item.record.AttemptGeneration
	manager.mu.RUnlock()

	snapshot, err := backend.Snapshot(ctx, handle)
	if err != nil {
		manager.failBackend(id, item, generation, err)
		return nil
	}
	snapshot, err = NormalizeBackendSnapshot(snapshot)
	if err != nil {
		manager.failBackend(id, item, generation, err)
		return nil
	}
	return manager.applyBackendSnapshot(id, item, generation, snapshot)
}

// ObserveBackendFinal is a trusted backend notification that its current
// assistant turn has finished. It cannot make a working agent terminal: only
// an already accepted, generation-matched completion_pending can transition.
// This avoids waiting for another agent_wait/agent_status poll to discover
// the final backend snapshot and release the terminal state.
func (manager *Manager) ObserveBackendFinal(id ID, generation uint64) error {
	if manager == nil || generation == 0 {
		return nil
	}
	manager.mu.RLock()
	item := manager.entries[id]
	if manager.closed || item == nil || item.record.AttemptGeneration != generation ||
		item.record.State != StateCompletionPending || item.record.RecoveryState != RecoveryNone || item.handle == nil {
		manager.mu.RUnlock()
		return nil
	}
	backend, handle := item.backend, item.handle
	manager.mu.RUnlock()
	snapshot, err := backend.Snapshot(context.Background(), handle)
	if err != nil {
		return err
	}
	snapshot, err = NormalizeBackendSnapshot(snapshot)
	if err != nil {
		return err
	}
	if snapshot.Phase != BackendPhaseIdle {
		return nil
	}
	return manager.applyBackendSnapshot(id, item, generation, snapshot)
}

func (manager *Manager) applyBackendSnapshot(id ID, expected *entry, generation uint64, snapshot BackendSnapshot) error {
	now := manager.now()
	manager.mu.Lock()
	item := manager.entries[id]
	if manager.closed || item == nil || item != expected || item.record.AttemptGeneration != generation ||
		item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone {
		manager.mu.Unlock()
		return nil
	}
	backend, handle := item.backend, item.handle
	closeHandle := false
	asyncTerminalClose := false
	switch snapshot.Phase {
	case BackendPhaseWorking:
		if item.record.State == StateIdle {
			if err := item.transitionLocked(StateWorking, now); err != nil {
				manager.mu.Unlock()
				return err
			}
		}
	case BackendPhaseIdle:
		if item.record.State == StateCompletionPending {
			if item.pendingTerminal == "" {
				manager.mu.Unlock()
				return errors.New("completion-pending agent has no pending terminal status")
			}
			if err := manager.markTerminalResultLocked(item, item.pendingTerminal, snapshot.Result, snapshot.ResultFormat, snapshot.Error, now); err != nil {
				manager.mu.Unlock()
				return err
			}
			closeHandle = true
			asyncTerminalClose = true
		} else {
			changed := item.record.Result != snapshot.Result || item.record.ResultFormat != snapshot.ResultFormat || item.record.Error != snapshot.Error
			item.record.Result = BoundResult(snapshot.Result)
			item.record.ResultFormat = BoundResultFormat(snapshot.Result, snapshot.ResultFormat)
			item.record.Error = BoundErrorText(snapshot.Error)
			if item.record.State == StateWorking {
				if err := item.transitionLocked(StateIdle, now); err != nil {
					manager.mu.Unlock()
					return err
				}
			} else if changed {
				item.changedLocked(now)
			}
		}
	case BackendPhaseFailed:
		if err := manager.markTerminalResultLocked(item, StateFailed, snapshot.Result, snapshot.ResultFormat, snapshot.Error, now); err != nil {
			manager.mu.Unlock()
			return err
		}
		closeHandle = true
	}
	if closeHandle && handle != nil && asyncTerminalClose {
		manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle})
	} else if closeHandle && handle != nil {
		manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle})
	}
	manager.mu.Unlock()
	if closeHandle && handle != nil {
		if asyncTerminalClose {
			manager.launchTerminalCleanup(id, backend, handle, 0)
		} else {
			manager.launchCleanup(cleanupJob{id: id, backend: backend, handle: handle})
		}
	}
	return nil
}

// launchTerminalCleanup is called after its worker has been registered with
// terminalCleanupWorkers under manager.mu. The optional grace is only for
// canonical tool completions; it does not delay state publication or polling.
func (manager *Manager) launchTerminalCleanup(id ID, backend Backend, handle Handle, grace time.Duration) {
	manager.launchCleanup(cleanupJob{id: id, backend: backend, handle: handle, grace: grace, tracked: true})
}

func (manager *Manager) failBackend(id ID, expected *entry, generation uint64, failure error) {
	manager.mu.Lock()
	item := manager.entries[id]
	if item == nil || item != expected || item.record.AttemptGeneration != generation ||
		item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone {
		manager.mu.Unlock()
		return
	}
	backend, handle := item.backend, item.handle
	_ = manager.markTerminalLocked(item, StateFailed, item.record.Result, BoundError(failure), manager.now())
	job := manager.registerCleanupLocked(cleanupJob{id: id, backend: backend, handle: handle})
	manager.mu.Unlock()
	manager.launchCleanup(job)
}

func (manager *Manager) annotateTerminalError(id ID, failure error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[id]
	if item == nil || !item.record.State.Terminal() {
		return
	}
	value := BoundError(failure)
	if value == "" || value == item.record.Error {
		return
	}
	if item.record.Error != "" {
		// Preserve the winning terminal reason when cleanup fails later.
		value = BoundErrorText(item.record.Error + "; physical cleanup: " + value)
	}
	item.record.Error = value
	item.changedLocked(manager.now())
}

func (manager *Manager) SweepExpired(ctx context.Context) int {
	if ctx == nil {
		ctx = context.Background()
	}
	if manager == nil {
		return 0
	}
	now := manager.now()
	var closings []cleanupJob
	manager.mu.Lock()
	expired := 0
	for _, item := range manager.entries {
		if (item.record.State != StateIdle && item.record.State != StateCompletionPending) || manager.idleTTL <= 0 || now.Sub(item.record.UpdatedAt) < manager.idleTTL {
			continue
		}
		backend, handle := item.backend, item.handle
		if manager.markTerminalLocked(item, StateExpired, item.record.Result, item.record.Error, now) == nil {
			expired++
			if handle != nil {
				closings = append(closings, manager.registerCleanupLocked(cleanupJob{
					id: item.record.ID, backend: backend, handle: handle, cancelFirst: true,
				}))
			}
		}
	}
	manager.pruneTerminalLocked(now)
	manager.mu.Unlock()
	for _, item := range closings {
		manager.launchCleanup(item)
	}
	return expired
}

// Shutdown prevents new managed agents from starting, terminalizes every live
// agent, revokes child claims and bindings, and releases all backend handles.
// Terminal records remain readable until normal retention pruning removes them.
func (manager *Manager) Shutdown(ctx context.Context) error {
	if manager == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var closings []cleanupJob

	manager.mu.Lock()
	if manager.closed {
		done := manager.shutdownDone
		manager.mu.Unlock()
		if done != nil {
			if err := waitShutdownChannel(ctx, done, manager.orphanCleanupTimeout); err != nil {
				return fmt.Errorf("managed agent shutdown is in progress: %w", err)
			}
		}
		manager.mu.RLock()
		defer manager.mu.RUnlock()
		return manager.shutdownError
	}
	manager.closed = true
	manager.shutdownDone = make(chan struct{})
	var shutdownErr error
	defer func() {
		manager.mu.Lock()
		manager.shutdownError = shutdownErr
		close(manager.shutdownDone)
		manager.mu.Unlock()
	}()
	for _, item := range manager.entries {
		if item.recoveryCancel != nil {
			item.recoveryCancel()
		}
	}
	if manager.watchdogStop != nil {
		close(manager.watchdogStop)
	}
	watchdogDone := manager.watchdogDone
	manager.mu.Unlock()
	// The watchdog cannot publish another recovery revision after shutdown
	// begins. Join its goroutine before terminalizing or closing the stream.
	if watchdogDone != nil {
		shutdownErr = errors.Join(shutdownErr, waitShutdownChannel(ctx, watchdogDone, manager.orphanCleanupTimeout))
	}
	recoveryDone := make(chan struct{})
	go func() { manager.recoveryWorkers.Wait(); close(recoveryDone) }()
	shutdownErr = errors.Join(shutdownErr, waitShutdownChannel(ctx, recoveryDone, manager.orphanCleanupTimeout))
	manager.mu.Lock()
	now := manager.now()
	for _, item := range manager.entries {
		if item.record.State.Terminal() {
			continue
		}
		if item.handle != nil {
			closings = append(closings, manager.registerCleanupLocked(cleanupJob{
				id: item.record.ID, backend: item.backend, handle: item.handle, cancelFirst: true,
			}))
		}
		_ = manager.markTerminalLocked(item, StateCancelled, item.record.Result, "runtime shutdown", now)
	}
	for _, item := range manager.entries {
		item.claim = claimState{}
		item.hasClaimedSession = false
		item.claimedSession = [32]byte{}
	}
	clear(manager.claimedSessions)
	// No future additions are allowed to the shutdown join counter. A late
	// Spawn return still gets bounded physical cleanup, but cannot make the
	// already-running WaitGroup.Wait invalid.
	manager.cleanupJoinStarted = true
	manager.mu.Unlock()

	for _, item := range closings {
		manager.launchCleanup(item)
	}
	shutdownErr = errors.Join(shutdownErr, manager.waitTerminalCleanup(ctx))
	shutdownErr = errors.Join(shutdownErr, manager.drainOrphans(ctx))
	manager.events.Close()
	return shutdownErr
}
