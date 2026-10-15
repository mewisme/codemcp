package backgrounddelivery

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/idgen"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/sequence"
	statepkg "go.mewis.me/codemcp/internal/state"
)

const (
	defaultRetention               = time.Hour
	defaultMaxDeliveries           = 512
	defaultMaxPerOwner             = 64
	defaultRecentTerminals         = 256
	defaultRecentTTL               = 10 * time.Minute
	defaultMaxRegistrations        = 512
	defaultRegistrationTTL         = 7 * 24 * time.Hour
	defaultTerminalRetryInterval   = 100 * time.Millisecond
	defaultMaxTerminalRetryBackoff = 5 * time.Second
	defaultObserverBuffer          = 64
	storeVersion                   = 1
)

var ErrUnauthorized = errors.New("background delivery scope is unauthorized")

var (
	ErrDeliveryNotFound   = errors.New("background delivery was not found")
	ErrDeliveryClaimed    = errors.New("background delivery is already claimed")
	ErrDeliverySuppressed = errors.New("background delivery was suppressed")
	ErrReceiptMismatch    = errors.New("background delivery receipt does not match")
)

type DeliveryState string

const (
	DeliveryPending      DeliveryState = "pending"
	DeliveryClaimed      DeliveryState = "claimed"
	DeliveryCommitted    DeliveryState = "committed"
	DeliveryAcknowledged DeliveryState = "acknowledged"
	DeliverySuppressed   DeliveryState = "suppressed"
	DeliveryDeadLetter   DeliveryState = "dead_letter"
)

type Owner struct {
	ID         string `json:"id"`
	Generation string `json:"generation"`
}

func (o Owner) Valid() bool {
	return strings.TrimSpace(o.ID) != "" && strings.TrimSpace(o.Generation) != ""
}

func DeriveOwner(subject, organization, generation string) Owner {
	subject = strings.TrimSpace(subject)
	organization = strings.TrimSpace(organization)
	generation = strings.TrimSpace(generation)
	if subject == "" || generation == "" {
		return Owner{}
	}
	return Owner{
		ID:         digest("owner", organization, subject),
		Generation: digest("generation", generation),
	}
}

func digest(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:])[:24]
}

type ownerContextKey struct{}

func WithOwner(ctx context.Context, owner Owner) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	owner.ID = strings.TrimSpace(owner.ID)
	owner.Generation = strings.TrimSpace(owner.Generation)
	return context.WithValue(ctx, ownerContextKey{}, owner)
}

func OwnerFromContext(ctx context.Context) Owner {
	if ctx == nil {
		return Owner{}
	}
	owner, _ := ctx.Value(ownerContextKey{}).(Owner)
	owner.ID = strings.TrimSpace(owner.ID)
	owner.Generation = strings.TrimSpace(owner.Generation)
	return owner
}

type Registration struct {
	WorkspaceID string `json:"workspace_id"`
	ProcessID   string `json:"process_id"`
	ExecutionID string `json:"execution_id,omitempty"`
	TaskID      string `json:"task_id,omitempty"`
	CallID      string `json:"call_id,omitempty"`
	Owner       Owner  `json:"owner"`
}

type Delivery struct {
	ID              string                                `json:"id"`
	WorkspaceID     string                                `json:"workspace_id"`
	OwnerID         string                                `json:"owner_id"`
	OwnerGeneration string                                `json:"owner_generation"`
	ProcessID       string                                `json:"process_id"`
	ExecutionID     string                                `json:"execution_id,omitempty"`
	TaskID          string                                `json:"task_id,omitempty"`
	CallID          string                                `json:"call_id,omitempty"`
	Status          string                                `json:"status"`
	Reason          shellruntime.BackgroundTerminalReason `json:"reason"`
	ExitCode        *int                                  `json:"exit_code,omitempty"`
	Signal          *string                               `json:"signal,omitempty"`
	TimedOut        bool                                  `json:"timed_out,omitempty"`
	StartedAt       string                                `json:"started_at"`
	FinishedAt      string                                `json:"finished_at"`
	CreatedAt       time.Time                             `json:"created_at"`
	ExpiresAt       time.Time                             `json:"expires_at"`
	State           DeliveryState                         `json:"state"`
	Claimant        string                                `json:"claimant,omitempty"`
	Receipt         string                                `json:"receipt,omitempty"`
	ClaimedAt       *time.Time                            `json:"claimed_at,omitempty"`
	CommittedAt     *time.Time                            `json:"committed_at,omitempty"`
	AcknowledgedAt  *time.Time                            `json:"acknowledged_at,omitempty"`
	SuppressedAt    *time.Time                            `json:"suppressed_at,omitempty"`
	Attempts        int                                   `json:"attempts,omitempty"`
	LastAttemptAt   *time.Time                            `json:"last_attempt_at,omitempty"`
	DeadLetteredAt  *time.Time                            `json:"dead_lettered_at,omitempty"`
}

type DeliverySubscription = sequence.Subscription[Delivery]
type DeliverySnapshot = sequence.Snapshot[Delivery]

type ClaimResult struct {
	Delivery         Delivery `json:"delivery"`
	Receipt          string   `json:"receipt,omitempty"`
	Acquired         bool     `json:"acquired"`
	AlreadyDelivered bool     `json:"already_delivered"`
}

