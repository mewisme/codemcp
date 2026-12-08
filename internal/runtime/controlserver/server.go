package controlserver

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/controlguard"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/runtime/activity"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/state"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type runtimeControlState = runtimecontrol.State

type runtimeReloadResult = runtimecontrol.ReloadResult
type runtimeStatusResult = runtimecontrol.RuntimeStatus
type workspaceReloadResult = runtimecontrol.WorkspaceReloadResult
type upstreamReloadResult = runtimecontrol.UpstreamReloadResult

type Options struct {
	RunID                  string
	Managed                bool
	ServiceID              string
	ServiceScope           string
	StartedAt              time.Time
	Events                 *runtimeevent.Stream
	Activity               *activity.Stream
	Reload                 func(context.Context) (runtimeReloadResult, error)
	ReloadWorkspaces       func() (workspaceReloadResult, error)
	ReloadUpstreams        func(context.Context) (upstreamReloadResult, error)
	PrepareChatGPTWebLogin func(context.Context) error
	IssueDesktopBootstrap  func(context.Context, string) (runtimecontrol.DesktopBootstrap, error)
	Status                 func() runtimeStatusResult
	StatusWait             func(context.Context, string) runtimeStatusResult
	StatusUpdateWait       func(context.Context, string) runtimeStatusResult
	StatusHub              *statussync.Hub
	StatusScope            func(context.Context) (statussync.Scope, error)
	Shutdown               func()
	Restart                func()
	RestartService         func(context.Context, string) error
	RestartableServices    func() []string
	ClearLogs              func() error
	Approvals              *approval.Manager
	Operations             application.OperationDispatcher
	Completions            *agentcompletion.Service
	Executions             *shellruntime.ExecutionHub
	Log                    *logger.Logger
}

type Server struct {
	state    runtimeControlState
	listener net.Listener
	server   *http.Server
	path     string
	trace    tracepkg.Observer
	// cancelStreams ends long-lived SSE handlers, which http.Server.Shutdown
	// would otherwise wait on until its deadline.
	cancelStreams context.CancelFunc
}

func runtimeControlPath() string { return runtimecontrol.Path() }

func Start(options Options) (*Server, error) {
	return StartContext(context.Background(), options)
}

