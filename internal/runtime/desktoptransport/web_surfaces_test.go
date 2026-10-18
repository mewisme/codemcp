package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type webSurfaceTestBackend struct{}

var _ chatgptweb.DesktopRuntime = (*WebSurfaceBridge)(nil)
var _ browser.BrowserTab = (*RemoteWebSurfaceTab)(nil)
var _ browser.KeyboardInputTab = (*RemoteWebSurfaceTab)(nil)

func TestRemoteWebSurfaceNativeKeyboardAllowlistAndLeaseBinding(t *testing.T) {
	var calls []string
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, session desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		if session != "dsk_keyboard" {
			return nil, errors.New("wrong desktop session")
		}
		var envelope struct {
			SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
		}
		if err := json.Unmarshal(payload, &envelope); err != nil {
			return nil, err
		}
		if envelope.SurfaceID != "surface_keyboard" {
			return nil, errors.New("wrong surface")
		}
		switch name {
		case SurfaceKeyCallback:
			var request SurfaceKeyRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			calls = append(calls, "key:"+request.Key)
		case SurfaceInsertTextCallback:
			var request SurfaceInsertTextRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			calls = append(calls, "text:"+request.Text)
		default:
			return nil, errors.New("unexpected callback")
		}
		return json.RawMessage("{}"), nil
	}}
	tab := newRemoteWebSurfaceTab("surface_keyboard", "dsk_keyboard", desktopprotocol.SurfaceCapabilities{Keyboard: true}, caller)
	for _, key := range []string{"@", " ", "\x1b"} {
		if err := tab.PressKey(t.Context(), key); err != nil {
			t.Fatal(err)
		}
	}
	if err := tab.InsertText(t.Context(), "WSL"); err != nil {
		t.Fatal(err)
	}
	if strings.Join(calls, "|") != "key:@|key: |key:\x1b|text:WSL" {
		t.Fatalf("keyboard callback sequence=%q", calls)
	}
	for _, key := range []string{"Enter", "Tab", "x", ""} {
		if err := tab.PressKey(t.Context(), key); err == nil {
			t.Fatalf("accepted unauthorized key %q", key)
		}
	}
	if err := tab.InsertText(t.Context(), strings.Repeat("x", 4097)); err == nil {
		t.Fatal("accepted oversized input")
	}
	if err := tab.InsertText(t.Context(), string([]byte{0xff})); err == nil {
		t.Fatal("accepted invalid UTF-8")
	}
	if len(calls) != 4 {
		t.Fatalf("rejected keyboard input reached host: %v", calls)
	}
	oldHost := newRemoteWebSurfaceTab("surface_keyboard", "dsk_keyboard", desktopprotocol.SurfaceCapabilities{}, caller)
	if err := oldHost.PressKey(t.Context(), "@"); err == nil {
		t.Fatal("legacy host did not fail closed")
	}
	if err := oldHost.InsertText(t.Context(), "WSL"); err == nil {
		t.Fatal("legacy host did not fail closed on text")
	}
	tab.fail(errors.New("surface host disconnected"))
	if err := tab.PressKey(t.Context(), "@"); err == nil {
		t.Fatal("closed tab received keyboard input")
	}
	if len(calls) != 4 {
		t.Fatalf("closed tab sent callback: %v", calls)
	}
}