type RecoveryResult struct {
	Delivery         Delivery `json:"delivery"`
	Consumed         bool     `json:"consumed"`
	AlreadyDelivered bool     `json:"already_delivered"`
}

type terminalRecord struct {
	event      shellruntime.BackgroundWorkTerminalEvent
	receivedAt time.Time
}

type storeFile struct {
	Version       int                  `json:"version"`
	Deliveries    []Delivery           `json:"deliveries"`
	Registrations []storedRegistration `json:"registrations,omitempty"`
}

type storedRegistration struct {
	Registration Registration `json:"registration"`
	RegisteredAt time.Time    `json:"registered_at"`
}

type terminalRetry struct {
	event    shellruntime.BackgroundWorkTerminalEvent
	next     time.Time
	attempts int
}

type continuationRegistration struct {
	WorkspaceID string
	Owner       Owner
	AdapterID   string
	Registered  time.Time
}

type Diagnostics struct {
	Pending                 int    `json:"pending"`
	Claimed                 int    `json:"claimed"`
	Retrying                int    `json:"retrying"`
	DeadLetters             int    `json:"dead_letters"`
	Committed               int    `json:"committed"`
	Acknowledged            int    `json:"acknowledged"`
	Suppressed              int    `json:"suppressed"`
	OldestPendingAgeMS      int64  `json:"oldest_pending_age_ms,omitempty"`
	OldestRetryAgeMS        int64  `json:"oldest_retry_age_ms,omitempty"`
	OldestDeadLetterAgeMS   int64  `json:"oldest_dead_letter_age_ms,omitempty"`
	Subscribers             int    `json:"subscribers"`
	OverflowDropped         uint64 `json:"overflow_dropped"`
	ContinuationAdapters    int    `json:"continuation_adapters"`
	ContinuationOwners      int    `json:"continuation_owners"`
	OldestContinuationAgeMS int64  `json:"oldest_continuation_age_ms,omitempty"`
	PersistenceFailures     int64  `json:"persistence_failures,omitempty"`
	TerminalRetryPending    int    `json:"terminal_retry_pending,omitempty"`
	TerminalRetryAttempts   int64  `json:"terminal_retry_attempts,omitempty"`
	TerminalRetryOverflow   int64  `json:"terminal_retry_overflow,omitempty"`
	TerminalSourceOverflows int64  `json:"terminal_source_overflows,omitempty"`
	Registrations           int    `json:"registrations,omitempty"`
}

type Broker struct {
	processes               *shellruntime.ProcessManager
	sub                     *shellruntime.BackgroundWorkTerminalSubscription
	mu                      sync.Mutex
	registrations           map[string]Registration
	registeredAt            map[string]time.Time
	deliveries              map[string]Delivery
	order                   []string
	byOwner                 map[string][]string
	recent                  map[string]terminalRecord
	recentOrder             []string
	retention               time.Duration
	maxDeliveries           int
	maxPerOwner             int
	closed                  chan struct{}
	closeOnce               sync.Once
	wg                      sync.WaitGroup
	events                  *sequence.Stream[Delivery]
	storePath               string
	persistFailures         int64
	persistWrite            func(string, []byte, os.FileMode) error
	continuations           map[string]continuationRegistration
	terminalRetries         map[string]terminalRetry
	terminalRetryAttempts   int64
	terminalRetryOverflow   int64
	terminalSourceOverflows int64
}

func New(processes *shellruntime.ProcessManager) *Broker {
	b := newBroker(processes, "")
	b.start()
	return b
}

func NewPersistent(processes *shellruntime.ProcessManager, path string) (*Broker, error) {
	b := newBroker(processes, strings.TrimSpace(path))
	if err := b.load(); err != nil {
		return nil, err
	}
	b.start()
	return b, nil
}

func newBroker(processes *shellruntime.ProcessManager, storePath string) *Broker {
	return &Broker{
		processes:       processes,
		registrations:   map[string]Registration{},
		registeredAt:    map[string]time.Time{},
		deliveries:      map[string]Delivery{},
		byOwner:         map[string][]string{},
		recent:          map[string]terminalRecord{},
		retention:       defaultRetention,
		maxDeliveries:   defaultMaxDeliveries,
		maxPerOwner:     defaultMaxPerOwner,
		closed:          make(chan struct{}),
		events:          sequence.New[Delivery](defaultMaxDeliveries, defaultObserverBuffer, nil),
		storePath:       storePath,
		persistWrite:    statepkg.WriteFileAtomic,
		continuations:   map[string]continuationRegistration{},
		terminalRetries: map[string]terminalRetry{},
	}
}

func (b *Broker) start() {
	if b == nil || b.processes == nil {
		return
	}
	sub, recent := b.processes.SubscribeTerminalSnapshot()
	b.mu.Lock()
	b.sub = sub
	b.mu.Unlock()
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		b.consume(sub, recent)
	}()
}

func (b *Broker) Close() {
	if b == nil {
		return
	}
	b.closeOnce.Do(func() {
		close(b.closed)
		b.mu.Lock()
		sub := b.sub
		b.mu.Unlock()
		if b.processes != nil && sub != nil {
			b.processes.UnsubscribeTerminal(sub)
		}
		b.wg.Wait()
		if b.events != nil {
			b.events.Close()
		}
	})
}

func (b *Broker) Subscribe() chan Delivery {
	return b.SubscribeDetailed().Events
}

