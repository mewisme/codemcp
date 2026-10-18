package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/charmbracelet/x/ansi"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/sequence"
)

const (
	StreamRuntimeEvents = "runtime.events"
	StreamActivity      = "runtime.activity"
	StreamApprovals     = "runtime.approvals"
	StreamExecutions    = "runtime.executions"
	StreamCompletions   = "runtime.completions"
	StreamToolCalls     = "runtime.tool_calls"
	StreamManagedAgents = "runtime.managed_agents"
	StreamAgentSurfaces = "runtime.agent_surfaces"

	defaultStreamSnapshotLimit = 64
	maxStreamSnapshotLimit     = 256
	maxStreamSubscriptions     = 16
	maxStreamBatchEvents       = 32
	streamFlushInterval        = 50 * time.Millisecond
	streamHeartbeatInterval    = 15 * time.Second
	streamWriteTimeout         = 5 * time.Second
)

type StreamSources struct {
	Journal     *runtimeevent.Journal
	Events      *runtimeevent.Stream
	Activity    *activity.Stream
	Approvals   *approval.Manager
	Executions  *shellruntime.ExecutionHub
	Completions *agentcompletion.Service
	Agents      *managedagent.Manager
}

type SubscribePayload struct {
	Cursor        uint64 `json:"cursor,omitempty"`
	SnapshotLimit int    `json:"snapshot_limit,omitempty"`
	WorkspaceID   string `json:"workspace_id,omitempty"`
}

type EventBatchPayload struct {
	Snapshot       bool              `json:"snapshot,omitempty"`
	Resync         bool              `json:"resync,omitempty"`
	FirstSequence  uint64            `json:"first_sequence,omitempty"`
	LastSequence   uint64            `json:"last_sequence,omitempty"`
	LatestSequence uint64            `json:"latest_sequence"`
	Events         []json.RawMessage `json:"events"`
	State          json.RawMessage   `json:"state,omitempty"`
	StateTruncated bool              `json:"state_truncated,omitempty"`
}

type GapPayload struct {
	Reason                  string `json:"reason"`
	RequestedSequence       uint64 `json:"requested_sequence,omitempty"`
	DroppedSequence         uint64 `json:"dropped_sequence,omitempty"`
	OldestAvailableSequence uint64 `json:"oldest_available_sequence,omitempty"`
	LatestSequence          uint64 `json:"latest_sequence"`
	ResyncRequired          bool   `json:"resync_required"`
}

type desktopStreamEvent struct {
	Sequence uint64
	Payload  json.RawMessage
	Err      error
}

type desktopStreamSource struct {
	latest          uint64
	oldest          uint64
	retained        []desktopStreamEvent
	historyComplete bool
	state           json.RawMessage
	events          <-chan desktopStreamEvent
	overflow        <-chan sequence.Overflow
	latestSequence  func() uint64
	close           func()
}

func (source desktopStreamSource) cursorExpired(cursor uint64) bool {
	if cursor == 0 || cursor >= source.latest {
		return false
	}
	if source.historyComplete {
		return false
	}
	if source.oldest == 0 {
		return true
	}
	return cursor+1 < source.oldest
}

type desktopSubscriptionRegistry struct {
	mu       sync.Mutex
	sessions map[desktopprotocol.SessionID]map[desktopprotocol.SubscriptionID]context.CancelFunc
}

func newDesktopSubscriptionRegistry() *desktopSubscriptionRegistry {
	return &desktopSubscriptionRegistry{sessions: map[desktopprotocol.SessionID]map[desktopprotocol.SubscriptionID]context.CancelFunc{}}
}