func StartContext(ctx context.Context, options Options) (*Server, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	path := runtimeControlPath()
	span := tracepkg.Start(ctx, "CONTROL", "runtime.control.start", "Starting runtime control endpoint", tracepkg.String("state_file", path))
	if options.Reload == nil || options.Status == nil || options.Shutdown == nil || options.ClearLogs == nil {
		err := errors.New("runtime control handlers are incomplete")
		span.FailMessage("Runtime control endpoint configuration invalid", err)
		return nil, err
	}
	if (options.StatusHub == nil) != (options.StatusScope == nil) ||
		(options.StatusHub != nil && (options.RunID == "" || options.StatusHub.RunID() != options.RunID)) {
		return nil, errors.New("authenticated sync status handler configuration is invalid")
	}
	bindSpan := tracepkg.Start(ctx, "CONTROL", "runtime.control.bind", "Binding runtime control endpoint", tracepkg.String("host", "127.0.0.1"), tracepkg.Int("port", 0))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		bindSpan.FailMessage("Runtime control bind failed", err)
		span.FailMessage("Runtime control endpoint start failed", err)
		return nil, err
	}
	bindSpan.EndMessage("Runtime control endpoint bound", tracepkg.String("address", listener.Addr().String()))
	startedAt := options.StartedAt.UTC()
	if startedAt.IsZero() {
		startedAt = time.Now().UTC()
	}
	controlState := runtimeControlState{PID: os.Getpid(), Address: listener.Addr().String(), Token: auth.GenerateToken("runtime"), RunID: options.RunID, Managed: options.Managed, ServiceID: options.ServiceID, ServiceScope: options.ServiceScope, StartedAt: startedAt, ConfigRoot: config.RootPath()}
	data, err := json.Marshal(controlState)
	if err != nil {
		_ = listener.Close()
		span.FailMessage("Runtime control state encoding failed", err)
		return nil, err
	}
	stateData := append(data, '\n')
	writeSpan := tracepkg.Start(ctx, "CONTROL", "runtime.control.state.write", "Writing runtime control state", tracepkg.String("state_file", path), tracepkg.Int64("bytes", int64(len(stateData))), tracepkg.Bool("atomic", true))
	if err := state.WriteFileAtomic(path, stateData, 0600); err != nil {
		_ = listener.Close()
		writeSpan.FailMessage("Runtime control state write failed", err)
		span.FailMessage("Runtime control endpoint start failed", err)
		return nil, err
	}
	writeSpan.EndMessage("Runtime control state written", tracepkg.String("state_file", path), tracepkg.Int64("bytes", int64(len(stateData))), tracepkg.Bool("atomic", true))
	mux := http.NewServeMux()
	mux.HandleFunc("/reload", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		result, err := options.Reload(r.Context())
		writeControlJSON(w, result, err)
	}))
	mux.HandleFunc("/workspaces/reload", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, _ *http.Request) {
		if options.ReloadWorkspaces == nil {
			writeControlJSON(w, nil, errors.New("workspace reload handler is unavailable"))
			return
		}
		result, err := options.ReloadWorkspaces()
		writeControlJSON(w, result, err)
	}))
	mux.HandleFunc("/integrations/chatgpt-web/login/prepare", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.PrepareChatGPTWebLogin == nil {
			writeControlJSON(w, nil, errors.New("ChatGPT Web login preparation handler is unavailable"))
			return
		}
		err := options.PrepareChatGPTWebLogin(r.Context())
		writeControlJSON(w, map[string]bool{"prepared": err == nil}, err)
	}))
	mux.HandleFunc("/desktop/bootstrap", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.IssueDesktopBootstrap == nil {
			writeControlJSON(w, nil, errors.New("desktop bootstrap handler is unavailable"))
			return
		}
		var input struct {
			TargetID string `json:"target_id"`
		}
		if err := decodeControlJSON(r, &input); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		result, err := options.IssueDesktopBootstrap(r.Context(), strings.TrimSpace(input.TargetID))
		writeControlJSON(w, result, err)
	}))
	mux.HandleFunc("/upstreams/reload", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.ReloadUpstreams == nil {
			writeControlJSON(w, nil, errors.New("upstream reload handler is unavailable"))
			return
		}
		result, err := options.ReloadUpstreams(r.Context())
		writeControlJSON(w, result, err)
	}))
	mux.HandleFunc("/status", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, _ *http.Request) {
		writeControlJSON(w, options.Status(), nil)
	}))
	mux.HandleFunc("/status/wait", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		if fingerprint := strings.TrimSpace(r.URL.Query().Get("fingerprint")); fingerprint != "" && options.StatusUpdateWait != nil {
			writeControlJSON(w, options.StatusUpdateWait(r.Context(), fingerprint), nil)
			return
		}
		if options.StatusWait == nil {
			writeControlJSON(w, options.Status(), nil)
			return
		}
		writeControlJSON(w, options.StatusWait(r.Context(), r.URL.Query().Get("lifecycle")), nil)
	}))
	if options.StatusHub != nil {
		registerSyncStatusRoute(mux, controlState.Token, options.RunID, options.StatusHub, options.StatusScope)
	}
	mux.HandleFunc("/shutdown", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, _ *http.Request) {
		writeControlJSON(w, map[string]bool{"ok": true}, nil)
		options.Shutdown()
	}))
	mux.HandleFunc("/restart", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, _ *http.Request) {
		if options.Restart == nil {
			writeControlJSON(w, nil, errors.New("runtime restart handler is unavailable"))
			return
		}
		writeControlJSON(w, map[string]bool{"ok": true}, nil)
		options.Restart()
	}))
	mux.HandleFunc("/services", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, _ *http.Request) {
		if options.RestartableServices == nil {
			writeControlJSON(w, nil, errors.New("service catalog is unavailable"))
			return
		}
		writeControlJSON(w, map[string]any{"pid": os.Getpid(), "services": options.RestartableServices()}, nil)
	}))
	mux.HandleFunc("/services/restart", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.RestartService == nil {
			writeControlJSON(w, nil, errors.New("independent service restart is unavailable"))
			return
		}
		var input struct {
			Name string `json:"name"`
		}
		if err := decodeControlJSON(r, &input); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		name := strings.TrimSpace(input.Name)
		if name == "" {
			writeControlJSON(w, nil, errors.New("service name is required"))
			return
		}
		if err := options.RestartService(r.Context(), name); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		writeControlJSON(w, map[string]any{"ok": true, "name": name, "pid": os.Getpid()}, nil)
	}))
	mux.HandleFunc("/logs/clear", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, _ *http.Request) {
		writeControlJSON(w, map[string]bool{"ok": true}, options.ClearLogs())
	}))
	mux.HandleFunc("/requests", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, _ *http.Request) {
		if options.Approvals == nil {
			writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
			return
		}
		requests, err := approval.NewReviewService(options.Approvals).List(approval.Filter{})
		writeControlJSON(w, requests, err)
	}))
	registerRuntimeCompletionRoutes(mux, controlState.Token, options.Completions)
	registerRuntimeManagedAgentRoutes(mux, controlState.Token, options.Operations)
	mux.HandleFunc("/requests/stream", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		serveRuntimeApprovalFeed(w, r, options.Approvals)
	}))
	mux.HandleFunc("/requests/view", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		if options.Approvals == nil {
			writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
			return
		}
		request, err := approval.NewReviewService(options.Approvals).View(r.URL.Query().Get("id"))
		writeControlJSON(w, request, err)
	}))
	mux.HandleFunc("/requests/explain/status", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		value, err := dispatchRuntimeOperation(r.Context(), options.Operations, capability.RequestExplainStatus, nil)
		writeControlJSON(w, value, err)
	}))
	mux.HandleFunc("/requests/explanation/view", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		value, err := dispatchRuntimeOperation(r.Context(), options.Operations, capability.RequestExplanationView, application.ApprovalExplanationReadInput{ID: r.URL.Query().Get("id")})
		writeControlJSON(w, value, err)
	}))
	mux.HandleFunc("/requests/explain", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		var input application.ApprovalExplainInput
		if err := decodeControlJSON(r, &input); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		value, err := dispatchRuntimeOperation(r.Context(), options.Operations, capability.RequestExplain, input)
		writeControlJSON(w, value, err)
	}))
	mux.HandleFunc("/requests/create-dummy", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.Approvals == nil {
			writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
			return
		}
		var input struct {
			WorkspaceID string `json:"workspace_id"`
			Title       string `json:"title"`
			Command     string `json:"command"`
		}
		if err := decodeControlJSON(r, &input); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		workspaceID := strings.TrimSpace(input.WorkspaceID)
		if workspaceID == "" {
			workspaceID = "ws_dummy"
		}
		title := strings.TrimSpace(input.Title)
		if title == "" {
			title = "Allow dummy command"
		}
		command := strings.TrimSpace(input.Command)
		if command == "" {
			command = "echo dummy approval"
		}
		sessionID := idgen.Must("dummy", 8)
		challenge, _, err := options.Approvals.CreateChallenge(approval.ChallengeInput{
			CallerID: sessionID, SessionHash: "dummy", WorkspaceID: workspaceID, Source: "cli-dummy", TargetTool: "run_command",
			Arguments: map[string]any{"workspace_id": workspaceID, "command": command, "dummy": true}, GuardCode: controlguard.CodeControlPlaneMutation,
			GuardReason: "dummy approval request created for UI testing", Title: title, Command: command,
		})
		if err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		request, _, err := options.Approvals.CreateRequest(challenge.ID, sessionID, workspaceID)
		writeControlJSON(w, request, err)
	}))
	resolveRequest := func(status approval.Status) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if options.Approvals == nil {
				writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
				return
			}
			var input struct {
				ID           string `json:"id"`
				Reason       string `json:"reason,omitempty"`
				AllowSimilar bool   `json:"allow_similar,omitempty"`
			}
			if err := decodeControlJSON(r, &input); err != nil {
				writeControlJSON(w, nil, err)
				return
			}
			decision := approval.ReviewDeny
			if status == approval.StatusApproved {
				decision = approval.ReviewApprove
			}
			request, err := approval.NewReviewService(options.Approvals).Resolve(approval.ReviewInput{
				Request: input.ID, Decision: decision, ResolvedBy: "cli", Reason: input.Reason, AllowSimilar: input.AllowSimilar,
			})
			writeControlJSON(w, request, err)
		}
	}
	mux.HandleFunc("/requests/approve", authenticatedControl(controlState.Token, http.MethodPost, resolveRequest(approval.StatusApproved)))
	mux.HandleFunc("/requests/deny", authenticatedControl(controlState.Token, http.MethodPost, resolveRequest(approval.StatusDenied)))
	mux.HandleFunc("/requests/revoke-grant", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.Approvals == nil {
			writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
			return
		}
		var input struct {
			ID          string `json:"id"`
			WorkspaceID string `json:"workspace_id,omitempty"`
		}
		if err := decodeControlJSON(r, &input); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		if workspaceID := strings.TrimSpace(input.WorkspaceID); workspaceID != "" && strings.TrimSpace(input.ID) == "" {
			revoked, err := approval.NewReviewService(options.Approvals).RevokeGrants(workspaceID)
			writeControlJSON(w, map[string]any{"revoked": revoked}, err)
			return
		}
		request, err := approval.NewReviewService(options.Approvals).RevokeGrantInWorkspace(input.ID, input.WorkspaceID)
		writeControlJSON(w, request, err)
	}))
	mux.HandleFunc("/requests/grants", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		if options.Approvals == nil {
			writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
			return
		}
		grants, err := approval.NewReviewService(options.Approvals).ListGrants(r.URL.Query().Get("workspace_id"))
		writeControlJSON(w, grants, err)
	}))
	mux.HandleFunc("/requests/consume-cli", authenticatedControl(controlState.Token, http.MethodPost, func(w http.ResponseWriter, r *http.Request) {
		if options.Approvals == nil {
			writeControlJSON(w, nil, errors.New("control approval manager is unavailable"))
			return
		}
		var input struct {
			Capability string   `json:"capability"`
			Args       []string `json:"args"`
		}
		if err := decodeControlJSON(r, &input); err != nil {
			writeControlJSON(w, nil, err)
			return
		}
		requestID, err := options.Approvals.ConsumeCLI(input.Capability, input.Args)
		writeControlJSON(w, map[string]string{"request_id": requestID}, err)
	}))
	mux.HandleFunc("/events", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		serveRuntimeEvents(w, r, options.Events)
	}))
	mux.HandleFunc("/tool-calls/stream", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		serveRuntimeToolCallFeed(w, r, options.Activity)
	}))
	mux.HandleFunc("/tool-calls/", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		if options.Activity == nil {
			http.Error(w, "tool call activity unavailable", http.StatusServiceUnavailable)
			return
		}
		callID := strings.Trim(strings.TrimPrefix(r.URL.Path, "/tool-calls/"), "/")
		if callID == "" || callID == "stream" {
			http.NotFound(w, r)
			return
		}
		detail, ok := options.Activity.FindCallDetail(callID)
		if !ok {
			http.Error(w, "tool call not found", http.StatusNotFound)
			return
		}
		writeControlJSON(w, activity.PublicToolCallDetail(detail), nil)
	}))
	mux.HandleFunc("/executions", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, _ *http.Request) {
		if options.Executions == nil {
			http.Error(w, "execution stream unavailable", http.StatusServiceUnavailable)
			return
		}
		writeControlJSON(w, shellruntime.PublicExecutionInfos(options.Executions.List("", shellruntime.MaxRecentExecutions)), nil)
	}))
	mux.HandleFunc("/executions/", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		if options.Executions == nil {
			http.Error(w, "execution stream unavailable", http.StatusServiceUnavailable)
			return
		}
		id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/executions/"), "/")
		if id == "" || id == "stream" {
			http.NotFound(w, r)
			return
		}
		snapshot, err := options.Executions.Get("", id)
		writeControlJSON(w, shellruntime.PublicExecutionSnapshot(snapshot), err)
	}))
	mux.HandleFunc("/executions/stream", authenticatedControl(controlState.Token, http.MethodGet, func(w http.ResponseWriter, r *http.Request) {
		serveRuntimeExecutionFeed(w, r, options.Executions)
	}))
	streamCtx, cancelStreams := context.WithCancel(context.Background())
	server := newHTTPServer(mux)
	server.BaseContext = func(net.Listener) context.Context { return streamCtx }
	control := &Server{state: controlState, listener: listener, server: server, path: path, trace: tracepkg.ObserverFromContext(ctx), cancelStreams: cancelStreams}
	go serveRuntimeControl(server, listener, options.Log)
	span.EndMessage("Runtime control endpoint started", tracepkg.String("address", controlState.Address), tracepkg.String("state_file", path), tracepkg.Int64("state_bytes", int64(len(stateData))))
	return control, nil
}