func (b *Broker) SubscribeDetailed() *DeliverySubscription {
	sub, _ := b.SubscribeSnapshot(0)
	return sub
}

func (b *Broker) SubscribeSnapshot(recentLimit int) (*DeliverySubscription, DeliverySnapshot) {
	if b == nil || b.events == nil {
		var stream *sequence.Stream[Delivery]
		return stream.Subscribe(nil, recentLimit)
	}
	return b.events.Subscribe(nil, recentLimit)
}

func (b *Broker) Unsubscribe(ch chan Delivery) {
	if b == nil || b.events == nil || ch == nil {
		return
	}
	b.events.UnsubscribeEvents(ch)
}

func (b *Broker) UnsubscribeDetailed(sub *DeliverySubscription) {
	if b != nil && b.events != nil {
		b.events.Unsubscribe(sub)
	}
}

func (b *Broker) consume(sub *shellruntime.BackgroundWorkTerminalSubscription, recent []shellruntime.BackgroundWorkTerminalEvent) {
	if b == nil || sub == nil {
		return
	}
	ticker := time.NewTicker(defaultTerminalRetryInterval)
	defer ticker.Stop()
	for _, event := range recent {
		b.acceptTerminalEvent(event)
	}
	for {
		select {
		case event, ok := <-sub.Events:
			if !ok {
				return
			}
			b.acceptTerminalEvent(event)
		case _, ok := <-sub.Overflow:
			if !ok {
				return
			}
			b.mu.Lock()
			b.terminalSourceOverflows++
			b.mu.Unlock()
			// Resubscribe before dropping the previous stream. Atomic replay
			// provides the events that raced the transition; reconciliation
			// checks durable in-flight registrations older than replay bounds.
			next, snapshot := b.processes.SubscribeTerminalSnapshot()
			b.mu.Lock()
			select {
			case <-b.closed:
				b.mu.Unlock()
				b.processes.UnsubscribeTerminal(next)
				return
			default:
			}
			b.sub = next
			b.mu.Unlock()
			b.processes.UnsubscribeTerminal(sub)
			sub = next
			for _, event := range snapshot {
				b.acceptTerminalEvent(event)
			}
			b.reconcileUnobservedTerminals()
		case now := <-ticker.C:
			b.retryTerminalEvents(now)
		case <-b.closed:
			return
		}
	}
}

func (b *Broker) RegisterStart(value Registration) bool {
	if b == nil {
		return false
	}
	value.WorkspaceID = strings.TrimSpace(value.WorkspaceID)
	value.ProcessID = strings.TrimSpace(value.ProcessID)
	value.ExecutionID = strings.TrimSpace(value.ExecutionID)
	value.TaskID = strings.TrimSpace(value.TaskID)
	value.CallID = strings.TrimSpace(value.CallID)
	value.Owner.ID = strings.TrimSpace(value.Owner.ID)
	value.Owner.Generation = strings.TrimSpace(value.Owner.Generation)
	if value.WorkspaceID == "" || value.ProcessID == "" || !value.Owner.Valid() {
		return false
	}
	now := time.Now().UTC()
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(now)
	if prior, ok := b.registrations[value.ProcessID]; ok {
		// A process ID cannot be transferred to a different owner, workspace,
		// or execution by a replayed registration.
		return prior.WorkspaceID == value.WorkspaceID && prior.Owner == value.Owner &&
			prior.ExecutionID == value.ExecutionID &&
			(value.CallID == "" || prior.CallID == value.CallID)
	}
	for _, delivery := range b.deliveries {
		if delivery.ProcessID == value.ProcessID {
			return delivery.WorkspaceID == value.WorkspaceID &&
				delivery.OwnerID == value.Owner.ID &&
				delivery.OwnerGeneration == value.Owner.Generation &&
				(value.ExecutionID == "" || delivery.ExecutionID == value.ExecutionID)
		}
	}
	if len(b.registrations) >= defaultMaxRegistrations {
		return false
	}
	b.registrations[value.ProcessID] = value
	b.registeredAt[value.ProcessID] = now
	if recent, ok := b.recent[value.ProcessID]; ok {
		if !terminalMatchesRegistration(recent.event, value) {
			delete(b.registrations, value.ProcessID)
			delete(b.registeredAt, value.ProcessID)
			return false
		}
		delivery, created := b.materializeLocked(value, recent.event, now)
		delete(b.recent, value.ProcessID)
		b.removeRecentOrderLocked(value.ProcessID)
		delete(b.registrations, value.ProcessID)
		delete(b.registeredAt, value.ProcessID)
		if created {
			if err := b.persistLocked(); err != nil {
				b.removeDeliveryLocked(delivery)
				b.removeFromOrderLocked(delivery.ID)
				// Failed publication must not replace an old durable state.
				// Keep the terminal event for the caller to retry registration.
				b.rememberRecentLocked(recent.event, recent.receivedAt)
				return false
			}
			if b.events != nil {
				b.events.Publish(cloneDelivery(delivery))
			}
			b.pruneLocked(now)
		}
		return true
	}
	if err := b.persistLocked(); err != nil {
		delete(b.registrations, value.ProcessID)
		delete(b.registeredAt, value.ProcessID)
		return false
	}
	return true
}