func (registry *desktopSubscriptionRegistry) add(sessionID desktopprotocol.SessionID, subscriptionID desktopprotocol.SubscriptionID, cancel context.CancelFunc) error {
	if registry == nil {
		return desktopProtocolError(desktopprotocol.ErrorUnavailable, "desktop stream registry is unavailable")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	subscriptions := registry.sessions[sessionID]
	if subscriptions == nil {
		subscriptions = map[desktopprotocol.SubscriptionID]context.CancelFunc{}
		registry.sessions[sessionID] = subscriptions
	}
	if _, exists := subscriptions[subscriptionID]; exists {
		return desktopProtocolError(desktopprotocol.ErrorConflict, "desktop subscription already exists")
	}
	if len(subscriptions) >= maxStreamSubscriptions {
		return desktopProtocolError(desktopprotocol.ErrorUnavailable, "desktop subscription limit reached")
	}
	subscriptions[subscriptionID] = cancel
	return nil
}

func (registry *desktopSubscriptionRegistry) remove(sessionID desktopprotocol.SessionID, subscriptionID desktopprotocol.SubscriptionID) {
	if registry == nil {
		return
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	subscriptions := registry.sessions[sessionID]
	if subscriptions == nil {
		return
	}
	delete(subscriptions, subscriptionID)
	if len(subscriptions) == 0 {
		delete(registry.sessions, sessionID)
	}
}

func (registry *desktopSubscriptionRegistry) unsubscribe(sessionID desktopprotocol.SessionID, subscriptionID desktopprotocol.SubscriptionID) bool {
	if registry == nil {
		return false
	}
	registry.mu.Lock()
	subscriptions := registry.sessions[sessionID]
	cancel, exists := subscriptions[subscriptionID]
	if exists {
		delete(subscriptions, subscriptionID)
		if len(subscriptions) == 0 {
			delete(registry.sessions, sessionID)
		}
	}
	registry.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return exists
}

func (registry *desktopSubscriptionRegistry) closeSession(sessionID desktopprotocol.SessionID) {
	if registry == nil {
		return
	}
	registry.mu.Lock()
	subscriptions := registry.sessions[sessionID]
	delete(registry.sessions, sessionID)
	cancels := make([]context.CancelFunc, 0, len(subscriptions))
	for _, cancel := range subscriptions {
		cancels = append(cancels, cancel)
	}
	registry.mu.Unlock()
	for _, cancel := range cancels {
		if cancel != nil {
			cancel()
		}
	}
}

func (registry *desktopSubscriptionRegistry) closeAll() {
	if registry == nil {
		return
	}
	registry.mu.Lock()
	sessions := registry.sessions
	registry.sessions = map[desktopprotocol.SessionID]map[desktopprotocol.SubscriptionID]context.CancelFunc{}
	registry.mu.Unlock()
	for _, subscriptions := range sessions {
		for _, cancel := range subscriptions {
			if cancel != nil {
				cancel()
			}
		}
	}
}

func (registry *desktopSubscriptionRegistry) count(sessionID desktopprotocol.SessionID) int {
	if registry == nil {
		return 0
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	return len(registry.sessions[sessionID])
}

func normalizeSubscribePayload(raw json.RawMessage) (SubscribePayload, error) {
	payload, err := decodeStrictJSON[SubscribePayload](raw)
	if err != nil {
		return SubscribePayload{}, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "desktop subscription payload is invalid")
	}
	payload.WorkspaceID = strings.TrimSpace(payload.WorkspaceID)
	if payload.SnapshotLimit < 0 || len(payload.WorkspaceID) > 256 {
		return SubscribePayload{}, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "desktop subscription bounds are invalid")
	}
	if payload.SnapshotLimit == 0 {
		payload.SnapshotLimit = defaultStreamSnapshotLimit
	}
	if payload.SnapshotLimit > maxStreamSnapshotLimit {
		payload.SnapshotLimit = maxStreamSnapshotLimit
	}
	return payload, nil
}

func (server *Server) openDesktopStreamSource(ctx context.Context, name string, request SubscribePayload) (desktopStreamSource, error) {
	switch strings.TrimSpace(name) {
	case StreamRuntimeEvents:
		return server.openRuntimeEvents(ctx, request)
	case StreamActivity:
		return server.openActivity(ctx, request)
	case StreamApprovals:
		return server.openApprovals(ctx, request)
	case StreamExecutions:
		return server.openExecutions(ctx, request)
	case StreamCompletions:
		return server.openCompletions(ctx, request)
	case StreamToolCalls:
		return server.openToolCalls(ctx, request)
	case StreamManagedAgents:
		return server.openManagedAgents(ctx, request)
	case StreamAgentSurfaces:
		return server.openAgentSurfaces(ctx, request)
	default:
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnsupported, "desktop stream is unsupported")
	}
}