func (webSurfaceTestBackend) ID() managedagent.BackendID { return "surface-test" }
func (webSurfaceTestBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 8}}, nil
}
func (webSurfaceTestBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	return request.AgentID, nil
}
func (webSurfaceTestBackend) Send(context.Context, managedagent.Handle, managedagent.Message) error {
	return nil
}
func (webSurfaceTestBackend) Snapshot(context.Context, managedagent.Handle) (managedagent.BackendSnapshot, error) {
	return managedagent.BackendSnapshot{Phase: managedagent.BackendPhaseWorking}, nil
}
func (webSurfaceTestBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (webSurfaceTestBackend) Close(context.Context, managedagent.Handle) error  { return nil }

type fakeWebSurfaceCaller struct {
	mu      sync.Mutex
	handler func(context.Context, desktopprotocol.SessionID, string, json.RawMessage) (json.RawMessage, error)
	calls   []string
}

func (caller *fakeWebSurfaceCaller) call(ctx context.Context, sessionID desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
	caller.mu.Lock()
	caller.calls = append(caller.calls, name)
	handler := caller.handler
	caller.mu.Unlock()
	if handler == nil {
		return nil, errors.New("fake WebSurface host has no callback handler")
	}
	return handler(ctx, sessionID, name, payload)
}

func testManagedAgentManager(t *testing.T, count int) (*managedagent.Manager, []managedagent.Snapshot) {
	t.Helper()
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: "surface-test",
		GlobalCapacity: managedagent.Capacity{MaxParallel: max(1, count)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(webSurfaceTestBackend{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	controller := managedagent.OperatorController()
	agents := make([]managedagent.Snapshot, 0, count)
	for index := 0; index < count; index++ {
		snapshot, err := manager.Spawn(t.Context(), controller, managedagent.ManagedSpawnRequest{
			Input: managedagent.SpawnInput{WorkspaceID: "ws_surface", Prompt: "surface task"},
		})
		if err != nil {
			t.Fatal(err)
		}
		agents = append(agents, snapshot)
	}
	return manager, agents
}

func TestDesktopWebSurfaceRetryKeepsPhysicalAttemptsIndependent(t *testing.T) {
	var clock atomic.Int64
	clock.Store(time.Date(2026, 10, 9, 2, 0, 0, 0, time.UTC).UnixNano())
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{
		DefaultBackend: "surface-test",
		Now:            func() time.Time { return time.Unix(0, clock.Load()).UTC() },
		RetryBackoff:   time.Millisecond, MaxRetryBackoff: 4 * time.Millisecond,
		WatchdogInterval: time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	if err := manager.RegisterBackend(webSurfaceTestBackend{}); err != nil {
		t.Fatal(err)
	}
	owner := managedagent.OperatorController()
	spawned, err := manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: "ws_surface", Prompt: "resume controlled Desktop WebSurface"},
	})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "desktop-attempt-1"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("desktop-attempt-1")

	var (
		mu      sync.Mutex
		created []SurfaceCreateRequest
	)
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			var request SurfaceCreateRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			mu.Lock()
			created = append(created, request)
			mu.Unlock()
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback " + name)
		}
	}}
	associations := NewAgentSurfaceRegistry()
	defer associations.Close()
	bridge := newWebSurfaceBridge(manager, associations, caller)
	bridge.registerHost(testWebSurfaceSession(2))
	first, err := bridge.Acquire(t.Context(), string(spawned.ID))
	if err != nil {
		t.Fatal(err)
	}
	clock.Add(int64(11 * time.Minute))
	if manager.SweepStalled() != 1 {
		t.Fatal("initial WebSurface agent did not stall")
	}
	if err := manager.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		current, err := manager.Get(t.Context(), owner, spawned.ID)
		if err != nil {
			t.Fatal(err)
		}
		if current.AttemptGeneration == 2 && current.RecoveryState == managedagent.RecoveryNone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("replacement did not start: %#v", current)
		}
		time.Sleep(time.Millisecond)
	}
	key := managedagent.AttemptResourceKey(spawned.ID, 2)
	second, err := bridge.Acquire(t.Context(), key)
	if err != nil {
		t.Fatalf("new WebSurface blocked behind old physical lease: %v", err)
	}
	if second.TabID == first.TabID || second.AgentID != string(spawned.ID) || first.AgentID != second.AgentID {
		t.Fatalf("physical identities or public association are incorrect: first=%#v second=%#v", first, second)
	}
	if _, err := bridge.Acquire(t.Context(), string(spawned.ID)); !errors.Is(err, managedagent.ErrClaimRejected) {
		t.Fatalf("stale WebSurface generation admitted: %v", err)
	}
	if err := bridge.Release(t.Context(), string(spawned.ID)); err != nil {
		t.Fatal(err)
	}
	if active, ok := bridge.Lease(key); !ok || active.TabID != second.TabID || active.State != browser.LeaseActive {
		t.Fatalf("old surface cleanup corrupted successor: %#v ok=%v", active, ok)
	}
	if _, ok := bridge.Tab(key); !ok {
		t.Fatal("replacement surface disappeared after stale close")
	}
	mu.Lock()
	createdCopy := append([]SurfaceCreateRequest(nil), created...)
	mu.Unlock()
	if len(createdCopy) != 2 || createdCopy[0].AgentID != spawned.ID || createdCopy[1].AgentID != spawned.ID ||
		createdCopy[0].SurfaceID == createdCopy[1].SurfaceID {
		t.Fatalf("Desktop host lost stable owner or physical isolation: %#v", createdCopy)
	}
	if err := bridge.Release(t.Context(), key); err != nil {
		t.Fatal(err)
	}
}