func (b *Broker) AttachTask(processID, taskID string) bool {
	if b == nil {
		return false
	}
	processID, taskID = strings.TrimSpace(processID), strings.TrimSpace(taskID)
	b.mu.Lock()
	defer b.mu.Unlock()
	registration, ok := b.registrations[processID]
	if ok {
		previous := registration
		registration.TaskID = taskID
		b.registrations[processID] = registration
		if err := b.persistLocked(); err != nil {
			b.registrations[processID] = previous
			return false
		}
		return true
	}
	for id, delivery := range b.deliveries {
		if delivery.ProcessID == processID {
			previous := delivery
			delivery.TaskID = taskID
			b.deliveries[id] = delivery
			if err := b.persistLocked(); err != nil {
				b.deliveries[id] = previous
				return false
			}
			return true
		}
	}
	return false
}

func (b *Broker) ApplyTerminal(event shellruntime.BackgroundWorkTerminalEvent) error {
	if b == nil || strings.TrimSpace(event.ProcessID) == "" {
		return nil
	}
	now := time.Now().UTC()
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(now)
	if registration, ok := b.registrations[event.ProcessID]; ok {
		if !terminalMatchesRegistration(event, registration) {
			return ErrUnauthorized
		}
		delivery, created := b.materializeLocked(registration, event, now)
		delete(b.registrations, event.ProcessID)
		registeredAt := b.registeredAt[event.ProcessID]
		delete(b.registeredAt, event.ProcessID)
		if !created {
			return nil
		}
		if err := b.persistLocked(); err != nil {
			b.removeDeliveryLocked(delivery)
			b.removeFromOrderLocked(delivery.ID)
			b.registrations[event.ProcessID] = registration
			b.registeredAt[event.ProcessID] = registeredAt
			b.rememberRecentLocked(event, now)
			b.pruneRecentLocked(now)
			return err
		}
		if b.events != nil {
			b.events.Publish(cloneDelivery(delivery))
		}
		// A failed initial write may have cached this same terminal for
		// retry. Its durable publication must retire that cache entry too.
		delete(b.recent, event.ProcessID)
		b.removeRecentOrderLocked(event.ProcessID)
		delete(b.terminalRetries, event.ProcessID)
		b.pruneLocked(now)
		return nil
	}
	// A duplicate terminal for an already persisted delivery is not an
	// unclaimed new event. No second replay entry may evict other terminals.
	for _, existing := range b.deliveries {
		if existing.ProcessID == event.ProcessID {
			return nil
		}
	}
	b.rememberRecentLocked(event, now)
	b.pruneRecentLocked(now)
	return nil
}

func (b *Broker) materializeLocked(registration Registration, event shellruntime.BackgroundWorkTerminalEvent, now time.Time) (Delivery, bool) {
	for _, id := range b.byOwner[ownerKey(registration.Owner)] {
		if existing, ok := b.deliveries[id]; ok && existing.ProcessID == event.ProcessID {
			return cloneDelivery(existing), false
		}
	}
	delivery := Delivery{
		ID:              idgen.Must("delivery", 12),
		WorkspaceID:     registration.WorkspaceID,
		OwnerID:         registration.Owner.ID,
		OwnerGeneration: registration.Owner.Generation,
		ProcessID:       event.ProcessID,
		ExecutionID:     firstNonEmpty(registration.ExecutionID, event.ExecutionID),
		TaskID:          registration.TaskID,
		CallID:          firstNonEmpty(registration.CallID, event.CallID),
		Status:          event.Status,
		Reason:          event.Reason,
		ExitCode:        cloneInt(event.ExitCode),
		Signal:          cloneString(event.Signal),
		TimedOut:        event.TimedOut,
		StartedAt:       event.StartedAt,
		FinishedAt:      event.FinishedAt,
		CreatedAt:       now,
		ExpiresAt:       now.Add(b.retention),
		State:           DeliveryPending,
	}
	b.deliveries[delivery.ID] = delivery
	b.order = append(b.order, delivery.ID)
	key := ownerKey(registration.Owner)
	b.byOwner[key] = append(b.byOwner[key], delivery.ID)
	return delivery, true
}

func (b *Broker) SetContinuationAdapter(workspaceID string, owner Owner, adapterID string, supported bool) {
	if b == nil || !owner.Valid() {
		return
	}
	workspaceID = strings.TrimSpace(workspaceID)
	adapterID = strings.TrimSpace(adapterID)
	if workspaceID == "" || adapterID == "" {
		return
	}
	key := continuationKey(workspaceID, owner, adapterID)
	b.mu.Lock()
	defer b.mu.Unlock()
	if !supported {
		delete(b.continuations, key)
		return
	}
	if _, exists := b.continuations[key]; exists {
		return
	}
	b.continuations[key] = continuationRegistration{
		WorkspaceID: workspaceID,
		Owner:       owner,
		AdapterID:   adapterID,
		Registered:  time.Now().UTC(),
	}
}

func (b *Broker) RemoveContinuationAdapter(workspaceID string, owner Owner, adapterID string) {
	if b == nil || !owner.Valid() {
		return
	}
	b.mu.Lock()
	delete(b.continuations, continuationKey(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(adapterID)))
	b.mu.Unlock()
}

func (b *Broker) Diagnostics() Diagnostics {
	if b == nil {
		return Diagnostics{}
	}
	now := time.Now().UTC()
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(now)
	return b.diagnosticsLocked(now)
}

