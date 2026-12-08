package statussync

import (
	"context"
	"errors"
	"sort"
)

// ErrPageSnapshotChanged means a full catalog page was requested using a
// signed cursor from an earlier revision or different authenticated scope.
// The caller may map it to a conflict, never to an authorization grant.
var ErrPageSnapshotChanged = errors.New("status page snapshot changed")

// QueryFullPage is a bounded read of a FULL catalog (no target selectors or
// delta). Unlike Query's complete Go result, it only clones up to limit
// authorized targets and never copies private target maps into intermediate
// slices. Status HTTP uses this after its existing bearer authentication.
// Cursor creation, revision fencing, owner binding and scope remain in Hub.
func (h *Hub) QueryFullPage(ctx context.Context, query HubQuery, pageAfter TargetID, pageCursor string, limit int) (Response, error) {
	if h == nil || ctx == nil {
		return Response{}, errors.New("status hub unavailable")
	}
	if limit < 1 || limit > 512 || query.Since != "" || query.Wait != 0 || len(query.Targets) != 0 ||
		(pageAfter == "") != (pageCursor == "") {
		return Response{}, errors.New("invalid paginated status query")
	}
	if pageAfter != "" {
		if _, _, err := ParseTargetID(string(pageAfter)); err != nil {
			return Response{}, errors.New("invalid status page boundary")
		}
	}
	if err := query.Scope.ValidateQuery(query.RunID, query.WorkspaceID, nil); err != nil {
		return Response{}, err
	}
	if query.RunID != h.runID {
		return Response{}, errors.New("status run changed")
	}
	if err := ctx.Err(); err != nil {
		return Response{}, err
	}
	// Match Query's released behavior: on a caller deadline, preserve the
	// last sanitized committed cache rather than claiming an empty catalog.
	if err := h.reconcileIfDue(ctx, false); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return Response{}, err
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return Response{}, errors.New("status hub is closed")
	}
	response := Response{SchemaVersion: SchemaVersion, RunID: h.runID, Revision: h.revision, Mode: ModeFull, Changed: true,
		Targets: []Target{}, Removed: []TargetID{}, Errors: []StatusError{}}
	response.Cursor = h.cursor(query.Scope, query.WorkspaceID, nil, h.revision)
	if pageAfter != "" {
		previous, valid := h.verifyCursor(pageCursor, query.Scope, query.WorkspaceID, nil)
		if !valid || previous != h.revision {
			h.mu.Unlock()
			return Response{}, ErrPageSnapshotChanged
		}
	}
	ids := make([]TargetID, 0, min(len(h.items), limit+1))
	for id, bound := range h.items {
		if id <= pageAfter || (query.WorkspaceID != "" && bound.WorkspaceID != query.WorkspaceID) || !query.Scope.allowed(bound) {
			continue
		}
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	last := min(len(ids), limit)
	for _, id := range ids[:last] {
		bound := h.items[id]
		if err := bound.Target.Validate(); err != nil {
			h.mu.Unlock()
			return Response{}, errors.New("invalid canonical target projection")
		}
		response.Targets = append(response.Targets, query.Scope.view(bound.Target))
	}
	if len(ids) > limit {
		response.NextPage = response.Targets[last-1].ID
	}
	h.mu.Unlock()
	// A claim may be revoked while constructing the page. Revalidate outside
	// the mutex, as required by the canonical callback ownership contract.
	if err := query.Scope.ValidateQuery(query.RunID, query.WorkspaceID, nil); err != nil {
		return Response{}, err
	}
	return response, nil
}