func testWebSurfaceSession(maxSurfaces int) desktopprotocol.SessionInfo {
	return desktopprotocol.SessionInfo{
		Binding: desktopprotocol.SessionBinding{
			Version:   desktopprotocol.Version,
			RuntimeID: desktopprotocol.RuntimeID(idgen.Must("inst", 16)),
			RunID:     desktopprotocol.RunID(idgen.Must("run", 8)),
			TargetID:  desktopprotocol.TargetID(idgen.Must("target", 8)),
			SessionID: desktopprotocol.SessionID(idgen.Must("dsk", 8)),
		},
		Host: desktopprotocol.HostCapabilities{
			Engine: "webview2", ProfileID: desktopprotocol.ProfileID(idgen.Must("profile", 8)), ProfileReady: true,
			MaxSurfaces: maxSurfaces,
			Surface: desktopprotocol.SurfaceCapabilities{
				Navigate: true, Evaluate: true, Close: true, Focus: true, Keyboard: true, Visibility: true,
			},
		},
		ControlAttached: true,
	}
}

func TestWebSurfaceBridgeEnforcesHostCapacityUnderConcurrentAcquire(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 3)
	caller := &fakeWebSurfaceCaller{}
	caller.handler = func(_ context.Context, _ desktopprotocol.SessionID, name string, _ json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			time.Sleep(5 * time.Millisecond)
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback " + name)
		}
	}
	associations := NewAgentSurfaceRegistry()
	defer associations.Close()
	bridge := newWebSurfaceBridge(manager, associations, caller)
	bridge.registerHost(testWebSurfaceSession(2))

	type result struct {
		index int
		lease browser.LeaseSnapshot
		err   error
	}
	results := make(chan result, len(agents))
	for index, snapshot := range agents {
		go func(index int, id managedagent.ID) {
			lease, err := bridge.Acquire(context.Background(), string(id))
			results <- result{index: index, lease: lease, err: err}
		}(index, snapshot.ID)
	}
	var successful []int
	capacityErrors := 0
	for range agents {
		item := <-results
		switch {
		case item.err == nil:
			successful = append(successful, item.index)
			if !strings.HasPrefix(item.lease.TabID, "surface_") || item.lease.State != browser.LeaseActive {
				t.Fatalf("lease=%#v", item.lease)
			}
		case errors.Is(item.err, browser.ErrCapacity):
			capacityErrors++
		default:
			t.Fatalf("acquire %d: %v", item.index, item.err)
		}
	}
	if len(successful) != 2 || capacityErrors != 1 {
		t.Fatalf("successful=%v capacity_errors=%d", successful, capacityErrors)
	}
	if available, capacity := bridge.Available(); available || capacity != 0 {
		t.Fatalf("available=%v capacity=%d", available, capacity)
	}
	for _, index := range successful {
		if err := bridge.Release(context.Background(), string(agents[index].ID)); err != nil {
			t.Fatalf("release %d: %v", index, err)
		}
	}
	if available, capacity := bridge.Available(); !available || capacity != 2 {
		t.Fatalf("released available=%v capacity=%d", available, capacity)
	}
}

func TestWebSurfaceAcquireCancellationRestoresCapacity(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	caller := &fakeWebSurfaceCaller{}
	caller.handler = func(ctx context.Context, _ desktopprotocol.SessionID, name string, _ json.RawMessage) (json.RawMessage, error) {
		if name == SurfaceCreateCallback {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return json.RawMessage(`{"cleared":true}`), nil
	}
	bridge := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), caller)
	bridge.registerHost(testWebSurfaceSession(1))

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := bridge.Acquire(ctx, string(agents[0].ID)); err == nil {
		t.Fatal("cancelled surface acquire unexpectedly succeeded")
	}
	if _, ok := bridge.Lease(string(agents[0].ID)); ok {
		t.Fatal("cancelled surface acquire retained a lease")
	}
	if available, capacity := bridge.Available(); !available || capacity != 1 {
		t.Fatalf("capacity after cancellation available=%t capacity=%d", available, capacity)
	}
}