func (server *Server) openRuntimeEvents(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	stream := server.streams.Events
	if stream == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "runtime event stream is unavailable")
	}
	sub, snapshot := stream.SubscribeSnapshot(0)
	project := func(value runtimeevent.Event) (desktopStreamEvent, bool) {
		if value.Visibility > logger.VisibilityDefault || (request.WorkspaceID != "" && value.WorkspaceID != request.WorkspaceID) {
			return desktopStreamEvent{}, false
		}
		return marshalStreamEvent(value.Sequence, runtimeevent.PublicEvent(value))
	}
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		historyComplete: snapshot.LatestSequence == 0,
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  stream.LatestSequence,
		close:           sub.Close,
	}, nil
}

func (server *Server) openActivity(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	stream := server.streams.Activity
	if stream == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "runtime activity stream is unavailable")
	}
	sub, snapshot := stream.SubscribeSnapshot(activity.MaxRecentEvents)
	project := func(value activity.Event) (desktopStreamEvent, bool) {
		if request.WorkspaceID != "" && value.WorkspaceID != request.WorkspaceID {
			return desktopStreamEvent{}, false
		}
		return marshalStreamEvent(value.Sequence, activity.PublicEvent(value))
	}
	retained, _ := projectRetained(snapshot.Events, project)
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		oldest:          firstActivitySequence(snapshot.Events),
		retained:        retained,
		historyComplete: len(snapshot.Events) < activity.MaxRecentEvents,
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  stream.LatestSequence,
		close:           sub.Close,
	}, nil
}

func (server *Server) openApprovals(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	if server.streams.Approvals == nil || server.streams.Approvals.Events() == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "approval stream is unavailable")
	}
	stream := server.streams.Approvals.Events()
	sub, snapshot := stream.SubscribeSnapshot(maxStreamSnapshotLimit)
	project := func(value approval.Event) (desktopStreamEvent, bool) {
		if request.WorkspaceID != "" && value.WorkspaceID != request.WorkspaceID {
			return desktopStreamEvent{}, false
		}
		if value.Subject == approval.EventSubjectRequest && value.Status == approval.StatusPending && !value.ExpiresAt.IsZero() && !time.Now().Before(value.ExpiresAt) {
			return desktopStreamEvent{}, false
		}
		return marshalStreamEvent(value.Sequence, approval.PublicEvent(value))
	}
	retained, _ := projectRetained(snapshot.Events, project)
	requests, err := approval.NewReviewService(server.streams.Approvals).List(approval.Filter{Status: approval.StatusPending})
	if err != nil {
		sub.Close()
		return desktopStreamSource{}, err
	}
	if request.WorkspaceID != "" {
		filtered := requests[:0]
		for _, value := range requests {
			if value.WorkspaceID == request.WorkspaceID {
				filtered = append(filtered, value)
			}
		}
		requests = filtered
	}
	requests = tailSlice(approval.PublicRequests(requests), request.SnapshotLimit)
	state := marshalStreamState(map[string]any{"requests": requests})
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		oldest:          firstApprovalSequence(snapshot.Events),
		retained:        retained,
		historyComplete: len(snapshot.Events) < maxStreamSnapshotLimit,
		state:           state,
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  stream.LatestSequence,
		close:           sub.Close,
	}, nil
}

func (server *Server) openExecutions(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	hub := server.streams.Executions
	if hub == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "execution stream is unavailable")
	}
	sub, snapshot := hub.SubscribeFeed("")
	if sub == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "execution stream is unavailable")
	}
	project := func(value shellruntime.ExecutionFeedEvent) (desktopStreamEvent, bool) {
		if request.WorkspaceID != "" && value.WorkspaceID != request.WorkspaceID {
			return desktopStreamEvent{}, false
		}
		return marshalStreamEvent(value.Sequence, shellruntime.PublicExecutionFeedEvent(value))
	}
	retained, _ := projectRetained(snapshot.Events, project)
	executions := snapshot.Executions
	if request.WorkspaceID != "" {
		filtered := executions[:0]
		for _, value := range executions {
			if value.WorkspaceID == request.WorkspaceID {
				filtered = append(filtered, value)
			}
		}
		executions = filtered
	}
	executions = tailSlice(shellruntime.PublicExecutionInfos(executions), request.SnapshotLimit)
	state := marshalStreamState(map[string]any{"executions": executions})
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		oldest:          firstExecutionSequence(snapshot.Events),
		retained:        retained,
		historyComplete: len(snapshot.Events) < shellruntime.MaxExecutionFeedEvents,
		state:           state,
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		close:           sub.Close,
	}, nil
}

