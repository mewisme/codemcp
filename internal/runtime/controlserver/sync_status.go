package controlserver

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/runtime/statussync"
)

const (
	maxSyncStatusWait       = 25 * time.Second
	maxSyncStatusSelectors  = 100
	maxSyncStatusTargets    = 512
	maxSyncStatusBodyBytes  = 1024 * 1024
	maxSyncStatusQueryBytes = 16 * 1024
	maxSyncStatusWaiters    = 64
)

type syncStatusRequest struct {
	statussync.HubQuery
	pageAfter  statussync.TargetID
	pageCursor string
	pageSet    bool
}

// The bearer check is the existing local runtime-control authority. A scope
// supplier is called only after authentication, and must resolve the server's
// actual operator/workspace grants rather than interpreting HTTP parameters.
func registerSyncStatusRoute(mux *http.ServeMux, token, runID string, hub *statussync.Hub, scopeForOperator func(context.Context) (statussync.Scope, error)) {
	waiters := make(chan struct{}, maxSyncStatusWaiters)
	mux.HandleFunc("/sync/status", authenticatedControl(token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		parsed, err := parseSyncStatusQuery(r)
		if err != nil {
			writeSyncStatusError(w, http.StatusBadRequest, "invalid_query")
			return
		}
		select {
		case waiters <- struct{}{}:
			defer func() { <-waiters }()
		default:
			writeSyncStatusError(w, http.StatusServiceUnavailable, "busy")
			return
		}
		scope, err := scopeForOperator(r.Context())
		if err != nil {
			writeSyncStatusError(w, http.StatusServiceUnavailable, "scope_unavailable")
			return
		}
		query := parsed.HubQuery
		query.RunID, query.Scope = runID, scope
		// Fail invalid/revoked/unauthorized selectors before inspecting any hub
		// state; for hidden and absent targets return the same status/code.
		if err := scope.ValidateQuery(runID, query.WorkspaceID, query.Targets); err != nil {
			writeSyncStatusError(w, http.StatusNotFound, "target_unavailable")
			return
		}
		result, err := hub.Query(r.Context(), query)
		if err != nil {
			if errors.Is(err, statussync.ErrNotFound) {
				writeSyncStatusError(w, http.StatusNotFound, "target_unavailable")
				return
			}
			writeSyncStatusError(w, http.StatusServiceUnavailable, "status_unavailable")
			return
		}
		// Full-page cursor is signed and bound to run, operator grant,
		// workspace, selector set and immutable hub revision.
		if parsed.pageSet && (len(result.Cursor) != len(parsed.pageCursor) || subtle.ConstantTimeCompare([]byte(result.Cursor), []byte(parsed.pageCursor)) != 1) {
			writeSyncStatusError(w, http.StatusConflict, "page_snapshot_changed")
			return
		}
		if parsed.pageSet {
			filtered := result.Targets[:0]
			for _, target := range result.Targets {
				if target.ID > parsed.pageAfter {
					filtered = append(filtered, target)
				}
			}
			result.Targets = filtered
		}
		if result.Mode == statussync.ModeFull && len(result.Targets) > maxSyncStatusTargets {
			result.Targets = result.Targets[:maxSyncStatusTargets]
			result.NextPage = result.Targets[len(result.Targets)-1].ID
		}
		if len(result.Targets)+len(result.Removed) > maxSyncStatusTargets {
			writeSyncStatusError(w, http.StatusRequestEntityTooLarge, "narrow_selection_required")
			return
		}
		encoded, err := json.Marshal(result)
		if err != nil || len(encoded) > maxSyncStatusBodyBytes || result.Validate() != nil {
			writeSyncStatusError(w, http.StatusRequestEntityTooLarge, "narrow_selection_required")
			return
		}
		_, _ = w.Write(append(encoded, '\n'))
	}))
}

func parseSyncStatusQuery(r *http.Request) (syncStatusRequest, error) {
	var req syncStatusRequest
	q := &req.HubQuery
	if len(r.URL.RawQuery) > maxSyncStatusQueryBytes {
		return req, errors.New("query too large")
	}
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return req, errors.New("invalid query encoding")
	}
	allowed := map[string]bool{"target": true, "targets": true, "workspace_id": true, "since": true, "wait_ms": true, "page_after": true, "page_cursor": true}
	for key, list := range values {
		if !allowed[key] || len(list) != 1 {
			return req, errors.New("invalid query key")
		}
	}
	if _, hasSingle := values["target"]; hasSingle && values.Has("targets") {
		return req, errors.New("conflicting selectors")
	}
	if values.Has("target") {
		q.Targets = []statussync.TargetID{statussync.TargetID(values.Get("target"))}
	} else if values.Has("targets") {
		raw := strings.Split(values.Get("targets"), ",")
		if len(raw) > maxSyncStatusSelectors {
			return req, errors.New("too many selectors")
		}
		for _, id := range raw {
			q.Targets = append(q.Targets, statussync.TargetID(id))
		}
	}
	seen := make(map[statussync.TargetID]bool, len(q.Targets))
	for _, id := range q.Targets {
		if _, _, err := statussync.ParseTargetID(string(id)); err != nil || seen[id] {
			return req, errors.New("invalid or duplicate target selector")
		}
		seen[id] = true
	}
	q.WorkspaceID, q.Since = values.Get("workspace_id"), values.Get("since")
	if values.Has("workspace_id") && q.WorkspaceID == "" {
		return req, errors.New("invalid workspace selector")
	}
	if q.WorkspaceID != "" {
		if _, err := statussync.MakeTargetID(statussync.KindWorkspace, q.WorkspaceID); err != nil {
			return req, errors.New("invalid workspace selector")
		}
	}
	if values.Has("since") && (q.Since == "" || len(q.Since) > 512) {
		return req, errors.New("invalid status cursor")
	}
	if values.Has("wait_ms") {
		value := values.Get("wait_ms")
		if value == "" || strings.Trim(value, "0123456789") != "" {
			return req, errors.New("invalid wait duration")
		}
		ms, err := strconv.ParseInt(value, 10, 64)
		if err != nil || ms < 0 || ms > maxSyncStatusWait.Milliseconds() {
			return req, errors.New("wait duration exceeds limit")
		}
		q.Wait = time.Duration(ms) * time.Millisecond
	}
	// No historical cursor means a full snapshot immediately, not 25 seconds
	// of fake long-poll on a first-time client.
	if q.Since == "" {
		q.Wait = 0
	}
	if values.Has("page_after") || values.Has("page_cursor") {
		if !values.Has("page_after") || !values.Has("page_cursor") || q.Since != "" || len(q.Targets) != 0 {
			return req, errors.New("pagination requires a full all-target query")
		}
		req.pageAfter = statussync.TargetID(values.Get("page_after"))
		if _, _, err := statussync.ParseTargetID(string(req.pageAfter)); err != nil {
			return req, errors.New("invalid pagination boundary")
		}
		req.pageCursor = values.Get("page_cursor")
		if req.pageCursor == "" || len(req.pageCursor) > 512 {
			return req, errors.New("invalid pagination cursor")
		}
		req.pageSet = true
	}
	return req, nil
}

func writeSyncStatusError(w http.ResponseWriter, code int, reason string) {
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": reason})
}