func TestWebSurfaceManagedLeaseExpiresAndRestoresCapacity(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	caller := &fakeWebSurfaceCaller{}
	caller.handler = func(_ context.Context, _ desktopprotocol.SessionID, name string, _ json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			return json.RawMessage(`{"created":true}`), nil
		case SurfaceCloseCallback:
			return json.RawMessage(`{}`), nil
		default:
			return nil, errors.New("unexpected callback")
		}
	}
	bridge := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), caller)
	bridge.idleTTL = 25 * time.Millisecond
	bridge.registerHost(testWebSurfaceSession(1))
	lease, err := bridge.Acquire(t.Context(), string(agents[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	tab, ok := bridge.Tab(string(agents[0].ID))
	if !ok {
		t.Fatal("active surface tab missing")
	}

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		current, ok := bridge.Lease(string(agents[0].ID))
		if ok && current.State == browser.LeaseExpired {
			if current.TabID != "" || !strings.Contains(current.Failure, "expired") {
				t.Fatalf("expired lease=%#v", current)
			}
			break
		}
		time.Sleep(time.Millisecond)
	}
	current, ok := bridge.Lease(string(agents[0].ID))
	if !ok || current.State != browser.LeaseExpired {
		t.Fatalf("lease did not expire: %#v ok=%t original=%#v", current, ok, lease)
	}
	select {
	case <-tab.Done():
	case <-time.After(time.Second):
		t.Fatal("expired WebSurface tab did not close")
	}
	if available, capacity := bridge.Available(); !available || capacity != 1 {
		t.Fatalf("capacity after expiry available=%t capacity=%d", available, capacity)
	}
}

func TestWebSurfaceShutdownTerminatesPrimaryAndManagedSurfaces(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	caller := &fakeWebSurfaceCaller{}
	caller.handler = func(_ context.Context, _ desktopprotocol.SessionID, name string, _ json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			return json.RawMessage(`{"created":true}`), nil
		case SurfaceCloseCallback:
			return json.RawMessage(`{}`), nil
		default:
			return json.RawMessage(`{}`), nil
		}
	}
	bridge := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), caller)
	bridge.registerHost(testWebSurfaceSession(3))
	primary, err := bridge.AcquirePrimary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bridge.Acquire(t.Context(), string(agents[0].ID)); err != nil {
		t.Fatal(err)
	}
	managed, ok := bridge.Tab(string(agents[0].ID))
	if !ok {
		t.Fatal("managed surface missing before shutdown")
	}

	bridge.Close()
	for name, done := range map[string]<-chan struct{}{"primary": primary.Done(), "managed": managed.Done()} {
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatalf("%s surface remained open after runtime shutdown", name)
		}
	}
	lease, ok := bridge.Lease(string(agents[0].ID))
	if !ok || lease.State != browser.LeaseFailed || lease.TabID != "" {
		t.Fatalf("managed lease after shutdown=%#v ok=%t", lease, ok)
	}
	if available, capacity := bridge.Available(); available || capacity != 0 {
		t.Fatalf("closed bridge available=%t capacity=%d", available, capacity)
	}
}

