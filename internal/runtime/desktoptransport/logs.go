package desktoptransport

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
)

const (
	LogsQueryRequestName  = "logs.query"
	LogsReadRequestName   = "logs.read"
	defaultLogsQueryLimit = 100
	maxLogsQueryLimit     = 200
	maxLogFilterBytes     = 1024
	maxLogComponents      = 32
	logsCursorVersion     = 1
)

type LogsQueryRequest struct {
	Limit      int      `json:"limit,omitempty"`
	All        bool     `json:"all,omitempty"`
	Since      string   `json:"since,omitempty"`
	Until      string   `json:"until,omitempty"`
	Session    string   `json:"session,omitempty"`
	Level      string   `json:"level,omitempty"`
	Components []string `json:"components,omitempty"`
	Workspace  string   `json:"workspace,omitempty"`
	Tool       string   `json:"tool,omitempty"`
	Status     string   `json:"status,omitempty"`
	Source     string   `json:"source,omitempty"`
	Event      string   `json:"event,omitempty"`
	Grep       string   `json:"grep,omitempty"`
	Cursor     string   `json:"cursor,omitempty"`
}

type LogsQueryResult struct {
	Events           []runtimeevent.Event `json:"events"`
	HasMore          bool                 `json:"has_more,omitempty"`
	NextCursor       string               `json:"next_cursor,omitempty"`
	OversizedOmitted int                  `json:"oversized_omitted,omitempty"`
}

type logsCursor struct {
	Version  int    `json:"v"`
	Filter   string `json:"f"`
	RunID    string `json:"r"`
	Sequence uint64 `json:"s"`
	Since    string `json:"since,omitempty"`
	Until    string `json:"until,omitempty"`
}