func (b *Broker) InspectDiagnostics() Diagnostics {
	if b == nil {
		return Diagnostics{}
	}
	now := time.Now().UTC()
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.diagnosticsLocked(now)
}

func (b *Broker) diagnosticsLocked(now time.Time) Diagnostics {
	result := Diagnostics{
		ContinuationAdapters:    len(b.continuations),
		PersistenceFailures:     b.persistFailures,
		Registrations:           len(b.registrations),
		TerminalRetryPending:    len(b.terminalRetries),
		TerminalRetryAttempts:   b.terminalRetryAttempts,
		TerminalRetryOverflow:   b.terminalRetryOverflow,
		TerminalSourceOverflows: b.terminalSourceOverflows,
	}
	if b.events != nil {
		result.Subscribers = b.events.SubscriberCount()
		result.OverflowDropped = b.events.DroppedCount()
	}
	owners := map[string]struct{}{}
	var oldestPending, oldestRetry, oldestDeadLetter, oldestContinuation time.Time
	for _, delivery := range b.deliveries {
		switch delivery.State {
		case "", DeliveryPending:
			result.Pending++
			oldestPending = earlierTime(oldestPending, delivery.CreatedAt)
		case DeliveryClaimed:
			result.Claimed++
			if delivery.Attempts > 0 {
				result.Retrying++
				if delivery.LastAttemptAt != nil {
					oldestRetry = earlierTime(oldestRetry, *delivery.LastAttemptAt)
				}
			}
		case DeliveryDeadLetter:
			result.DeadLetters++
			if delivery.DeadLetteredAt != nil {
				oldestDeadLetter = earlierTime(oldestDeadLetter, *delivery.DeadLetteredAt)
			}
		case DeliveryCommitted:
			result.Committed++
		case DeliveryAcknowledged:
			result.Acknowledged++
		case DeliverySuppressed:
			result.Suppressed++
		}
	}
	for _, registration := range b.continuations {
		owners[ownerKey(registration.Owner)] = struct{}{}
		oldestContinuation = earlierTime(oldestContinuation, registration.Registered)
	}
	result.ContinuationOwners = len(owners)
	result.OldestPendingAgeMS = ageMilliseconds(now, oldestPending)
	result.OldestRetryAgeMS = ageMilliseconds(now, oldestRetry)
	result.OldestDeadLetterAgeMS = ageMilliseconds(now, oldestDeadLetter)
	result.OldestContinuationAgeMS = ageMilliseconds(now, oldestContinuation)
	return result
}

func (b *Broker) List(workspaceID string, owner Owner) ([]Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return nil, ErrUnauthorized
	}
	workspaceID = strings.TrimSpace(workspaceID)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(time.Now().UTC())
	ids := b.byOwner[ownerKey(owner)]
	result := make([]Delivery, 0, len(ids))
	for _, id := range ids {
		delivery, ok := b.deliveries[id]
		if ok && delivery.WorkspaceID == workspaceID && delivery.OwnerID == owner.ID && delivery.OwnerGeneration == owner.Generation {
			result = append(result, cloneDelivery(delivery))
		}
	}
	return result, nil
}

func (b *Broker) Peek(workspaceID string, owner Owner, deliveryID string) (Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return Delivery{}, ErrUnauthorized
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(time.Now().UTC())
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return Delivery{}, err
	}
	return cloneDelivery(delivery), nil
}

func (b *Broker) Claim(workspaceID string, owner Owner, deliveryID, claimant string) (ClaimResult, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return ClaimResult{}, ErrUnauthorized
	}
	claimant = strings.TrimSpace(claimant)
	if claimant == "" {
		return ClaimResult{}, ErrUnauthorized
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UTC()
	b.pruneLocked(now)
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return ClaimResult{}, err
	}
	switch delivery.State {
	case "", DeliveryPending:
		previous := delivery
		delivery.State = DeliveryClaimed
		delivery.Claimant = claimant
		delivery.Receipt = idgen.Must("receipt", 12)
		delivery.ClaimedAt = timeRef(now)
		b.deliveries[delivery.ID] = delivery
		if err := b.persistLocked(); err != nil {
			b.deliveries[delivery.ID] = previous
			return ClaimResult{}, err
		}
		return ClaimResult{Delivery: cloneDelivery(delivery), Receipt: delivery.Receipt, Acquired: true}, nil
	case DeliveryClaimed:
		if delivery.Claimant != claimant {
			return ClaimResult{Delivery: cloneDelivery(delivery)}, ErrDeliveryClaimed
		}
		return ClaimResult{Delivery: cloneDelivery(delivery), Receipt: delivery.Receipt, Acquired: true}, nil
	case DeliveryCommitted, DeliveryAcknowledged:
		return ClaimResult{Delivery: cloneDelivery(delivery), Receipt: delivery.Receipt, AlreadyDelivered: true}, nil
	case DeliverySuppressed:
		return ClaimResult{Delivery: cloneDelivery(delivery)}, ErrDeliverySuppressed
	default:
		return ClaimResult{Delivery: cloneDelivery(delivery)}, ErrDeliveryClaimed
	}
}