func (server *Server) openCompletions(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	service := server.streams.Completions
	if service == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "completion stream is unavailable")
	}
	sub, snapshot := service.SubscribeSnapshot(maxStreamSnapshotLimit)
	project := func(value agentcompletion.Event) (desktopStreamEvent, bool) {
		if request.WorkspaceID != "" && value.Record.WorkspaceID != request.WorkspaceID {
			return desktopStreamEvent{}, false
		}
		return marshalStreamEvent(value.Sequence, value)
	}
	retained, _ := projectRetained(snapshot.Events, project)
	oldest := firstCompletionSequence(snapshot.Events)
	historyComplete := snapshot.LatestSequence == 0
	if request.Cursor > 0 && request.Cursor < snapshot.LatestSequence {
		const replayLimit = maxStreamSnapshotLimit + 1
		var (
			durable agentcompletion.Snapshot
			err     error
		)
		if request.WorkspaceID == "" {
			durable, err = service.Since(request.Cursor, replayLimit)
		} else {
			durable, err = service.SinceWorkspace(request.Cursor, request.WorkspaceID, replayLimit)
		}
		if err == nil && len(durable.Records) <= maxStreamSnapshotLimit {
			retained = retained[:0]
			for _, record := range durable.Records {
				if record.Sequence > snapshot.LatestSequence {
					break
				}
				event := agentcompletion.Event{
					ID: record.ID, Sequence: record.Sequence, Name: agentcompletion.EventAccepted,
					Record: record, Timestamp: record.CreatedAt,
				}
				item, _ := project(event)
				retained = append(retained, item)
			}
			if len(retained) > 0 {
				oldest = retained[0].Sequence
			}
			historyComplete = true
		}
	}
	var records []agentcompletion.Record
	var err error
	if request.WorkspaceID == "" {
		records, err = service.Recent(request.SnapshotLimit)
	} else {
		records, err = service.RecentWorkspace(request.WorkspaceID, request.SnapshotLimit)
	}
	if err != nil {
		sub.Close()
		return desktopStreamSource{}, err
	}
	records = completionRecordsThrough(records, snapshot.LatestSequence)
	state := marshalStreamState(map[string]any{"records": records})
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		oldest:          oldest,
		retained:        retained,
		historyComplete: historyComplete,
		state:           state,
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  service.LatestSequence,
		close:           sub.Close,
	}, nil
}

func (server *Server) openToolCalls(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	stream := server.streams.Activity
	if stream == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "tool call stream is unavailable")
	}
	sub, recent, latest := stream.SubscribeToolCallsSnapshot(activity.MaxRecentToolCalls)
	project := func(value activity.Event) (desktopStreamEvent, bool) {
		if request.WorkspaceID != "" && value.WorkspaceID != request.WorkspaceID {
			return desktopStreamEvent{}, false
		}
		return marshalStreamEvent(value.Sequence, activity.PublicEvent(value))
	}
	retained, _ := projectRetained(recent, project)
	records := activity.PublicToolCallRecords(stream.RecentToolCalls(request.SnapshotLimit))
	if request.WorkspaceID != "" {
		filtered := records[:0]
		for _, value := range records {
			if value.Latest.WorkspaceID == request.WorkspaceID {
				filtered = append(filtered, value)
			}
		}
		records = filtered
	}
	state := marshalStreamState(map[string]any{"records": records})
	return desktopStreamSource{
		latest:          latest,
		oldest:          firstActivitySequence(recent),
		retained:        retained,
		historyComplete: len(recent) < activity.MaxRecentToolCalls,
		state:           state,
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  stream.LatestSequence,
		close:           sub.Close,
	}, nil
}