func queryDesktopLogs(ctx context.Context, journal *runtimeevent.Journal, currentRunID string, raw json.RawMessage) (LogsQueryResult, error) {
	if journal == nil {
		return LogsQueryResult{}, &application.OperationError{Code: application.ErrorUnavailable, Retryable: true, Err: errors.New("runtime event journal is unavailable")}
	}
	request, err := decodeStrictJSON[LogsQueryRequest](raw)
	if err != nil {
		return LogsQueryResult{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if err := validateLogsQueryRequest(&request); err != nil {
		return LogsQueryResult{}, err
	}

	query, err := application.BuildLogsQueryContext(ctx, application.LogsQueryOptions{
		Tail:       0,
		All:        request.All,
		Since:      request.Since,
		Until:      request.Until,
		Session:    request.Session,
		Level:      request.Level,
		Components: strings.Join(request.Components, ","),
		Workspace:  request.Workspace,
		Tool:       request.Tool,
		Status:     request.Status,
		Source:     request.Source,
		Event:      request.Event,
		Grep:       request.Grep,
	}, time.Now().UTC())
	if err != nil {
		return LogsQueryResult{}, normalizeLogsQueryError(err)
	}
	if !request.All && strings.TrimSpace(request.Session) == "" {
		query.RunID = strings.TrimSpace(currentRunID)
	}
	filterHash, err := logsFilterHash(query, request)
	if err != nil {
		return LogsQueryResult{}, &application.OperationError{Code: application.ErrorInternal, Err: err}
	}

	var before *runtimeevent.Cursor
	cursorState := logsCursor{}
	if strings.TrimSpace(request.Cursor) != "" {
		cursorState, err = decodeLogsCursor(request.Cursor)
		if err != nil || cursorState.Filter != filterHash {
			return LogsQueryResult{}, applicationOperationError(application.ErrorInvalidArgument)
		}
		if cursorState.Since != "" {
			value, parseErr := time.Parse(time.RFC3339Nano, cursorState.Since)
			if parseErr != nil {
				return LogsQueryResult{}, applicationOperationError(application.ErrorInvalidArgument)
			}
			query.Since = &value
		} else {
			query.Since = nil
		}
		if cursorState.Until != "" {
			value, parseErr := time.Parse(time.RFC3339Nano, cursorState.Until)
			if parseErr != nil {
				return LogsQueryResult{}, applicationOperationError(application.ErrorInvalidArgument)
			}
			query.Until = &value
		} else {
			query.Until = nil
		}
		before = &runtimeevent.Cursor{RunID: cursorState.RunID, Sequence: cursorState.Sequence}
	}

	visibility := logger.VisibilityDefault
	if request.Event == "tool.call.*" && query.EventGlob == "tool.call.*" {
		visibility = logger.VisibilityVerbose
	}
	page, err := journal.QueryBefore(query, visibility, before, request.Limit)
	if err != nil {
		if errors.Is(err, runtimeevent.ErrCursorExpired) {
			return LogsQueryResult{}, &application.OperationError{
				Code: application.ErrorConflict, Retryable: true, Stale: true, Err: err,
			}
		}
		return LogsQueryResult{}, &application.OperationError{Code: application.ErrorUnavailable, Retryable: true, Err: err}
	}
	events := page.Events
	if visibility == logger.VisibilityVerbose {
		filtered := make([]runtimeevent.Event, 0, len(events))
		for _, event := range events {
			switch event.Name {
			case "tool.call.started", "tool.call.completed", "tool.call.failed", "tool.call.cancelled":
				filtered = append(filtered, event)
			}
		}
		events = filtered
	}
	result := LogsQueryResult{
		Events:  runtimeevent.PublicEvents(events),
		HasMore: page.HasMore,
	}
	var anchor *runtimeevent.Event
	if len(page.Events) > 0 {
		value := page.Events[0]
		anchor = &value
	}
	return finalizeLogsQueryResult(result, filterHash, query, anchor), nil
}

func readDesktopLogs(ctx context.Context, journal *runtimeevent.Journal, currentRunID string, raw json.RawMessage) (LogsQueryResult, error) {
	request, err := decodeStrictJSON[LogsQueryRequest](raw)
	if err != nil {
		return LogsQueryResult{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if request.All || strings.TrimSpace(request.Session) != "" {
		return LogsQueryResult{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	return queryDesktopLogs(ctx, journal, currentRunID, raw)
}

func validateLogsQueryRequest(request *LogsQueryRequest) error {
	if request == nil {
		return applicationOperationError(application.ErrorInvalidArgument)
	}
	if request.Limit < 0 {
		return applicationOperationError(application.ErrorInvalidArgument)
	}
	if request.Limit == 0 {
		request.Limit = defaultLogsQueryLimit
	}
	if request.Limit > maxLogsQueryLimit {
		request.Limit = maxLogsQueryLimit
	}
	if len(request.Components) > maxLogComponents {
		return applicationOperationError(application.ErrorInvalidArgument)
	}
	request.Cursor = strings.TrimSpace(request.Cursor)
	if len(request.Cursor) > maxLogFilterBytes*2 {
		return applicationOperationError(application.ErrorInvalidArgument)
	}
	for index := range request.Components {
		request.Components[index] = strings.TrimSpace(request.Components[index])
		if len(request.Components[index]) > maxLogFilterBytes {
			return applicationOperationError(application.ErrorInvalidArgument)
		}
	}
	values := []string{
		request.Since, request.Until, request.Session, request.Level, request.Workspace,
		request.Tool, request.Status, request.Source, request.Event, request.Grep,
	}
	for _, value := range values {
		if len(value) > maxLogFilterBytes {
			return applicationOperationError(application.ErrorInvalidArgument)
		}
	}
	return nil
}

func logsFilterHash(query runtimeevent.Query, request LogsQueryRequest) (string, error) {
	normalized := struct {
		RunID       string   `json:"run_id,omitempty"`
		MinLevel    string   `json:"min_level,omitempty"`
		Components  []string `json:"components,omitempty"`
		WorkspaceID string   `json:"workspace_id,omitempty"`
		Tool        string   `json:"tool,omitempty"`
		Status      string   `json:"status,omitempty"`
		Source      string   `json:"source,omitempty"`
		EventGlob   string   `json:"event_glob,omitempty"`
		Grep        string   `json:"grep,omitempty"`
		SinceRaw    string   `json:"since_raw,omitempty"`
		UntilRaw    string   `json:"until_raw,omitempty"`
		All         bool     `json:"all,omitempty"`
	}{
		RunID: query.RunID, MinLevel: query.MinLevel, Components: append([]string(nil), query.Components...),
		WorkspaceID: query.WorkspaceID, Tool: query.Tool, Status: query.Status, Source: query.Source,
		EventGlob: query.EventGlob, Grep: query.Grep, SinceRaw: strings.TrimSpace(request.Since),
		UntilRaw: strings.TrimSpace(request.Until), All: request.All,
	}
	data, err := json.Marshal(normalized)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:16]), nil
}

func finalizeLogsQueryResult(result LogsQueryResult, filterHash string, query runtimeevent.Query, anchor *runtimeevent.Event) LogsQueryResult {
	for {
		result.NextCursor = ""
		if result.HasMore && anchor != nil {
			cursor := logsCursor{
				Version: logsCursorVersion, Filter: filterHash, RunID: anchor.RunID, Sequence: anchor.Sequence,
			}
			if query.Since != nil {
				cursor.Since = query.Since.UTC().Format(time.RFC3339Nano)
			}
			if query.Until != nil {
				cursor.Until = query.Until.UTC().Format(time.RFC3339Nano)
			}
			result.NextCursor, _ = encodeLogsCursor(cursor)
		}
		data, err := json.Marshal(result)
		if err == nil && len(data) <= desktopprotocol.MaxPayloadBytes {
			return result
		}
		if len(result.Events) == 0 {
			result.HasMore = true
			continue
		}
		result.Events = append([]runtimeevent.Event(nil), result.Events[1:]...)
		result.OversizedOmitted++
		result.HasMore = true
	}
}

func encodeLogsCursor(cursor logsCursor) (string, error) {
	if cursor.Version == 0 {
		cursor.Version = logsCursorVersion
	}
	data, err := json.Marshal(cursor)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(data), nil
}

func decodeLogsCursor(raw string) (logsCursor, error) {
	var cursor logsCursor
	data, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return cursor, err
	}
	if len(data) > maxLogFilterBytes {
		return cursor, errors.New("logs cursor exceeds size limit")
	}
	decoded, err := decodeStrictJSON[logsCursor](data)
	if err != nil {
		return logsCursor{}, err
	}
	cursor = decoded
	if cursor.Version != logsCursorVersion || strings.TrimSpace(cursor.Filter) == "" ||
		strings.TrimSpace(cursor.RunID) == "" || cursor.Sequence == 0 {
		return logsCursor{}, errors.New("logs cursor is invalid")
	}
	return cursor, nil
}

func normalizeLogsQueryError(err error) error {
	if err == nil {
		return nil
	}
	var operationErr *application.OperationError
	if errors.As(err, &operationErr) {
		return err
	}
	return &application.OperationError{Code: application.ErrorInvalidArgument, Err: err}
}