func TestWebSurfaceHostLossFailsLeaseAndClosesTab(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, name string, _ json.RawMessage) (json.RawMessage, error) {
		if name == SurfaceCreateCallback {
			return json.Marshal(SurfaceCreateResponse{Created: true})
		}
		return json.RawMessage("{}"), nil
	}}
	associations := NewAgentSurfaceRegistry()
	defer associations.Close()
	bridge := newWebSurfaceBridge(manager, associations, caller)
	host := testWebSurfaceSession(2)
	bridge.registerHost(host)

	lease, err := bridge.Acquire(t.Context(), string(agents[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	tab, ok := bridge.Tab(lease.AgentID)
	if !ok {
		t.Fatal("remote tab unavailable after acquire")
	}
	bridge.detachHost(host.Binding.SessionID, errors.New("launcher crashed"))
	select {
	case <-tab.Done():
	case <-time.After(100 * time.Millisecond):
		t.Fatal("remote tab did not terminate after host loss")
	}
	if tab.Err() == nil || !strings.Contains(tab.Err().Error(), "launcher crashed") {
		t.Fatalf("tab error=%v", tab.Err())
	}
	failed, ok := bridge.Lease(lease.AgentID)
	if !ok || failed.State != browser.LeaseFailed || failed.TabID != "" {
		t.Fatalf("failed lease=%#v ok=%v", failed, ok)
	}
	sub, snapshot := associations.SubscribeSnapshot("ws_surface", 8)
	defer sub.Close()
	if len(snapshot.Surfaces) != 0 || len(snapshot.Events) != 2 ||
		snapshot.Events[0].Surface.State != AgentSurfaceAcquired ||
		snapshot.Events[1].Surface.State != AgentSurfaceFailed {
		t.Fatalf("association snapshot=%#v", snapshot)
	}
}

func TestChatGPTDriverOperatesAgainstRemoteWebSurface(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	surfaces := []json.RawMessage{
		// Native WebView2 starts on about:blank. Navigation acknowledgement
		// precedes the target page becoming the active JavaScript context.
		json.RawMessage(`{"origin":"null","path":"blank","temporary_chat":false,"composer_count":0}`),
		json.RawMessage(`{"origin":"null","path":"blank","temporary_chat":false,"composer_count":0}`),
		json.RawMessage(`{"origin":"https://chatgpt.com","path":"/","temporary_chat":true,"composer_count":1,"send_visible":true,"send_enabled":true}`),
		json.RawMessage(`{"origin":"https://chatgpt.com","path":"/","temporary_chat":true,"composer_count":1,"send_visible":true,"send_enabled":true}`),
		json.RawMessage(`{"origin":"https://chatgpt.com","path":"/","temporary_chat":true,"composer_count":1,"user_turns":1,"assistant_turns":1,"generating":true,"send_visible":true,"send_enabled":true}`),
		json.RawMessage(`{"origin":"https://chatgpt.com","path":"/","temporary_chat":true,"composer_count":1,"user_turns":1,"assistant_turns":1,"generating":true,"tool_active":true,"latest_assistant_text":"Working","send_visible":true,"send_enabled":true}`),
		json.RawMessage(`{"origin":"https://chatgpt.com","path":"/","temporary_chat":true,"composer_count":1,"user_turns":1,"assistant_turns":1,"latest_assistant_text":"Final answer","completion_action_visible":true,"send_visible":true,"send_enabled":true}`),
	}
	var surfaceMu sync.Mutex
	surfaceAt := 0
	attached, sent := 0, 0
	caller := &fakeWebSurfaceCaller{}
	caller.handler = func(_ context.Context, _ desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback, SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			var request SurfaceEvaluateRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			var value json.RawMessage
			switch {
			case strings.Contains(request.Expression, "/*codemcp:auth*/"):
				value = json.RawMessage(`{"origin_ok":true,"temporary_chat":true,"authenticated":true,"composer":true}`)
			case strings.Contains(request.Expression, "/*codemcp:onboarding*/"):
				value = json.RawMessage(`{"pending":false,"clicked":false}`)
			case strings.Contains(request.Expression, "/*codemcp:free-think*/"):
				value = json.RawMessage(`{"verified":true,"reason":"verified"}`)
			case strings.Contains(request.Expression, "/*codemcp:surface*/"):
				surfaceMu.Lock()
				index := surfaceAt
				if index >= len(surfaces) {
					index = len(surfaces) - 1
				} else {
					surfaceAt++
				}
				value = append(json.RawMessage(nil), surfaces[index]...)
				surfaceMu.Unlock()
			case strings.Contains(request.Expression, "/*codemcp:control-probe*/"):
				value = json.RawMessage(`{"origin":"https://chatgpt.com","composer_count":1,"model_control_count":0,"think_control_count":0}`)
			case strings.Contains(request.Expression, "/*codemcp:popover-recovery*/"):
				value = json.RawMessage(`{"closed":true}`)
			case strings.Contains(request.Expression, "/*codemcp:popover-status*/"):
				value = json.RawMessage(`{"open":false}`)
			case strings.Contains(request.Expression, "/*codemcp:composer-focus*/"):
				value = json.RawMessage(`{"focused":true}`)
			case strings.Contains(request.Expression, "/*codemcp:auto-model*/"):
				value = json.RawMessage(`{"selected":true}`)
			case strings.Contains(request.Expression, "/*codemcp:prefer-chat-mode*/"):
				value = json.RawMessage(`{"verified":true}`)
			case strings.Contains(request.Expression, "/*codemcp:paid-slider-inspect*/"):
				value = json.RawMessage(`{"available":false}`)
			case strings.Contains(request.Expression, "/*codemcp:paid-slider-set*/"):
				value = json.RawMessage(`{"verified":true}`)
			case strings.Contains(request.Expression, "/*codemcp:attach*/"):
				surfaceMu.Lock()
				attached++
				surfaceMu.Unlock()
				value = json.RawMessage(`{"text":"task","connector_count":0}`)
			case strings.Contains(request.Expression, "/*codemcp:send*/"):
				surfaceMu.Lock()
				sent++
				surfaceMu.Unlock()
				value = json.RawMessage(`{"activated":true}`)
			case strings.Contains(request.Expression, "/*codemcp:stop*/"):
				value = json.RawMessage(`{"stopped":true}`)
			default:
				return nil, errors.New("unexpected remote expression")
			}
			return json.Marshal(SurfaceEvaluateResponse{Value: value})
		default:
			return nil, errors.New("unexpected callback " + name)
		}
	}
	bridge := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), caller)
	defer bridge.associations.Close()
	bridge.registerHost(testWebSurfaceSession(2))
	lease, err := bridge.Acquire(t.Context(), string(agents[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	tab, ok := bridge.Tab(lease.AgentID)
	if !ok {
		t.Fatal("remote tab unavailable")
	}
	driver, err := chatgptweb.NewDriver(tab, chatgptweb.DriverOptions{
		SurfaceTimeout: 50 * time.Millisecond, ControlTimeout: 50 * time.Millisecond,
		SubmitTimeout: 50 * time.Millisecond, TurnTimeout: 300 * time.Millisecond,
		CompletionProofTimeout: 10 * time.Millisecond, StableFinalFor: 2 * time.Millisecond,
		PollInterval: time.Millisecond, CloseTimeout: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := driver.Start(t.Context(), chatgptweb.TurnRequest{Prompt: "task", WorkspaceID: "ws_surface"})
	if err != nil {
		t.Fatal(err)
	}
	if result.State != chatgptweb.TurnFinal || result.Text != "Final answer" || !result.ToolObserved {
		t.Fatalf("result=%#v", result)
	}
	surfaceMu.Lock()
	if attached != 1 || sent != 1 {
		t.Fatalf("Desktop prompt must be attached and submitted exactly once after navigation: attach=%d send=%d", attached, sent)
	}
	surfaceMu.Unlock()
	if err := bridge.Release(context.Background(), lease.AgentID); err != nil {
		t.Fatal(err)
	}
	caller.mu.Lock()
	calls := append([]string(nil), caller.calls...)
	caller.mu.Unlock()
	if len(calls) == 0 || calls[0] != SurfaceCreateCallback {
		t.Fatalf("callbacks=%v", calls)
	}
}

func TestRemoteWebSurfaceBoundsAndOptionalCapabilities(t *testing.T) {
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, name string, _ json.RawMessage) (json.RawMessage, error) {
		if name == SurfaceEvaluateCallback {
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ok":true}`)})
		}
		return json.RawMessage("{}"), nil
	}}
	tab := newRemoteWebSurfaceTab(
		desktopprotocol.SurfaceID(idgen.Must("surface", 8)),
		desktopprotocol.SessionID(idgen.Must("dsk", 8)),
		desktopprotocol.SurfaceCapabilities{Navigate: true, Evaluate: true, Close: true},
		caller,
	)
	if err := tab.Evaluate(t.Context(), strings.Repeat("x", MaxWebSurfaceExpressionBytes+1), &map[string]any{}); err == nil {
		t.Fatal("oversized evaluation expression was accepted")
	}
	if err := tab.Navigate(t.Context(), strings.Repeat("x", MaxWebSurfaceURLBytes+1)); err == nil {
		t.Fatal("oversized URL was accepted")
	}
	if err := tab.Focus(t.Context()); err == nil {
		t.Fatal("unsupported focus was accepted")
	}
	if err := tab.SetVisible(t.Context(), true); err == nil {
		t.Fatal("unsupported visibility was accepted")
	}
}

func TestWebSurfaceBridgeIgnoresIncompleteHostContract(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	bridge := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), &fakeWebSurfaceCaller{})
	defer bridge.associations.Close()
	host := testWebSurfaceSession(2)
	host.Host.Surface.Close = false
	bridge.registerHost(host)
	if available, capacity := bridge.Available(); available || capacity != 0 {
		t.Fatalf("incomplete host available=%v capacity=%d", available, capacity)
	}
	if _, err := bridge.Acquire(t.Context(), string(agents[0].ID)); !errors.Is(err, browser.ErrCapacity) {
		t.Fatalf("incomplete host acquire error=%v", err)
	}
}