func (server *Server) openManagedAgents(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	manager := server.streams.Agents
	if manager == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "managed agent stream is unavailable")
	}
	sub, snapshot := manager.SubscribeEventsSnapshot(request.WorkspaceID, maxStreamSnapshotLimit)
	project := func(value managedagent.Event) (desktopStreamEvent, bool) {
		return marshalStreamEvent(value.Sequence, map[string]any{
			"sequence": value.Sequence,
			"agent":    desktopManagedAgent(value.Agent),
		})
	}
	retained, _ := projectRetained(snapshot.Events, project)
	selected := tailSlice(snapshot.Agents, request.SnapshotLimit)
	agents := make([]map[string]any, 0, len(selected))
	for _, agent := range selected {
		agents = append(agents, desktopManagedAgent(agent))
	}
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		oldest:          snapshot.OldestSequence,
		retained:        retained,
		historyComplete: snapshot.HistoryComplete,
		state:           marshalStreamState(map[string]any{"agents": agents}),
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  manager.LatestEventSequence,
		close:           sub.Close,
	}, nil
}

// Native Desktop's broad stream must never serialize the potentially unbounded
// canonical agent result. Full result retrieval remains on the guarded Get API.
func desktopManagedAgent(value managedagent.Snapshot) map[string]any {
	return map[string]any{
		"id":                 value.ID,
		"workspace_id":       value.WorkspaceID,
		"backend":            value.Backend,
		"parent_id":          value.ParentID,
		"depth":              value.Depth,
		"title":              value.Title,
		"state":              value.State,
		"updated_at":         value.UpdatedAt,
		"turn":               value.Turn,
		"revision":           value.Revision,
		"attempt_generation": value.AttemptGeneration,
	}
}

func (server *Server) openAgentSurfaces(ctx context.Context, request SubscribePayload) (desktopStreamSource, error) {
	registry := server.agentSurfaces
	if registry == nil {
		return desktopStreamSource{}, desktopProtocolError(desktopprotocol.ErrorUnavailable, "agent surface stream is unavailable")
	}
	sub, snapshot := registry.SubscribeSnapshot(request.WorkspaceID, maxStreamSnapshotLimit)
	project := func(value AgentSurfaceEvent) (desktopStreamEvent, bool) {
		return marshalStreamEvent(value.Sequence, value)
	}
	retained, _ := projectRetained(snapshot.Events, project)
	return desktopStreamSource{
		latest:          snapshot.LatestSequence,
		oldest:          snapshot.OldestSequence,
		retained:        retained,
		historyComplete: snapshot.HistoryComplete,
		state:           marshalStreamState(map[string]any{"surfaces": tailSlice(snapshot.Surfaces, request.SnapshotLimit)}),
		events:          bridgeStreamEvents(ctx, sub.Events, project),
		overflow:        sub.Overflow,
		latestSequence:  registry.LatestSequence,
		close:           sub.Close,
	}, nil
}

func marshalStreamEvent[T any](sequence uint64, value T) (desktopStreamEvent, bool) {
	data, err := marshalPresentationNeutral(value)
	if err != nil {
		return desktopStreamEvent{Sequence: sequence, Err: err}, true
	}
	return desktopStreamEvent{Sequence: sequence, Payload: data}, true
}

func projectRetained[T any](values []T, project func(T) (desktopStreamEvent, bool)) ([]desktopStreamEvent, uint64) {
	result := make([]desktopStreamEvent, 0, len(values))
	oldest := uint64(0)
	for _, value := range values {
		item, ok := project(value)
		if !ok {
			continue
		}
		if oldest == 0 || item.Sequence < oldest {
			oldest = item.Sequence
		}
		result = append(result, item)
	}
	return result, oldest
}

func firstActivitySequence(values []activity.Event) uint64 {
	if len(values) == 0 {
		return 0
	}
	return values[0].Sequence
}

func firstApprovalSequence(values []approval.Event) uint64 {
	if len(values) == 0 {
		return 0
	}
	return values[0].Sequence
}

