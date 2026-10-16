package control

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

type SyncStatusQuery struct {
	Target      statussync.TargetID
	Targets     []statussync.TargetID
	WorkspaceID string
	Since       string
	Wait        time.Duration
	PageAfter   statussync.TargetID
	PageCursor  string
}

func QuerySyncStatus(ctx context.Context, query SyncStatusQuery) (statussync.Response, error) {
	return QuerySyncStatusAt(ctx, config.RootPath(), query)
}

// QuerySyncStatusAt uses the existing local control file + bearer and checks
// the response run against that authority. It does not create a new login,
// workspace grant or client-side status polling loop.
func QuerySyncStatusAt(ctx context.Context, root string, query SyncStatusQuery) (statussync.Response, error) {
	if query.Target != "" && len(query.Targets) > 0 || len(query.Targets) > 100 || query.Wait < 0 || query.Wait > 25*time.Second ||
		(query.PageAfter != "" && (query.Target != "" || len(query.Targets) != 0 || query.Since != "")) ||
		(query.PageAfter == "") != (query.PageCursor == "") {
		return statussync.Response{}, errors.New("invalid sync status selector or wait")
	}
	values := make(url.Values)
	if query.Target != "" {
		if _, _, err := statussync.ParseTargetID(string(query.Target)); err != nil {
			return statussync.Response{}, errors.New("invalid sync status target")
		}
		values.Set("target", string(query.Target))
	}
	if len(query.Targets) > 0 {
		items := make([]string, 0, len(query.Targets))
		seen := make(map[statussync.TargetID]bool, len(query.Targets))
		for _, id := range query.Targets {
			if _, _, err := statussync.ParseTargetID(string(id)); err != nil || seen[id] {
				return statussync.Response{}, errors.New("invalid sync status target list")
			}
			seen[id] = true
			items = append(items, string(id))
		}
		values.Set("targets", strings.Join(items, ","))
	}
	if query.WorkspaceID != "" {
		if _, err := statussync.MakeTargetID(statussync.KindWorkspace, query.WorkspaceID); err != nil {
			return statussync.Response{}, errors.New("invalid status workspace selector")
		}
		values.Set("workspace_id", query.WorkspaceID)
	}
	if query.Since != "" {
		values.Set("since", query.Since)
	}
	if query.Wait > 0 {
		values.Set("wait_ms", strconv.FormatInt(query.Wait.Milliseconds(), 10))
	}
	if query.PageAfter != "" {
		if _, _, err := statussync.ParseTargetID(string(query.PageAfter)); err != nil {
			return statussync.Response{}, errors.New("invalid status page boundary")
		}
		values.Set("page_after", string(query.PageAfter))
		values.Set("page_cursor", query.PageCursor)
	}
	path := "/sync/status"
	if len(values) > 0 {
		path += "?" + values.Encode()
	}
	var response statussync.Response
	state, err := RequestAt(ctx, root, http.MethodGet, path, nil, &response)
	if err != nil {
		return statussync.Response{}, err
	}
	if state.RunID == "" || state.RunID != response.RunID || response.Validate() != nil {
		return statussync.Response{}, errors.New("sync status runtime identity or response contract changed")
	}
	return response, nil
}