func serveRuntimeControl(server *http.Server, listener net.Listener, log *logger.Logger) {
	if server == nil || listener == nil {
		return
	}
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) && log != nil {
		log.Failure("CONTROL", "runtime.control.failed", "Runtime control server stopped unexpectedly", err,
			logger.WithVerbose("address", listener.Addr().String()),
		)
	}
}

func serveRuntimeExecutionFeed(w http.ResponseWriter, r *http.Request, hub *shellruntime.ExecutionHub) {
	if hub == nil {
		http.Error(w, "execution stream unavailable", http.StatusServiceUnavailable)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	sub, snapshot := hub.SubscribeFeed("")
	if sub == nil {
		http.Error(w, "execution stream unavailable", http.StatusServiceUnavailable)
		return
	}
	defer sub.Close()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	ready, err := json.Marshal(struct {
		LatestSequence uint64                       `json:"latest_sequence"`
		ReplayCount    int                          `json:"replay_count"`
		Executions     []shellruntime.ExecutionInfo `json:"executions"`
	}{LatestSequence: snapshot.LatestSequence, ReplayCount: len(snapshot.Events), Executions: shellruntime.PublicExecutionInfos(snapshot.Executions)})
	if err != nil {
		return
	}
	if _, err := fmt.Fprintf(w, "event: ready\ndata: %s\n\n", ready); err != nil {
		return
	}
	for _, event := range snapshot.Events {
		event = shellruntime.PublicExecutionFeedEvent(event)
		data, err := json.Marshal(event)
		if err != nil {
			continue
		}
		if _, err := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", event.Sequence, event.Type, data); err != nil {
			return
		}
	}
	flusher.Flush()
	latestSequence := snapshot.LatestSequence
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case overflow := <-sub.Overflow:
			if overflow.DroppedSequence == 0 {
				return
			}
			_, _ = fmt.Fprintf(w, "event: overflow\ndata: {\"dropped_sequence\":%d,\"latest_sequence\":%d}\n\n", overflow.DroppedSequence, overflow.LatestSequence)
			flusher.Flush()
			return
		case <-heartbeat.C:
			if _, err := fmt.Fprintf(w, "event: heartbeat\ndata: {\"latest_sequence\":%d}\n\n", latestSequence); err != nil {
				return
			}
			flusher.Flush()
		case event, ok := <-sub.Events:
			if !ok {
				return
			}
			latestSequence = event.Sequence
			event = shellruntime.PublicExecutionFeedEvent(event)
			data, err := json.Marshal(event)
			if err != nil {
				continue
			}
			if _, err := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", event.Sequence, event.Type, data); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func serveRuntimeToolCallFeed(w http.ResponseWriter, r *http.Request, stream *activity.Stream) {
	if stream == nil {
		http.Error(w, "tool call stream unavailable", http.StatusServiceUnavailable)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	sub, recent, latestSequence := stream.SubscribeToolCallsSnapshot(activity.MaxRecentEvents)
	defer sub.Close()
	records := activity.PublicToolCallRecords(stream.RecentToolCalls(activity.MaxRecentToolCalls))
	replay := make([]activity.Event, 0, len(recent))
	for _, event := range recent {
		if event.Kind == string(activity.EventToolCall) {
			replay = append(replay, activity.PublicEvent(event))
		}
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	ready, err := json.Marshal(struct {
		LatestSequence uint64                    `json:"latest_sequence"`
		ReplayCount    int                       `json:"replay_count"`
		Records        []activity.ToolCallRecord `json:"records"`
	}{LatestSequence: latestSequence, ReplayCount: len(replay), Records: records})
	if err != nil {
		return
	}
	if _, err := fmt.Fprintf(w, "event: ready\ndata: %s\n\n", ready); err != nil {
		return
	}
	for _, event := range replay {
		data, err := json.Marshal(event)
		if err != nil {
			continue
		}
		if _, err := fmt.Fprintf(w, "id: %d\nevent: tool_call\ndata: %s\n\n", event.Sequence, data); err != nil {
			return
		}
	}
	flusher.Flush()
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case overflow := <-sub.Overflow:
			if overflow.DroppedSequence == 0 {
				return
			}
			_, _ = fmt.Fprintf(w, "event: overflow\ndata: {\"dropped_sequence\":%d,\"latest_sequence\":%d}\n\n", overflow.DroppedSequence, overflow.LatestSequence)
			flusher.Flush()
			return
		case <-heartbeat.C:
			_, _ = fmt.Fprintf(w, "event: heartbeat\ndata: {\"latest_sequence\":%d}\n\n", stream.LatestSequence())
			flusher.Flush()
		case event, ok := <-sub.Events:
			if !ok {
				return
			}
			if event.Kind != string(activity.EventToolCall) {
				continue
			}
			event = activity.PublicEvent(event)
			data, err := json.Marshal(event)
			if err != nil {
				continue
			}
			if _, err := fmt.Fprintf(w, "id: %d\nevent: tool_call\ndata: %s\n\n", event.Sequence, data); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func decodeControlJSON(r *http.Request, output any) error {
	decoder := json.NewDecoder(io.LimitReader(r.Body, 64*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(output); err != nil {
		return fmt.Errorf("decode runtime control request: %w", err)
	}
	return nil
}

func authenticatedControl(token, method string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != method {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		provided := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if len(provided) != len(token) || subtle.ConstantTimeCompare([]byte(provided), []byte(token)) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func writeControlJSON(w http.ResponseWriter, value any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(value)
}

func serveRuntimeEvents(w http.ResponseWriter, r *http.Request, stream *runtimeevent.Stream) {
	if stream == nil {
		http.Error(w, "runtime event stream unavailable", http.StatusServiceUnavailable)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	sub, snapshot := stream.SubscribeSnapshot(0)
	defer sub.Close()
	_, _ = fmt.Fprintf(w, "event: ready\ndata: {\"latest_sequence\":%d}\n\n", snapshot.LatestSequence)
	flusher.Flush()
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			_, _ = fmt.Fprintf(w, "event: heartbeat\ndata: {\"latest_sequence\":%d}\n\n", stream.LatestSequence())
			flusher.Flush()
		case overflow, ok := <-sub.Overflow:
			if !ok {
				return
			}
			_, _ = fmt.Fprintf(w, "event: gap\ndata: {\"dropped_sequence\":%d,\"latest_sequence\":%d}\n\n", overflow.DroppedSequence, overflow.LatestSequence)
			flusher.Flush()
			return
		case event, ok := <-sub.Events:
			if !ok {
				return
			}
			data, err := json.Marshal(event)
			if err != nil {
				continue
			}
			_, _ = fmt.Fprintf(w, "id: %d\nevent: runtime\ndata: %s\n\n", event.Sequence, data)
			flusher.Flush()
		}
	}
}

func (c *Server) Close() error {
	if c == nil {
		return nil
	}
	span := tracepkg.StartObserver(c.trace, "CONTROL", "runtime.control.cleanup", "Cleaning up runtime control endpoint", tracepkg.String("address", c.state.Address), tracepkg.String("state_file", c.path))
	if c.cancelStreams != nil {
		c.cancelStreams()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	shutdownSpan := tracepkg.StartObserver(c.trace, "CONTROL", "runtime.control.shutdown", "Shutting down runtime control HTTP server", tracepkg.String("address", c.state.Address))
	err := c.server.Shutdown(ctx)
	if errors.Is(err, http.ErrServerClosed) {
		err = nil
	}
	if err != nil {
		shutdownSpan.FailMessage("Runtime control HTTP shutdown failed", err)
	} else {
		shutdownSpan.EndMessage("Runtime control HTTP server shut down")
	}
	_ = c.listener.Close()
	removed := false
	cleanupSpan := tracepkg.StartObserver(c.trace, "CONTROL", "runtime.control.state.cleanup", "Cleaning up runtime control state file", tracepkg.String("state_file", c.path))
	if data, readErr := os.ReadFile(c.path); readErr == nil {
		var current runtimeControlState
		if json.Unmarshal(data, &current) == nil && current.Token == c.state.Token {
			if removeErr := os.Remove(c.path); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				cleanupSpan.FailMessage("Runtime control state file cleanup failed", removeErr)
			} else {
				removed = true
				cleanupSpan.EndMessage("Runtime control state file cleaned up", tracepkg.Bool("removed", true))
			}
		} else {
			cleanupSpan.EndMessage("Runtime control state file preserved", tracepkg.Bool("removed", false), tracepkg.String("reason", "ownership_changed"))
		}
	} else if errors.Is(readErr, os.ErrNotExist) {
		cleanupSpan.EndMessage("Runtime control state file already absent", tracepkg.Bool("removed", false))
	} else {
		cleanupSpan.FailMessage("Runtime control state file inspection failed", readErr)
	}
	if err != nil {
		span.FailMessage("Runtime control endpoint cleanup failed", err, tracepkg.Bool("state_file_removed", removed))
		return err
	}
	span.EndMessage("Runtime control endpoint cleaned up", tracepkg.Bool("state_file_removed", removed))
	return nil
}

func (c *Server) State() runtimecontrol.State {
	if c == nil {
		return runtimecontrol.State{}
	}
	return c.state
}

func (c *Server) Path() string {
	if c == nil {
		return ""
	}
	return c.path
}

func (c *Server) Listener() net.Listener {
	if c == nil {
		return nil
	}
	return c.listener
}

func (c *Server) Handler() http.Handler {
	if c == nil || c.server == nil {
		return nil
	}
	return c.server.Handler
}

func Serve(server *http.Server, listener net.Listener, log *logger.Logger) {
	serveRuntimeControl(server, listener, log)
}

func dispatchRuntimeOperation(ctx context.Context, dispatcher application.OperationDispatcher, operation capability.ID, input any) (any, error) {
	if dispatcher == nil {
		return nil, errors.New("runtime operation dispatcher is unavailable")
	}
	result, err := dispatcher.Dispatch(ctx, application.DispatchRequest{Operation: operation, Input: input})
	if err != nil {
		return nil, err
	}
	return result.Value, nil
}

func newHTTPServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    1 << 20,
	}
}