func firstExecutionSequence(values []shellruntime.ExecutionFeedEvent) uint64 {
	if len(values) == 0 {
		return 0
	}
	return values[0].Sequence
}

func firstCompletionSequence(values []agentcompletion.Event) uint64 {
	if len(values) == 0 {
		return 0
	}
	return values[0].Sequence
}

func bridgeStreamEvents[T any](ctx context.Context, input <-chan T, project func(T) (desktopStreamEvent, bool)) <-chan desktopStreamEvent {
	output := make(chan desktopStreamEvent)
	go func() {
		defer close(output)
		for {
			select {
			case <-ctx.Done():
				return
			case value, ok := <-input:
				if !ok {
					return
				}
				item, ok := project(value)
				if !ok {
					continue
				}
				select {
				case output <- item:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return output
}

func marshalStreamState(value any) json.RawMessage {
	if value == nil {
		return nil
	}
	data, err := marshalPresentationNeutral(value)
	if err != nil {
		return nil
	}
	return data
}

func marshalPresentationNeutral(value any) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	var decoded any
	if err := json.Unmarshal(data, &decoded); err != nil {
		return nil, err
	}
	return json.Marshal(stripANSIValue(decoded))
}

func stripANSIValue(value any) any {
	switch typed := value.(type) {
	case string:
		return ansi.Strip(typed)
	case []any:
		for index := range typed {
			typed[index] = stripANSIValue(typed[index])
		}
		return typed
	case map[string]any:
		result := make(map[string]any, len(typed))
		for key, nested := range typed {
			result[ansi.Strip(key)] = stripANSIValue(nested)
		}
		return result
	default:
		return value
	}
}

func tailSlice[T any](values []T, limit int) []T {
	if limit <= 0 || len(values) <= limit {
		return values
	}
	return append([]T(nil), values[len(values)-limit:]...)
}

func completionRecordsThrough(values []agentcompletion.Record, latest uint64) []agentcompletion.Record {
	result := values[:0]
	for _, value := range values {
		if value.Sequence <= latest {
			result = append(result, value)
		}
	}
	return result
}

func replayAfter(values []desktopStreamEvent, cursor, latest uint64) []desktopStreamEvent {
	result := make([]desktopStreamEvent, 0, len(values))
	for _, value := range values {
		if value.Sequence > cursor && value.Sequence <= latest {
			result = append(result, value)
		}
	}
	return result
}

func (server *Server) startDesktopSubscription(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope, writer *lockedWriter) error {
	payload, err := normalizeSubscribePayload(request.Payload)
	if err != nil {
		return server.writeStreamError(binding, request.SubscriptionID, request.Name, err, writer)
	}
	sourceCtx, cancel := context.WithCancel(ctx)
	if err := server.subscriptions.add(binding.SessionID, request.SubscriptionID, cancel); err != nil {
		cancel()
		return server.writeStreamError(binding, request.SubscriptionID, request.Name, err, writer)
	}
	source, err := server.openDesktopStreamSource(sourceCtx, request.Name, payload)
	if err != nil {
		server.subscriptions.remove(binding.SessionID, request.SubscriptionID)
		cancel()
		return server.writeStreamError(binding, request.SubscriptionID, request.Name, err, writer)
	}
	server.streamWG.Add(1)
	go func() {
		defer server.streamWG.Done()
		defer cancel()
		defer source.close()
		defer server.subscriptions.remove(binding.SessionID, request.SubscriptionID)
		server.runDesktopSubscription(sourceCtx, binding, request.SubscriptionID, request.Name, payload, source, writer)
	}()
	return nil
}

func (server *Server) runDesktopSubscription(ctx context.Context, binding desktopprotocol.SessionBinding, subscriptionID desktopprotocol.SubscriptionID, name string, request SubscribePayload, source desktopStreamSource, writer *lockedWriter) {
	if request.Cursor > source.latest {
		_ = server.writeStreamError(binding, subscriptionID, name, desktopProtocolError(desktopprotocol.ErrorInvalidArgument, "subscription cursor is ahead of source"), writer)
		return
	}

	snapshot := request.Cursor == 0
	resync := false
	cursor := request.Cursor
	if source.cursorExpired(cursor) {
		gap := GapPayload{
			Reason:                  "cursor_expired",
			RequestedSequence:       cursor,
			OldestAvailableSequence: source.oldest,
			LatestSequence:          source.latest,
			ResyncRequired:          true,
		}
		if server.writeGap(binding, subscriptionID, name, gap, writer) != nil {
			return
		}
		snapshot, resync, cursor = true, true, 0
	}
	replay := replayAfter(source.retained, cursor, source.latest)
	if snapshot {
		replay = tailStreamEvents(replay, request.SnapshotLimit)
	}
	if failed, ok := firstProjectionError(replay); ok {
		_ = server.writeGap(binding, subscriptionID, name, GapPayload{
			Reason: "projection_error", DroppedSequence: failed.Sequence,
			LatestSequence: source.latest, ResyncRequired: true,
		}, writer)
		return
	}
	state := json.RawMessage(nil)
	if snapshot {
		state = source.state
	}
	if err := server.writeEventBatches(binding, subscriptionID, name, replay, source.latest, snapshot, resync, state, writer); err != nil {
		if errors.Is(err, errStreamEventTooLarge) {
			_ = server.writeGap(binding, subscriptionID, name, GapPayload{
				Reason: "event_too_large", LatestSequence: source.latest, ResyncRequired: true,
			}, writer)
		}
		return
	}

	ticker := time.NewTicker(streamFlushInterval)
	defer ticker.Stop()
	batch := make([]desktopStreamEvent, 0, maxStreamBatchEvents)
	flush := func() bool {
		if len(batch) == 0 {
			return true
		}
		latest := source.latest
		if len(batch) > 0 {
			latest = max(latest, batch[len(batch)-1].Sequence)
		}
		if source.latestSequence != nil {
			latest = max(latest, source.latestSequence())
		}
		err := server.writeEventBatches(binding, subscriptionID, name, batch, latest, false, false, nil, writer)
		batch = batch[:0]
		return err == nil
	}
	for {
		select {
		case <-ctx.Done():
			return
		case overflow, ok := <-source.overflow:
			if !ok {
				source.overflow = nil
				continue
			}
			if !flush() {
				return
			}
			latest := overflow.LatestSequence
			if source.latestSequence != nil {
				latest = max(latest, source.latestSequence())
			}
			_ = server.writeGap(binding, subscriptionID, name, GapPayload{
				Reason: "overflow", DroppedSequence: overflow.DroppedSequence,
				LatestSequence: latest, ResyncRequired: true,
			}, writer)
			return
		case event, ok := <-source.events:
			if !ok {
				flush()
				return
			}
			if event.Err != nil {
				if !flush() {
					return
				}
				latest := max(source.latest, event.Sequence)
				if source.latestSequence != nil {
					latest = max(latest, source.latestSequence())
				}
				_ = server.writeGap(binding, subscriptionID, name, GapPayload{
					Reason: "projection_error", DroppedSequence: event.Sequence,
					LatestSequence: latest, ResyncRequired: true,
				}, writer)
				return
			}
			batch = append(batch, event)
			if len(batch) >= maxStreamBatchEvents && !flush() {
				return
			}
		case <-ticker.C:
			if !flush() {
				return
			}
		}
	}
}

func firstProjectionError(values []desktopStreamEvent) (desktopStreamEvent, bool) {
	for _, value := range values {
		if value.Err != nil {
			return value, true
		}
	}
	return desktopStreamEvent{}, false
}

var errStreamEventTooLarge = errors.New("desktop stream event exceeds protocol payload limit")

func (server *Server) writeEventBatches(binding desktopprotocol.SessionBinding, subscriptionID desktopprotocol.SubscriptionID, name string, events []desktopStreamEvent, latest uint64, snapshot, resync bool, state json.RawMessage, writer *lockedWriter) error {
	if len(events) == 0 {
		payload := EventBatchPayload{Snapshot: snapshot, Resync: resync, LatestSequence: latest, Events: []json.RawMessage{}, State: state}
		return server.writeEventBatch(binding, subscriptionID, name, payload, writer)
	}
	firstChunk := true
	for len(events) > 0 {
		count := min(len(events), maxStreamBatchEvents)
		for count > 0 {
			chunk := events[:count]
			payload := EventBatchPayload{
				Snapshot: snapshot && firstChunk, Resync: resync && firstChunk,
				FirstSequence: chunk[0].Sequence, LastSequence: chunk[len(chunk)-1].Sequence,
				LatestSequence: latest, Events: eventPayloads(chunk),
			}
			if firstChunk {
				payload.State = state
			}
			data, err := json.Marshal(payload)
			if err != nil {
				return err
			}
			if len(data) <= desktopprotocol.MaxPayloadBytes {
				if err := server.writeEventBatchRaw(binding, subscriptionID, name, data, writer); err != nil {
					return err
				}
				events = events[count:]
				firstChunk = false
				break
			}
			if firstChunk && payload.State != nil {
				payload.State = nil
				payload.StateTruncated = true
				data, err = json.Marshal(payload)
				if err != nil {
					return err
				}
				if len(data) <= desktopprotocol.MaxPayloadBytes {
					if err := server.writeEventBatchRaw(binding, subscriptionID, name, data, writer); err != nil {
						return err
					}
					events = events[count:]
					firstChunk = false
					break
				}
			}
			count /= 2
		}
		if count == 0 {
			return errStreamEventTooLarge
		}
	}
	return nil
}

func (server *Server) writeEventBatch(binding desktopprotocol.SessionBinding, subscriptionID desktopprotocol.SubscriptionID, name string, payload EventBatchPayload, writer *lockedWriter) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if len(data) > desktopprotocol.MaxPayloadBytes && payload.State != nil {
		payload.State = nil
		payload.StateTruncated = true
		data, err = json.Marshal(payload)
	}
	if err != nil {
		return err
	}
	if len(data) > desktopprotocol.MaxPayloadBytes {
		return errStreamEventTooLarge
	}
	return server.writeEventBatchRaw(binding, subscriptionID, name, data, writer)
}

func (server *Server) writeEventBatchRaw(binding desktopprotocol.SessionBinding, subscriptionID desktopprotocol.SubscriptionID, name string, payload json.RawMessage, writer *lockedWriter) error {
	return writer.Write(wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindEventBatch, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		SubscriptionID: subscriptionID, Name: name, Payload: payload,
	}})
}