func TestWebSurfaceBridgePrimaryAndManagedAgentCoexist(t *testing.T) {
	manager, agents := testManagedAgentManager(t, 1)
	var (
		mu      sync.Mutex
		creates []SurfaceCreateRequest
	)
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			var request SurfaceCreateRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			mu.Lock()
			creates = append(creates, request)
			mu.Unlock()
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback " + name)
		}
	}}
	associations := NewAgentSurfaceRegistry()
	defer associations.Close()
	bridge := newWebSurfaceBridge(manager, associations, caller)
	bridge.registerHost(testWebSurfaceSession(4))

	primary, err := bridge.AcquirePrimary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	lease, err := bridge.Acquire(t.Context(), string(agents[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	if primary.ID() == lease.TabID {
		t.Fatal("primary and managed agent reused the same logical surface")
	}
	profile := bridge.ProfileStatus()
	if !profile.Available || !profile.Ready || !profile.PrimaryAttached || profile.ActiveAgents != 1 || profile.Capacity != 2 {
		t.Fatalf("profile=%#v", profile)
	}
	mu.Lock()
	gotCreates := append([]SurfaceCreateRequest(nil), creates...)
	mu.Unlock()
	if len(gotCreates) != 2 || gotCreates[0].Owner != AgentSurfaceOwnerLauncherPrimary || gotCreates[1].Owner != AgentSurfaceOwnerManagedAgent {
		t.Fatalf("creates=%#v", gotCreates)
	}
	if gotCreates[0].AgentID != "" || gotCreates[0].WorkspaceID != "" {
		t.Fatalf("primary create leaked managed-agent identity: %#v", gotCreates[0])
	}
	if gotCreates[1].AgentID != agents[0].ID || gotCreates[1].WorkspaceID != agents[0].WorkspaceID {
		t.Fatalf("managed create=%#v agent=%#v", gotCreates[1], agents[0])
	}
	if err := bridge.Release(context.Background(), lease.AgentID); err != nil {
		t.Fatal(err)
	}
}

func TestWebSurfaceBridgeEffortProbeOwnsIsolatedTemporarySurface(t *testing.T) {
	manager, _ := testManagedAgentManager(t, 0)
	var creates []SurfaceCreateRequest
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			var request SurfaceCreateRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			creates = append(creates, request)
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected effort probe callback: " + name)
		}
	}}
	associations := NewAgentSurfaceRegistry()
	defer associations.Close()
	bridge := newWebSurfaceBridge(manager, associations, caller)
	bridge.registerHost(testWebSurfaceSession(3))
	primary, err := bridge.AcquirePrimary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	first, releaseFirst, err := bridge.AcquireEffortProbe(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	second, releaseSecond, err := bridge.AcquireEffortProbe(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if primary.ID() == first.ID() || first.ID() == second.ID() {
		t.Fatal("effort probe reused another owned WebSurface")
	}
	if len(creates) != 3 {
		t.Fatalf("unexpected number of surface creations: %d", len(creates))
	}
	for _, request := range creates[1:] {
		if request.Owner != AgentSurfaceOwnerEffortProbe || request.AgentID != "" || request.WorkspaceID != "" {
			t.Fatalf("effort probe leaked managed agent owner metadata: %+v", request)
		}
	}
	status := bridge.ProfileStatus()
	if status.ActiveAgents != 0 || status.Capacity != 0 || !status.PrimaryAttached {
		t.Fatalf("probe consumed agent identity or failed capacity accounting: %+v", status)
	}
	if err := releaseFirst(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := releaseSecond(t.Context()); err != nil {
		t.Fatal(err)
	}
	status = bridge.ProfileStatus()
	if status.ActiveAgents != 0 || status.Capacity != 2 || !status.PrimaryAttached {
		t.Fatalf("probe did not restore capacity and preserve primary: %+v", status)
	}
	if _, err := bridge.Acquire(t.Context(), "probe_aaaaaaaaaaaaaaaa"); err == nil {
		t.Fatal("untrusted probe ID must not bypass managed agent authorization")
	}
}

func TestWebSurfaceBridgeEffortProbeFailureRestoresCapacity(t *testing.T) {
	caller := &fakeWebSurfaceCaller{handler: func(context.Context, desktopprotocol.SessionID, string, json.RawMessage) (json.RawMessage, error) {
		return nil, errors.New("surface create denied")
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	bridge.registerHost(testWebSurfaceSession(1))
	if _, _, err := bridge.AcquireEffortProbe(t.Context()); err == nil {
		t.Fatal("failed probe unexpectedly acquired surface")
	}
	if status := bridge.ProfileStatus(); status.Capacity != 1 || status.ActiveAgents != 0 {
		t.Fatalf("failed probe leaked a surface: %+v", status)
	}
}

func TestWebSurfaceBridgeLoginCallbacksKeepProfileStateOpaque(t *testing.T) {
	manager, _ := testManagedAgentManager(t, 1)
	var (
		mu       sync.Mutex
		captured = map[string]json.RawMessage{}
	)
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		mu.Lock()
		captured[name] = append(json.RawMessage(nil), payload...)
		mu.Unlock()
		switch name {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case ProfileLoginPrepareCallback:
			return json.Marshal(ProfileLoginPrepareResponse{Prepared: true})
		case ProfileLoginVerifyCallback:
			return json.Marshal(ProfileLoginVerifyResponse{Accepted: true})
		case ProfileLogoutCallback:
			return json.Marshal(ProfileLogoutResponse{Cleared: true})
		case SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback " + name)
		}
	}}
	associations := NewAgentSurfaceRegistry()
	defer associations.Close()
	bridge := newWebSurfaceBridge(manager, associations, caller)
	host := testWebSurfaceSession(3)
	host.Host.ProfileReady = false
	profileID := host.Host.ProfileID
	bridge.registerHost(host)
	if _, err := bridge.AcquirePrimary(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := bridge.PrepareLogin(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := bridge.VerifyLogin(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	status := bridge.ProfileStatus()
	if !status.Ready || status.ProfileID != string(profileID) || !status.PrimaryAttached {
		t.Fatalf("verified profile=%#v", status)
	}
	if err := bridge.Logout(t.Context()); err != nil {
		t.Fatal(err)
	}
	status = bridge.ProfileStatus()
	if status.Ready || status.PrimaryAttached {
		t.Fatalf("logged-out profile=%#v", status)
	}

	mu.Lock()
	defer mu.Unlock()
	for _, name := range []string{ProfileLoginPrepareCallback, ProfileLoginVerifyCallback, ProfileLogoutCallback} {
		payload := strings.ToLower(string(captured[name]))
		if payload == "" {
			t.Fatalf("missing %s payload", name)
		}
		for _, forbidden := range []string{"cookie", "password", "credential", "storage", "local_storage", "session_storage", "token", "secret", "path"} {
			if strings.Contains(payload, forbidden) {
				t.Fatalf("%s payload leaked %q: %s", name, forbidden, payload)
			}
		}
	}
}

func TestWebSurfaceProfileIdentitySurvivesRuntimeTargetSwitch(t *testing.T) {
	manager, _ := testManagedAgentManager(t, 1)
	profileID := desktopprotocol.ProfileID(idgen.Must("profile", 8))
	firstHost := testWebSurfaceSession(3)
	firstHost.Host.ProfileID = profileID
	firstHost.Binding.TargetID = desktopprotocol.TargetID(idgen.Must("target", 8))
	firstHost.Binding.RuntimeID = desktopprotocol.RuntimeID(idgen.Must("inst", 16))
	first := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), &fakeWebSurfaceCaller{})
	defer first.associations.Close()
	first.registerHost(firstHost)

	secondHost := testWebSurfaceSession(3)
	secondHost.Host.ProfileID = profileID
	secondHost.Binding.TargetID = desktopprotocol.TargetID(idgen.Must("target", 8))
	secondHost.Binding.RuntimeID = desktopprotocol.RuntimeID(idgen.Must("inst", 16))
	second := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), &fakeWebSurfaceCaller{})
	defer second.associations.Close()
	second.registerHost(secondHost)

	firstStatus, secondStatus := first.ProfileStatus(), second.ProfileStatus()
	if !firstStatus.Ready || !secondStatus.Ready || firstStatus.ProfileID != secondStatus.ProfileID || firstStatus.ProfileID != string(profileID) {
		t.Fatalf("first=%#v second=%#v", firstStatus, secondStatus)
	}
	if firstHost.Binding.TargetID == secondHost.Binding.TargetID || firstHost.Binding.RuntimeID == secondHost.Binding.RuntimeID {
		t.Fatal("test did not simulate distinct runtime targets")
	}
}
