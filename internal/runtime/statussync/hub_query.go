package statussync

import (
	"context"
	"errors"
	"sort"
	"time"
)

// Query reads immutable, scope-filtered changes. A waiter atomically obtains
// its snapshot and notification channel under the same hub lock. Unrelated
// changes never count as a visible change; timeouts return an unchanged delta.
func (h *Hub) Query(ctx context.Context, query HubQuery) (Response, error) {
	if h == nil {
		return Response{}, errors.New("status hub unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := query.Scope.ValidateQuery(query.RunID, query.WorkspaceID, query.Targets); err != nil {
		return Response{}, err
	}
	if query.RunID != h.runID {
		return Response{}, errors.New("status run changed")
	}
	if query.Wait < 0 || query.Wait > maxWait {
		return Response{}, errors.New("invalid status wait window")
	}
	if err := ctx.Err(); err != nil {
		return Response{}, err
	}
	deadlineCtx := ctx
	if query.Wait > 0 {
		var cancel context.CancelFunc
		deadlineCtx, cancel = context.WithTimeout(ctx, query.Wait)
		defer cancel()
	}
	for {
		// Recheck claims on EVERY wake and response, outside the hub lock.
		if err := query.Scope.ValidateQuery(query.RunID, query.WorkspaceID, query.Targets); err != nil {
			return Response{}, err
		}
		if err := h.reconcileIfDue(deadlineCtx, false); err != nil && !errors.Is(err, context.DeadlineExceeded) {
			return Response{}, err
		}
		h.mu.Lock()
		if h.closed {
			h.mu.Unlock()
			return Response{}, errors.New("status hub is closed")
		}
		response, err := h.readLocked(query)
		wake := h.wake
		if err == nil && query.Since != "" && query.Wait > 0 && !response.Changed && !response.ResyncRequired && len(query.Targets) == 1 {
			id := query.Targets[0]
			if _, exists := h.items[id]; exists {
				if targetWake, ok := h.targetWakes[id]; ok {
					wake = targetWake
				} else {
					wake = make(chan struct{})
					h.targetWakes[id] = wake
				}
			}
		}
		untilReconcile := time.Until(h.lastReconcile.Add(h.reconcileEvery))
		h.mu.Unlock()
		if err != nil {
			return Response{}, err
		}
		if query.Since == "" || response.Changed || response.ResyncRequired || query.Wait == 0 {
			if err := query.Scope.ValidateQuery(query.RunID, query.WorkspaceID, query.Targets); err != nil {
				return Response{}, err
			}
			return response, nil
		}
		// Never wait on a 20ms or per-resource ticker. A missing producer
		// event is reconciled at most once per hub per slow interval.
		var slow <-chan time.Time
		var timer *time.Timer
		if h.reader != nil {
			if untilReconcile < 0 {
				untilReconcile = 0
			}
			timer = time.NewTimer(untilReconcile)
			slow = timer.C
		}
		select {
		case <-deadlineCtx.Done():
			if timer != nil {
				timer.Stop()
			}
			if ctx.Err() != nil {
				return Response{}, ctx.Err()
			}
			// Re-read under lock to avoid discarding a change at the timeout edge.
			h.mu.Lock()
			if h.closed {
				h.mu.Unlock()
				return Response{}, errors.New("status hub is closed")
			}
			response, err = h.readLocked(query)
			h.mu.Unlock()
			if err == nil {
				if check := query.Scope.ValidateQuery(query.RunID, query.WorkspaceID, query.Targets); check != nil {
					return Response{}, check
				}
			}
			return response, err
		case <-wake:
		case <-slow:
		}
		if timer != nil {
			timer.Stop()
		}
	}
}

// Refresh is invoked after an existing owner event/overflow. Concurrent
// refreshes share one in-flight passive owner snapshot reader.
func (h *Hub) Refresh(ctx context.Context) error {
	if h == nil {
		return errors.New("status hub unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return h.reconcileIfDue(ctx, true)
}

func (h *Hub) reconcileIfDue(ctx context.Context, force bool) error {
	if h.reader == nil {
		return nil
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errors.New("status hub is closed")
	}
	if pending := h.reconciling; pending != nil {
		if force {
			h.refreshPending = true
		}
		h.mu.Unlock()
		select {
		case <-pending:
			h.mu.Lock()
			err := h.reconcileErr
			h.mu.Unlock()
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if !force && !h.lastReconcile.IsZero() && time.Since(h.lastReconcile) < h.reconcileEvery {
		h.mu.Unlock()
		return nil
	}
	pending := make(chan struct{})
	h.reconciling = pending
	h.lastReconcile = time.Now()
	h.mu.Unlock()
	go h.performReconcile(pending)
	select {
	case <-pending:
		h.mu.Lock()
		err := h.reconcileErr
		h.mu.Unlock()
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// An in-flight owner read is owned by the run, not by the first HTTP waiter.
// Refresh during a read forces another snapshot after the earlier one commits,
// preventing a slow pre-event observation from replacing the final owner truth.
func (h *Hub) performReconcile(done chan struct{}) {
	var result error
	for pass := 0; pass < 3; pass++ {
		h.mu.Lock()
		base := h.revision
		h.mu.Unlock()
		ctx, cancel := context.WithTimeout(h.ctx, h.readerTimeout)
		observed, err := h.reader(ctx)
		cancel()
		if err == nil {
			_, _, err = h.apply(observed, &base)
		}
		if err != nil {
			result = errors.New("canonical status reconciliation unavailable")
		} else {
			result = nil
		}
		h.mu.Lock()
		again := (h.refreshPending || errors.Is(err, errStaleStatusRead)) && pass < 2 && !h.closed
		h.refreshPending = false
		if !again {
			h.reconcileErr = result
			h.reconciling = nil
			h.lastReconcile = time.Now()
			close(done)
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()
	}
}

func (h *Hub) readLocked(query HubQuery) (Response, error) {
	response := Response{SchemaVersion: SchemaVersion, RunID: h.runID, Revision: h.revision,
		Targets: []Target{}, Removed: []TargetID{}, Errors: []StatusError{}}
	response.Cursor = h.cursor(query.Scope, query.WorkspaceID, query.Targets, h.revision)
	full := query.Since == ""
	var since uint64
	if !full {
		var valid bool
		since, valid = h.verifyCursor(query.Since, query.Scope, query.WorkspaceID, query.Targets)
		if !valid || since > h.revision || since < h.evictedThrough {
			full = true
			response.ResyncRequired = true
		}
	}
	if full {
		response.Mode, response.Changed = ModeFull, true
		if len(query.Targets) > 0 {
			// Selective full reads must not deep-clone all 8k+ cached
			// targets under the hub mutex. Every explicit selector is
			// resolved through the same indistinguishable not-found gate.
			selected := make([]Target, 0, len(query.Targets))
			for _, id := range query.Targets {
				bound, exists := h.items[id]
				if !exists || (query.WorkspaceID != "" && bound.WorkspaceID != query.WorkspaceID) || !query.Scope.allowed(bound) {
					return Response{}, ErrNotFound
				}
				if err := bound.Target.Validate(); err != nil {
					return Response{}, errors.New("invalid canonical target projection")
				}
				selected = append(selected, query.Scope.view(bound.Target))
			}
			sort.Slice(selected, func(i, j int) bool { return selected[i].ID < selected[j].ID })
			response.Targets = selected
			return response, nil
		}
		candidates := make([]BoundTarget, 0, len(h.items))
		for _, item := range h.items {
			// The selection below does not mutate these values and clones
			// only visible targets. No intermediate deep-copy of every
			// private target or its maps is necessary while holding mu.
			candidates = append(candidates, item)
		}
		selected, err := selectCached(query.Scope, h.runID, query.WorkspaceID, query.Targets, candidates)
		if err != nil {
			return Response{}, err
		}
		sort.Slice(selected, func(i, j int) bool { return selected[i].ID < selected[j].ID })
		response.Targets = selected
		return response, nil
	}
	response.Mode = ModeDelta
	if since == h.revision {
		return response, nil
	}
	// Aggregate by target ID: only the FINAL committed state and the first
	// previous scope binding are exposed, never intermediate private updates.
	entries := make(map[TargetID]change)
	wanted := make(map[TargetID]bool, len(query.Targets))
	for _, id := range query.Targets {
		wanted[id] = true
	}
	for _, item := range h.changes {
		if item.revision <= since {
			continue
		}
		id := TargetID("")
		if item.after != nil {
			id = item.after.Target.ID
		} else {
			id = item.before.Target.ID
		}
		if len(wanted) > 0 && !wanted[id] {
			continue
		}
		if first, exists := entries[id]; exists {
			item.before = first.before
		}
		entries[id] = item
	}
	matched := make(map[TargetID]bool)
	for id, item := range entries {
		visible := func(value *BoundTarget) bool {
			return value != nil && (query.WorkspaceID == "" || value.WorkspaceID == query.WorkspaceID) && query.Scope.allowed(*value)
		}
		if visible(item.after) {
			response.Targets = append(response.Targets, query.Scope.view(item.after.Target))
			matched[id] = true
		} else if visible(item.before) {
			response.Removed = append(response.Removed, id)
			matched[id] = true
		}
	}
	// An explicit selector cannot be used to test existence/authorization.
	// An ID absent now is acceptable only if it was a visible tombstone.
	for _, id := range query.Targets {
		if matched[id] {
			continue
		}
		if current, ok := h.items[id]; !ok || !query.Scope.allowed(current) ||
			(query.WorkspaceID != "" && current.WorkspaceID != query.WorkspaceID) {
			return Response{}, ErrNotFound
		}
	}
	sort.Slice(response.Targets, func(i, j int) bool { return response.Targets[i].ID < response.Targets[j].ID })
	sort.Slice(response.Removed, func(i, j int) bool { return response.Removed[i] < response.Removed[j] })
	response.Changed = len(response.Targets) != 0 || len(response.Removed) != 0
	return response, nil
}

// The caller has already validated the scope outside the mutex. This inner
// selection performs only immutable membership checks; arbitrary external
// claim-owner callbacks must never run while holding the hub mutex.
func selectCached(s Scope, runID, workspace string, requested []TargetID, candidates []BoundTarget) ([]Target, error) {
	wanted := make(map[TargetID]bool, len(requested))
	for _, id := range requested {
		wanted[id] = true
	}
	matched := make(map[TargetID]bool, len(wanted))
	result := make([]Target, 0, len(candidates))
	for _, bound := range candidates {
		if len(requested) > 0 && !wanted[bound.Target.ID] {
			continue
		}
		if workspace != "" && bound.WorkspaceID != workspace {
			continue
		}
		if !s.allowed(bound) {
			continue
		}
		if err := bound.Target.Validate(); err != nil {
			return nil, errors.New("invalid canonical target projection")
		}
		if matched[bound.Target.ID] {
			return nil, errors.New("duplicate scoped status target")
		}
		matched[bound.Target.ID] = true
		result = append(result, s.view(bound.Target))
	}
	if len(requested) > 0 && len(matched) != len(wanted) {
		return nil, ErrNotFound
	}
	return result, nil
}