func (b *Broker) Commit(workspaceID string, owner Owner, deliveryID, receipt string) (Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return Delivery{}, ErrUnauthorized
	}
	receipt = strings.TrimSpace(receipt)
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UTC()
	b.pruneLocked(now)
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return Delivery{}, err
	}
	if delivery.State == DeliverySuppressed {
		return cloneDelivery(delivery), ErrDeliverySuppressed
	}
	if delivery.Receipt == "" || delivery.Receipt != receipt {
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
	switch delivery.State {
	case DeliveryClaimed:
		previous := delivery
		delivery.State = DeliveryCommitted
		delivery.CommittedAt = timeRef(now)
		b.deliveries[delivery.ID] = delivery
		if err := b.persistLocked(); err != nil {
			b.deliveries[delivery.ID] = previous
			return cloneDelivery(previous), err
		}
		return cloneDelivery(delivery), nil
	case DeliveryCommitted, DeliveryAcknowledged:
		return cloneDelivery(delivery), nil
	default:
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
}

func (b *Broker) Acknowledge(workspaceID string, owner Owner, deliveryID, receipt string) (Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return Delivery{}, ErrUnauthorized
	}
	receipt = strings.TrimSpace(receipt)
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UTC()
	b.pruneLocked(now)
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return Delivery{}, err
	}
	if delivery.Receipt == "" || delivery.Receipt != receipt {
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
	switch delivery.State {
	case DeliveryCommitted:
		previous := delivery
		delivery.State = DeliveryAcknowledged
		delivery.AcknowledgedAt = timeRef(now)
		b.deliveries[delivery.ID] = delivery
		if err := b.persistLocked(); err != nil {
			b.deliveries[delivery.ID] = previous
			return cloneDelivery(previous), err
		}
		return cloneDelivery(delivery), nil
	case DeliveryAcknowledged:
		return cloneDelivery(delivery), nil
	case DeliverySuppressed:
		return cloneDelivery(delivery), ErrDeliverySuppressed
	default:
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
}

func (b *Broker) Release(workspaceID string, owner Owner, deliveryID, receipt string) (Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return Delivery{}, ErrUnauthorized
	}
	receipt = strings.TrimSpace(receipt)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(time.Now().UTC())
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return Delivery{}, err
	}
	if delivery.State != DeliveryClaimed || delivery.Receipt == "" || delivery.Receipt != receipt {
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
	previous := delivery
	delivery.State = DeliveryPending
	delivery.Claimant = ""
	delivery.Receipt = ""
	delivery.ClaimedAt = nil
	b.deliveries[delivery.ID] = delivery
	if err := b.persistLocked(); err != nil {
		b.deliveries[delivery.ID] = previous
		return cloneDelivery(previous), err
	}
	return cloneDelivery(delivery), nil
}

func (b *Broker) RecordAttempt(workspaceID string, owner Owner, deliveryID, receipt string) (Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return Delivery{}, ErrUnauthorized
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return Delivery{}, err
	}
	if delivery.State != DeliveryClaimed || delivery.Receipt == "" || delivery.Receipt != strings.TrimSpace(receipt) {
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
	previous := delivery
	now := time.Now().UTC()
	delivery.Attempts++
	delivery.LastAttemptAt = timeRef(now)
	b.deliveries[delivery.ID] = delivery
	if err := b.persistLocked(); err != nil {
		b.deliveries[delivery.ID] = previous
		return cloneDelivery(previous), err
	}
	return cloneDelivery(delivery), nil
}

func (b *Broker) DeadLetter(workspaceID string, owner Owner, deliveryID, receipt string) (Delivery, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return Delivery{}, ErrUnauthorized
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return Delivery{}, err
	}
	if delivery.State != DeliveryClaimed || delivery.Receipt == "" || delivery.Receipt != strings.TrimSpace(receipt) {
		return cloneDelivery(delivery), ErrReceiptMismatch
	}
	previous := delivery
	now := time.Now().UTC()
	delivery.State = DeliveryDeadLetter
	delivery.DeadLetteredAt = timeRef(now)
	b.deliveries[delivery.ID] = delivery
	if err := b.persistLocked(); err != nil {
		b.deliveries[delivery.ID] = previous
		return cloneDelivery(previous), err
	}
	return cloneDelivery(delivery), nil
}

func (b *Broker) Recoverable(workspaceID string, owner Owner) ([]Delivery, error) {
	values, err := b.List(workspaceID, owner)
	if err != nil {
		return nil, err
	}
	result := make([]Delivery, 0, len(values))
	for _, delivery := range values {
		switch delivery.State {
		case "", DeliveryPending, DeliveryClaimed, DeliveryDeadLetter:
			result = append(result, delivery)
		}
	}
	return result, nil
}

