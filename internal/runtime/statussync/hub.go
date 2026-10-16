package statussync

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultHistory   = 1024
	defaultTargets   = 8192
	defaultReconcile = 5 * time.Second
	maxWait          = 30 * time.Second
)

// SnapshotReader must return committed, sanitized producer-bound observations.
// It must never connect, refresh, reconcile or mutate an upstream on read.
type SnapshotReader func(context.Context) ([]BoundTarget, error)

type HubOptions struct {
	HistoryLimit      int
	TargetLimit       int
	ReconcileInterval time.Duration
	Read              SnapshotReader
	ReaderTimeout     time.Duration
}

type change struct {
	revision uint64
	before   *BoundTarget
	after    *BoundTarget
}

// Hub is the only in-memory status revision owner for a runtime run. It does
// not own component lifecycle, status observation or authorization grants.
// A single run has a single hub; a replaced run must create a new hub/secret.
type Hub struct {
	mu             sync.Mutex
	runID          string
	key            [32]byte
	revision       uint64
	items          map[TargetID]BoundTarget
	changes        []change
	evictedThrough uint64
	maxChanges     int
	maxTargets     int
	wake           chan struct{}
	// Single-target long polls listen only for that owner's changes; the
	// shared wake remains for full/list/workspace queries. Channels are lazily
	// allocated and bounded by the number of currently registered targets.
	targetWakes    map[TargetID]chan struct{}
	closed         bool
	reader         SnapshotReader
	reconcileEvery time.Duration
	lastReconcile  time.Time
	reconciling    chan struct{}
	refreshPending bool
	reconcileErr   error
	readerTimeout  time.Duration
	ctx            context.Context
	cancel         context.CancelFunc
}

func NewHub(runID string, options HubOptions) (*Hub, error) {
	if !validOpaqueID(runID) {
		return nil, errors.New("invalid status run")
	}
	if options.HistoryLimit <= 0 {
		options.HistoryLimit = defaultHistory
	}
	if options.TargetLimit <= 0 {
		options.TargetLimit = defaultTargets
	}
	if options.HistoryLimit > 16384 || options.TargetLimit > 32768 {
		return nil, errors.New("status limits are too large")
	}
	if options.ReconcileInterval <= 0 {
		options.ReconcileInterval = defaultReconcile
	}
	if options.ReconcileInterval < time.Second {
		options.ReconcileInterval = time.Second
	}
	if options.ReaderTimeout <= 0 || options.ReaderTimeout > 10*time.Second {
		options.ReaderTimeout = 5 * time.Second
	}
	ownerCtx, ownerCancel := context.WithCancel(context.Background())
	h := &Hub{runID: runID, items: make(map[TargetID]BoundTarget), wake: make(chan struct{}),
		targetWakes: make(map[TargetID]chan struct{}),
		maxChanges:  options.HistoryLimit, maxTargets: options.TargetLimit,
		reader: options.Read, reconcileEvery: options.ReconcileInterval,
		readerTimeout: options.ReaderTimeout, ctx: ownerCtx, cancel: ownerCancel}
	if _, err := rand.Read(h.key[:]); err != nil {
		ownerCancel()
		return nil, errors.New("status cursor signing unavailable")
	}
	return h, nil
}

func (h *Hub) RunID() string {
	if h == nil {
		return ""
	}
	return h.runID
}

func cloneBound(value BoundTarget) BoundTarget {
	value.Target = cloneTarget(value.Target)
	return value
}

// sameObservation deliberately ignores observation time and hub revision.
// A passive read of unchanged owner facts must never produce a fake change.
func sameObservation(a, b BoundTarget) bool {
	x, y := a.Target, b.Target
	x.ObservedAt, y.ObservedAt = time.Time{}, time.Time{}
	x.Revision, y.Revision = 0, 0
	return a.RunID == b.RunID && a.WorkspaceID == b.WorkspaceID &&
		a.AgentID == b.AgentID && a.ClaimGeneration == b.ClaimGeneration &&
		x.ID == y.ID && x.Kind == y.Kind && x.Owner == y.Owner && x.Phase == y.Phase &&
		x.Health == y.Health && x.Ready == y.Ready && x.Stale == y.Stale &&
		x.Generation == y.Generation && x.ReasonCode == y.ReasonCode && x.OperationID == y.OperationID && x.OperationStep == y.OperationStep &&
		boolEqual(x.Enabled, y.Enabled) && boolEqual(x.Configured, y.Configured) &&
		mapEqual(x.Details, y.Details) && actionsEqual(x.Actions, y.Actions)
}

func boolEqual(a, b *bool) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
func mapEqual(a, b map[string]int64) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}
func actionsEqual(a, b []Eligibility) bool {
	if len(a) != len(b) {
		return false
	}
	for i, item := range a {
		if item != b[i] {
			return false
		}
	}
	return true
}

// Apply replaces the complete canonical snapshot. Missing targets become
// tombstones. Validation and cloning happen *before* committing, so malformed
// owner state cannot partially replace a previously valid snapshot.
func (h *Hub) Apply(snapshot []BoundTarget) (uint64, bool, error) {
	return h.apply(snapshot, nil)
}