func (server *Server) writeGap(binding desktopprotocol.SessionBinding, subscriptionID desktopprotocol.SubscriptionID, name string, payload GapPayload, writer *lockedWriter) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return writer.Write(wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindGap, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		SubscriptionID: subscriptionID, Name: name, Payload: data,
	}})
}

func (server *Server) writeStreamError(binding desktopprotocol.SessionBinding, subscriptionID desktopprotocol.SubscriptionID, name string, err error, writer *lockedWriter) error {
	protocolErr := protocolErrorFromDesktopProtocol(err)
	if protocolErr.Code == desktopprotocol.ErrorInternal {
		if operationErr := protocolErrorFromApplication(err); operationErr.Code != desktopprotocol.ErrorInternal {
			protocolErr = operationErr
		}
	}
	return writer.Write(wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindGap, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		SubscriptionID: subscriptionID, Name: name, Error: protocolErr,
	}})
}

func eventPayloads(values []desktopStreamEvent) []json.RawMessage {
	result := make([]json.RawMessage, len(values))
	for index := range values {
		result[index] = values[index].Payload
	}
	return result
}

func tailStreamEvents(values []desktopStreamEvent, limit int) []desktopStreamEvent {
	if limit <= 0 || len(values) <= limit {
		return values
	}
	return append([]desktopStreamEvent(nil), values[len(values)-limit:]...)
}

func streamHeartbeatEnvelope(binding desktopprotocol.SessionBinding) desktopprotocol.Envelope {
	return desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindHeartbeat, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
	}
}

func (server *Server) streamHeartbeatLoop(ctx context.Context, binding desktopprotocol.SessionBinding, writer *lockedWriter) {
	ticker := time.NewTicker(streamHeartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if writer.Write(wireFrame{Envelope: streamHeartbeatEnvelope(binding)}) != nil {
				return
			}
		}
	}
}