// ConsumeRecovery atomically records that a foreground consuming recovery path
// won the completion race. Process output remains owned by ProcessManager.
func (b *Broker) ConsumeRecovery(workspaceID string, owner Owner, deliveryID string) (RecoveryResult, error) {
	if b == nil || !owner.Valid() || strings.TrimSpace(workspaceID) == "" {
		return RecoveryResult{}, ErrUnauthorized
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UTC()
	b.pruneLocked(now)
	delivery, err := b.authorizedDeliveryLocked(strings.TrimSpace(workspaceID), owner, strings.TrimSpace(deliveryID))
	if err != nil {
		return RecoveryResult{}, err
	}
	switch delivery.State {
	case "", DeliveryPending, DeliveryDeadLetter:
		previous := delivery
		delivery.State = DeliverySuppressed
		delivery.SuppressedAt = timeRef(now)
		b.deliveries[delivery.ID] = delivery
		if err := b.persistLocked(); err != nil {
			b.deliveries[delivery.ID] = previous
			return RecoveryResult{}, err
		}
		return RecoveryResult{Delivery: cloneDelivery(delivery), Consumed: true}, nil
	case DeliverySuppressed, DeliveryCommitted, DeliveryAcknowledged:
		return RecoveryResult{Delivery: cloneDelivery(delivery), AlreadyDelivered: true}, nil
	case DeliveryClaimed:
		return RecoveryResult{Delivery: cloneDelivery(delivery)}, ErrDeliveryClaimed
	default:
		return RecoveryResult{Delivery: cloneDelivery(delivery)}, ErrDeliveryClaimed
	}
}

func (b *Broker) authorizedDeliveryLocked(workspaceID string, owner Owner, deliveryID string) (Delivery, error) {
	delivery, ok := b.deliveries[deliveryID]
	if !ok {
		return Delivery{}, ErrDeliveryNotFound
	}
	if delivery.WorkspaceID != workspaceID || delivery.OwnerID != owner.ID || delivery.OwnerGeneration != owner.Generation {
		return Delivery{}, ErrUnauthorized
	}
	return delivery, nil
}

func (b *Broker) load() error {
	if b == nil || b.storePath == "" {
		return nil
	}
	data, err := os.ReadFile(b.storePath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var stored storeFile
	if err := json.Unmarshal(data, &stored); err != nil {
		return err
	}
	if stored.Version != storeVersion {
		return errors.New("unsupported background delivery store version")
	}
	now := time.Now().UTC()
	for _, delivery := range stored.Deliveries {
		if strings.TrimSpace(delivery.ID) == "" || strings.TrimSpace(delivery.WorkspaceID) == "" ||
			strings.TrimSpace(delivery.OwnerID) == "" || strings.TrimSpace(delivery.OwnerGeneration) == "" {
			continue
		}
		if !delivery.ExpiresAt.IsZero() && !now.Before(delivery.ExpiresAt) {
			continue
		}
		b.deliveries[delivery.ID] = cloneDelivery(delivery)
		b.order = append(b.order, delivery.ID)
		key := ownerKey(Owner{ID: delivery.OwnerID, Generation: delivery.OwnerGeneration})
		b.byOwner[key] = append(b.byOwner[key], delivery.ID)
	}
	for _, storedRegistration := range stored.Registrations {
		registration := storedRegistration.Registration
		if registration.ProcessID == "" || registration.WorkspaceID == "" || !registration.Owner.Valid() ||
			storedRegistration.RegisteredAt.IsZero() ||
			!now.Before(storedRegistration.RegisteredAt.Add(defaultRegistrationTTL)) {
			continue
		}
		if len(b.registrations) >= defaultMaxRegistrations {
			return errors.New("background delivery store exceeds in-flight registration safety limit")
		}
		// A malformed duplicate must not be able to replace an earlier owner.
		if _, duplicate := b.registrations[registration.ProcessID]; duplicate {
			continue
		}
		alreadyMaterialized := false
		for _, delivery := range b.deliveries {
			if delivery.ProcessID == registration.ProcessID {
				alreadyMaterialized = true
				break
			}
		}
		if alreadyMaterialized {
			continue
		}
		b.registrations[registration.ProcessID] = registration
		b.registeredAt[registration.ProcessID] = storedRegistration.RegisteredAt
	}
	b.pruneLocked(now)
	// The process manager is a runtime-local authority. A new runtime may not
	// attach to an old native process; retain exact persisted owner data and
	// mark a known-missing process as interrupted rather than invent success.
	return b.reconcileRecoveredRegistrations(now)
}

func (b *Broker) persistLocked() error {
	if b == nil || b.storePath == "" {
		return nil
	}
	deliveries := make([]Delivery, 0, len(b.order))
	for _, id := range b.order {
		if delivery, ok := b.deliveries[id]; ok {
			deliveries = append(deliveries, cloneDelivery(delivery))
		}
	}
	registrations := make([]storedRegistration, 0, len(b.registrations))
	for processID, registration := range b.registrations {
		registrations = append(registrations, storedRegistration{
			Registration: registration, RegisteredAt: b.registeredAt[processID],
		})
	}
	sort.Slice(registrations, func(i, j int) bool {
		return registrations[i].Registration.ProcessID < registrations[j].Registration.ProcessID
	})
	data, err := json.MarshalIndent(storeFile{Version: storeVersion, Deliveries: deliveries, Registrations: registrations}, "", "  ")
	if err != nil {
		b.persistFailures++
		return err
	}
	write := b.persistWrite
	if write == nil {
		write = statepkg.WriteFileAtomic
	}
	err = write(b.storePath, append(data, '\n'), 0600)
	if err != nil {
		b.persistFailures++
	}
	return err
}

func (b *Broker) pruneLocked(now time.Time) {
	for len(b.order) > 0 {
		id := b.order[0]
		delivery, exists := b.deliveries[id]
		if exists && len(b.deliveries) <= b.maxDeliveries && now.Before(delivery.ExpiresAt) {
			break
		}
		b.order = b.order[1:]
		if exists {
			b.removeDeliveryLocked(delivery)
		}
	}
	for key, ids := range b.byOwner {
		for len(ids) > b.maxPerOwner {
			id := ids[0]
			ids = ids[1:]
			if _, ok := b.deliveries[id]; ok {
				delete(b.deliveries, id)
				b.removeFromOrderLocked(id)
			}
		}
		if len(ids) == 0 {
			delete(b.byOwner, key)
		} else {
			b.byOwner[key] = ids
		}
	}
	b.pruneRecentLocked(now)
	for processID, registered := range b.registeredAt {
		if registered.IsZero() || !now.Before(registered.Add(defaultRegistrationTTL)) {
			delete(b.registeredAt, processID)
			delete(b.registrations, processID)
			delete(b.terminalRetries, processID)
		}
	}
}

func (b *Broker) removeDeliveryLocked(delivery Delivery) {
	delete(b.deliveries, delivery.ID)
	key := ownerKey(Owner{ID: delivery.OwnerID, Generation: delivery.OwnerGeneration})
	ids := b.byOwner[key]
	filtered := ids[:0]
	for _, id := range ids {
		if id != delivery.ID {
			filtered = append(filtered, id)
		}
	}
	if len(filtered) == 0 {
		delete(b.byOwner, key)
	} else {
		b.byOwner[key] = filtered
	}
}

func (b *Broker) removeFromOrderLocked(target string) {
	filtered := b.order[:0]
	for _, id := range b.order {
		if id != target {
			filtered = append(filtered, id)
		}
	}
	b.order = filtered
}

func (b *Broker) pruneRecentLocked(now time.Time) {
	// A replayed terminal may have appeared multiple times in older in-memory
	// FIFO state. Rebuild from first occurrences rather than deleting a newer
	// terminal when one of its duplicate order entries is evicted.
	seen := make(map[string]struct{}, len(b.recent))
	compact := make([]string, 0, min(len(b.recent), defaultRecentTerminals))
	for _, processID := range b.recentOrder {
		if _, duplicate := seen[processID]; duplicate {
			continue
		}
		seen[processID] = struct{}{}
		recent, ok := b.recent[processID]
		if !ok {
			continue
		}
		if !now.Before(recent.receivedAt.Add(defaultRecentTTL)) {
			delete(b.recent, processID)
			continue
		}
		compact = append(compact, processID)
	}
	for len(compact) > defaultRecentTerminals {
		delete(b.recent, compact[0])
		compact = compact[1:]
	}
	b.recentOrder = compact
}

func (b *Broker) rememberRecentLocked(event shellruntime.BackgroundWorkTerminalEvent, now time.Time) {
	if _, exists := b.recent[event.ProcessID]; exists {
		// Keep the first terminal result: a repeated observer notification
		// cannot rewrite it or move it to the tail of the retention FIFO.
		return
	}
	b.recent[event.ProcessID] = terminalRecord{event: cloneTerminal(event), receivedAt: now}
	b.recentOrder = append(b.recentOrder, event.ProcessID)
}

func (b *Broker) removeRecentOrderLocked(processID string) {
	filtered := b.recentOrder[:0]
	for _, id := range b.recentOrder {
		if id != processID {
			filtered = append(filtered, id)
		}
	}
	b.recentOrder = filtered
}

func terminalMatchesRegistration(event shellruntime.BackgroundWorkTerminalEvent, registration Registration) bool {
	return (event.WorkspaceID == "" || event.WorkspaceID == registration.WorkspaceID) &&
		(event.ExecutionID == "" || registration.ExecutionID == "" || event.ExecutionID == registration.ExecutionID)
}

func ownerKey(owner Owner) string { return owner.ID + "\x00" + owner.Generation }

func continuationKey(workspaceID string, owner Owner, adapterID string) string {
	return workspaceID + "\x00" + ownerKey(owner) + "\x00" + adapterID
}

func earlierTime(current, candidate time.Time) time.Time {
	if candidate.IsZero() {
		return current
	}
	if current.IsZero() || candidate.Before(current) {
		return candidate
	}
	return current
}

func ageMilliseconds(now, started time.Time) int64 {
	if started.IsZero() {
		return 0
	}
	return max(0, now.Sub(started).Milliseconds())
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value = strings.TrimSpace(value); value != "" {
			return value
		}
	}
	return ""
}

func cloneTerminal(event shellruntime.BackgroundWorkTerminalEvent) shellruntime.BackgroundWorkTerminalEvent {
	event.ExitCode = cloneInt(event.ExitCode)
	event.Signal = cloneString(event.Signal)
	return event
}

func cloneDelivery(value Delivery) Delivery {
	value.ExitCode = cloneInt(value.ExitCode)
	value.Signal = cloneString(value.Signal)
	value.ClaimedAt = cloneTime(value.ClaimedAt)
	value.CommittedAt = cloneTime(value.CommittedAt)
	value.AcknowledgedAt = cloneTime(value.AcknowledgedAt)
	value.SuppressedAt = cloneTime(value.SuppressedAt)
	value.LastAttemptAt = cloneTime(value.LastAttemptAt)
	value.DeadLetteredAt = cloneTime(value.DeadLetteredAt)
	return value
}

func timeRef(value time.Time) *time.Time {
	copy := value
	return &copy
}

func cloneTime(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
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