// A reconciler uses an expected hub revision so a slow pre-event snapshot
// cannot overwrite a newer committed observation from another publisher.
func (h *Hub) apply(snapshot []BoundTarget, expected *uint64) (uint64, bool, error) {
	if h == nil {
		return 0, false, errors.New("status hub unavailable")
	}
	if len(snapshot) > h.maxTargets {
		return 0, false, errors.New("too many status targets")
	}
	next := make(map[TargetID]BoundTarget, len(snapshot))
	for _, item := range snapshot {
		if item.RunID != h.runID || item.Target.Validate() != nil ||
			(item.Target.Kind.requiresWorkspace() && item.WorkspaceID == "") ||
			(item.WorkspaceID != "" && !validOpaqueID(item.WorkspaceID)) ||
			(item.AgentID != "" && !validOpaqueID(item.AgentID)) {
			return 0, false, errors.New("invalid canonical status owner snapshot")
		}
		if _, duplicate := next[item.Target.ID]; duplicate {
			return 0, false, errors.New("duplicate canonical status target")
		}
		next[item.Target.ID] = cloneBound(item)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return h.revision, false, errors.New("status hub is closed")
	}
	if expected != nil && h.revision != *expected {
		return h.revision, false, errStaleStatusRead
	}
	// Derive a generation only for owner projections that cannot provide one.
	// This occurs before equality comparison to avoid wakeups on every read.
	for id, item := range next {
		if item.Target.Generation != 0 {
			if old, exists := h.items[id]; exists && old.Target.Generation != 0 && item.Target.Generation < old.Target.Generation {
				return h.revision, false, errors.New("obsolete status generation")
			}
			continue
		}
		if old, found := h.items[id]; found {
			item.Target.Generation = old.Target.Generation
			if !old.Target.Ready && item.Target.Ready {
				item.Target.Generation++
			}
		} else if item.Target.Ready {
			item.Target.Generation = 1
		}
		next[id] = item
	}
	ids := make([]TargetID, 0, len(next)+len(h.items))
	for id, value := range next {
		if old, exists := h.items[id]; !exists || !sameObservation(old, value) {
			ids = append(ids, id)
		}
	}
	for id := range h.items {
		if _, exists := next[id]; !exists {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return h.revision, false, nil
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	h.revision++
	for _, id := range ids {
		var delta change
		delta.revision = h.revision
		if old, exists := h.items[id]; exists {
			clone := cloneBound(old)
			delta.before = &clone
		}
		if item, exists := next[id]; exists {
			item.Target.Revision = h.revision
			next[id] = item
			clone := cloneBound(item)
			delta.after = &clone
		}
		h.changes = append(h.changes, delta)
	}
	if surplus := len(h.changes) - h.maxChanges; surplus > 0 {
		h.evictedThrough = h.changes[surplus-1].revision
		h.changes = append([]change(nil), h.changes[surplus:]...)
	}
	// Unchanged targets retain their original observed_at and per-target rev.
	for id, item := range next {
		if old, exists := h.items[id]; exists && sameObservation(item, old) {
			next[id] = old
		}
	}
	h.items = next
	for _, id := range ids {
		if previous, subscribed := h.targetWakes[id]; subscribed {
			close(previous)
			if _, exists := next[id]; exists {
				h.targetWakes[id] = make(chan struct{})
			} else {
				delete(h.targetWakes, id)
			}
		}
	}
	close(h.wake)
	h.wake = make(chan struct{})
	return h.revision, true, nil
}

var errStaleStatusRead = errors.New("status owner snapshot superseded")

type HubQuery struct {
	Scope       Scope
	RunID       string
	WorkspaceID string
	Targets     []TargetID
	Since       string
	Wait        time.Duration
}

// Cursor uses only the global revision (not target identities), signed against
// a complete immutable scope fingerprint + selectors. Changing ANY grant,
// workspace, agent generation or target list invalidates a prior cursor.
func (h *Hub) cursor(scope Scope, workspace string, targets []TargetID, revision uint64) string {
	var raw [40]byte
	binary.BigEndian.PutUint64(raw[:8], revision)
	mac := hmac.New(sha256.New, h.key[:])
	mac.Write([]byte(h.runID))
	mac.Write([]byte{0})
	mac.Write([]byte(scopeFingerprint(scope, workspace, targets)))
	mac.Write(raw[:8])
	copy(raw[8:], mac.Sum(nil))
	return "h1_" + base64.RawURLEncoding.EncodeToString(raw[:])
}

func scopeFingerprint(s Scope, workspace string, targets []TargetID) string {
	parts := []string{string(s.subjectKind), s.principalID, s.runID, s.agentID,
		strconv.FormatUint(s.generation, 10), strconv.FormatBool(s.includeGlobal), strconv.FormatBool(s.allTargets), workspace}
	ws := make([]string, 0, len(s.workspaces))
	for id := range s.workspaces {
		ws = append(ws, id)
	}
	sort.Strings(ws)
	parts = append(parts, strconv.Itoa(len(ws)))
	parts = append(parts, ws...)
	auth := make([]string, 0, len(s.targets))
	for id := range s.targets {
		auth = append(auth, string(id))
	}
	sort.Strings(auth)
	parts = append(parts, strconv.Itoa(len(auth)))
	parts = append(parts, auth...)
	sel := make([]string, 0, len(targets))
	for _, id := range targets {
		sel = append(sel, string(id))
	}
	sort.Strings(sel)
	parts = append(parts, strconv.Itoa(len(sel)))
	parts = append(parts, sel...)
	return strings.Join(parts, "\x00")
}

func (h *Hub) verifyCursor(cursor string, scope Scope, workspace string, targets []TargetID) (uint64, bool) {
	if !strings.HasPrefix(cursor, "h1_") || len(cursor) > 128 {
		return 0, false
	}
	data, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(cursor, "h1_"))
	if err != nil || len(data) != 40 {
		return 0, false
	}
	revision := binary.BigEndian.Uint64(data[:8])
	expected := h.cursor(scope, workspace, targets, revision)
	return revision, hmac.Equal([]byte(expected), []byte(cursor))
}

func (h *Hub) Close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	if !h.closed {
		h.closed = true
		close(h.wake)
		for id, wake := range h.targetWakes {
			close(wake)
			delete(h.targetWakes, id)
		}
		h.cancel()
	}
	h.mu.Unlock()
}
