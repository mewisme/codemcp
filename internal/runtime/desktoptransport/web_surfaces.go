package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const (
	SurfaceCreateCallback     = "surface.create"
	SurfaceNavigateCallback   = "surface.navigate"
	SurfaceEvaluateCallback   = "surface.evaluate"
	SurfaceCloseCallback      = "surface.close"
	SurfaceFocusCallback      = "surface.focus"
	SurfaceVisibilityCallback = "surface.visibility"

	MaxWebSurfaceURLBytes        = 8 * 1024
	MaxWebSurfaceExpressionBytes = 32 * 1024
	MaxWebSurfaceResultBytes     = 40 * 1024
)

var (
	ErrWebSurfaceHostUnavailable = errors.New("desktop WebSurface host is unavailable")
	ErrWebSurfaceClosed          = errors.New("desktop WebSurface is closed")
)

type SurfaceCreateRequest struct {
	SurfaceID   desktopprotocol.SurfaceID `json:"surface_id"`
	Owner       AgentSurfaceOwner         `json:"owner"`
	AgentID     managedagent.ID           `json:"agent_id"`
	WorkspaceID string                    `json:"workspace_id"`
}

type SurfaceCreateResponse struct {
	Created bool `json:"created"`
}

type SurfaceNavigateRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	URL       string                    `json:"url"`
}

type SurfaceEvaluateRequest struct {
	SurfaceID  desktopprotocol.SurfaceID `json:"surface_id"`
	Expression string                    `json:"expression"`
}

type SurfaceEvaluateResponse struct {
	Value json.RawMessage `json:"value"`
}

type SurfaceCloseRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
}

type SurfaceFocusRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
}

type SurfaceVisibilityRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	Visible   bool                      `json:"visible"`
}

type webSurfaceCaller interface {
	call(context.Context, desktopprotocol.SessionID, string, json.RawMessage) (json.RawMessage, error)
}

type webSurfaceHost struct {
	info desktopprotocol.SessionInfo
	used int
}

type webSurfaceLease struct {
	snapshot   browser.LeaseSnapshot
	sessionID  desktopprotocol.SessionID
	surfaceID  desktopprotocol.SurfaceID
	tab        *RemoteWebSurfaceTab
	associated bool
	counted    bool
}

type WebSurfaceBridge struct {
	mu           sync.Mutex
	agents       *managedagent.Manager
	associations *AgentSurfaceRegistry
	caller       webSurfaceCaller
	hosts        map[desktopprotocol.SessionID]*webSurfaceHost
	leases       map[string]*webSurfaceLease
	closed       bool
	now          func() time.Time
}

func newWebSurfaceBridge(agents *managedagent.Manager, associations *AgentSurfaceRegistry, caller webSurfaceCaller) *WebSurfaceBridge {
	return &WebSurfaceBridge{
		agents: agents, associations: associations, caller: caller,
		hosts: map[desktopprotocol.SessionID]*webSurfaceHost{}, leases: map[string]*webSurfaceLease{},
		now: time.Now,
	}
}

func (bridge *WebSurfaceBridge) registerHost(info desktopprotocol.SessionInfo) {
	if bridge == nil || !info.Host.Surface.SupportsManagedChatGPT() {
		return
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	if bridge.closed {
		return
	}
	bridge.hosts[info.Binding.SessionID] = &webSurfaceHost{info: info}
}

func (bridge *WebSurfaceBridge) detachHost(sessionID desktopprotocol.SessionID, reason error) {
	bridge.failHost(sessionID, reason, "launcher_lost")
}

func (bridge *WebSurfaceBridge) failHost(sessionID desktopprotocol.SessionID, reason error, failureCode string) {
	if bridge == nil {
		return
	}
	if reason == nil {
		reason = errors.New("desktop WebSurface host disconnected")
	}
	var failed []desktopprotocol.SurfaceID
	var tabs []*RemoteWebSurfaceTab
	bridge.mu.Lock()
	delete(bridge.hosts, sessionID)
	for agentID, lease := range bridge.leases {
		if lease == nil || lease.sessionID != sessionID {
			continue
		}
		lease.counted = false
		if !lease.associated {
			delete(bridge.leases, agentID)
		} else {
			lease.snapshot.State = browser.LeaseFailed
			lease.snapshot.TabID = ""
			lease.snapshot.Failure = boundedWebSurfaceReason(reason.Error())
			lease.associated = false
			failed = append(failed, lease.surfaceID)
		}
		if lease.tab != nil {
			tabs = append(tabs, lease.tab)
		}
	}
	bridge.mu.Unlock()
	for _, tab := range tabs {
		tab.fail(reason)
	}
	for _, id := range failed {
		if bridge.associations != nil {
			_, _ = bridge.associations.Fail(id, failureCode)
		}
	}
}

func (bridge *WebSurfaceBridge) Available() (bool, int) {
	if bridge == nil {
		return false, 0
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	if bridge.closed {
		return false, 0
	}
	capacity := 0
	for _, host := range bridge.hosts {
		if host != nil && host.info.Host.Surface.SupportsManagedChatGPT() {
			capacity += max(0, host.info.Host.MaxSurfaces-host.used)
		}
	}
	return capacity > 0, capacity
}

func (bridge *WebSurfaceBridge) Acquire(ctx context.Context, agentID string) (browser.LeaseSnapshot, error) {
	if bridge == nil || bridge.caller == nil || bridge.agents == nil {
		return browser.LeaseSnapshot{}, ErrWebSurfaceHostUnavailable
	}
	agentID = strings.TrimSpace(agentID)
	id := managedagent.ID(agentID)
	if err := managedagent.ValidateID(id); err != nil {
		return browser.LeaseSnapshot{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	agentSnapshot, err := bridge.agents.Get(ctx, managedagent.OperatorController(), id)
	if err != nil {
		return browser.LeaseSnapshot{}, err
	}

	bridge.mu.Lock()
	if bridge.closed {
		bridge.mu.Unlock()
		return browser.LeaseSnapshot{}, ErrWebSurfaceHostUnavailable
	}
	if _, exists := bridge.leases[agentID]; exists {
		bridge.mu.Unlock()
		return browser.LeaseSnapshot{}, browser.ErrLeaseExists
	}
	host := bridge.selectHostLocked()
	if host == nil {
		bridge.mu.Unlock()
		return browser.LeaseSnapshot{}, browser.ErrCapacity
	}
	surfaceID := desktopprotocol.SurfaceID(idgen.Must("surface", 8))
	now := bridge.now().UTC()
	tab := newRemoteWebSurfaceTab(surfaceID, host.info.Binding.SessionID, host.info.Host.Surface, bridge.caller)
	lease := &webSurfaceLease{
		snapshot: browser.LeaseSnapshot{
			AgentID: agentID, TabID: string(surfaceID), State: browser.LeaseActive,
			AcquiredAt: now, LastActivity: now,
		},
		sessionID: host.info.Binding.SessionID, surfaceID: surfaceID, tab: tab, counted: true,
	}
	host.used++
	bridge.leases[agentID] = lease
	bridge.mu.Unlock()

	payload, err := marshalWebSurfacePayload(SurfaceCreateRequest{
		SurfaceID: surfaceID, Owner: AgentSurfaceOwnerManagedAgent,
		AgentID: agentSnapshot.ID, WorkspaceID: agentSnapshot.WorkspaceID,
	})
	if err != nil {
		bridge.rollbackAcquire(agentID, lease, err)
		return browser.LeaseSnapshot{}, err
	}
	responsePayload, err := bridge.caller.call(ctx, lease.sessionID, SurfaceCreateCallback, payload)
	if err != nil {
		bridge.rollbackAcquire(agentID, lease, err)
		return browser.LeaseSnapshot{}, err
	}
	var response SurfaceCreateResponse
	if err := decodeWebSurfaceResponse(responsePayload, &response); err != nil || !response.Created {
		if err == nil {
			err = errors.New("desktop WebSurface host did not confirm surface creation")
		}
		bridge.rollbackAcquire(agentID, lease, err)
		return browser.LeaseSnapshot{}, err
	}

	bridge.mu.Lock()
	current := bridge.leases[agentID]
	currentHost := bridge.hosts[lease.sessionID]
	if bridge.closed || current != lease || currentHost == nil {
		bridge.mu.Unlock()
		_ = tab.Close(context.Background())
		return browser.LeaseSnapshot{}, ErrWebSurfaceHostUnavailable
	}
	if bridge.associations != nil {
		if _, err := bridge.associations.AcquireAgent(surfaceID, agentSnapshot); err != nil {
			delete(bridge.leases, agentID)
			if lease.counted && currentHost.used > 0 {
				currentHost.used--
			}
			lease.counted = false
			bridge.mu.Unlock()
			_ = tab.Close(context.Background())
			return browser.LeaseSnapshot{}, err
		}
		lease.associated = true
	}
	snapshot := lease.snapshot
	bridge.mu.Unlock()
	return snapshot, nil
}

func (bridge *WebSurfaceBridge) rollbackAcquire(agentID string, lease *webSurfaceLease, reason error) {
	if bridge == nil || lease == nil {
		return
	}
	bridge.mu.Lock()
	if bridge.leases[agentID] == lease {
		delete(bridge.leases, agentID)
		if host := bridge.hosts[lease.sessionID]; lease.counted && host != nil && host.used > 0 {
			host.used--
		}
		lease.counted = false
	}
	bridge.mu.Unlock()
	lease.tab.fail(reason)
}

func (bridge *WebSurfaceBridge) selectHostLocked() *webSurfaceHost {
	ids := make([]desktopprotocol.SessionID, 0, len(bridge.hosts))
	for id, host := range bridge.hosts {
		if host != nil && host.info.Host.Surface.SupportsManagedChatGPT() && host.used < host.info.Host.MaxSurfaces {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	return bridge.hosts[ids[0]]
}

func (bridge *WebSurfaceBridge) Lease(agentID string) (browser.LeaseSnapshot, bool) {
	if bridge == nil {
		return browser.LeaseSnapshot{}, false
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	lease := bridge.leases[strings.TrimSpace(agentID)]
	if lease == nil {
		return browser.LeaseSnapshot{}, false
	}
	return lease.snapshot, true
}

func (bridge *WebSurfaceBridge) Tab(agentID string) (browser.BrowserTab, bool) {
	if bridge == nil {
		return nil, false
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	lease := bridge.leases[strings.TrimSpace(agentID)]
	if lease == nil || lease.snapshot.State != browser.LeaseActive || lease.tab == nil {
		return nil, false
	}
	return lease.tab, true
}

func (bridge *WebSurfaceBridge) Touch(agentID string) error {
	if bridge == nil {
		return ErrWebSurfaceHostUnavailable
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	lease := bridge.leases[strings.TrimSpace(agentID)]
	if lease == nil {
		return browser.ErrLeaseNotFound
	}
	if lease.snapshot.State != browser.LeaseActive {
		return fmt.Errorf("desktop WebSurface lease is %s", lease.snapshot.State)
	}
	lease.snapshot.LastActivity = bridge.now().UTC()
	return nil
}

func (bridge *WebSurfaceBridge) Release(ctx context.Context, agentID string) error {
	if bridge == nil {
		return ErrWebSurfaceHostUnavailable
	}
	agentID = strings.TrimSpace(agentID)
	bridge.mu.Lock()
	lease := bridge.leases[agentID]
	if lease == nil {
		bridge.mu.Unlock()
		return browser.ErrLeaseNotFound
	}
	delete(bridge.leases, agentID)
	if host := bridge.hosts[lease.sessionID]; lease.counted && host != nil && host.used > 0 {
		host.used--
	}
	lease.counted = false
	associated := lease.associated
	lease.associated = false
	tab := lease.tab
	bridge.mu.Unlock()

	var closeErr error
	if tab != nil {
		closeErr = tab.Close(ctx)
	}
	if associated && bridge.associations != nil {
		_, _ = bridge.associations.Release(lease.surfaceID)
	}
	return closeErr
}

func (bridge *WebSurfaceBridge) Close() {
	if bridge == nil {
		return
	}
	bridge.mu.Lock()
	if bridge.closed {
		bridge.mu.Unlock()
		return
	}
	bridge.closed = true
	ids := make([]desktopprotocol.SessionID, 0, len(bridge.hosts))
	for id := range bridge.hosts {
		ids = append(ids, id)
	}
	bridge.mu.Unlock()
	for _, id := range ids {
		bridge.failHost(id, errors.New("desktop WebSurface runtime shutdown"), "runtime_shutdown")
	}
}

type RemoteWebSurfaceTab struct {
	mu        sync.Mutex
	id        desktopprotocol.SurfaceID
	sessionID desktopprotocol.SessionID
	caps      desktopprotocol.SurfaceCapabilities
	caller    webSurfaceCaller
	done      chan struct{}
	err       error
	closed    bool
}

func newRemoteWebSurfaceTab(id desktopprotocol.SurfaceID, sessionID desktopprotocol.SessionID, caps desktopprotocol.SurfaceCapabilities, caller webSurfaceCaller) *RemoteWebSurfaceTab {
	return &RemoteWebSurfaceTab{id: id, sessionID: sessionID, caps: caps, caller: caller, done: make(chan struct{})}
}

func (tab *RemoteWebSurfaceTab) ID() string {
	if tab == nil {
		return ""
	}
	return string(tab.id)
}

func (tab *RemoteWebSurfaceTab) Navigate(ctx context.Context, rawURL string) error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" || len(rawURL) > MaxWebSurfaceURLBytes {
		return fmt.Errorf("desktop WebSurface URL must be within %d bytes", MaxWebSurfaceURLBytes)
	}
	if err := tab.ensureOpen(); err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(SurfaceNavigateRequest{SurfaceID: tab.id, URL: rawURL})
	if err != nil {
		return err
	}
	_, err = tab.caller.call(ctx, tab.sessionID, SurfaceNavigateCallback, payload)
	return err
}

func (tab *RemoteWebSurfaceTab) Evaluate(ctx context.Context, expression string, result any) error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	if expression == "" || len(expression) > MaxWebSurfaceExpressionBytes {
		return fmt.Errorf("desktop WebSurface expression must be within %d bytes", MaxWebSurfaceExpressionBytes)
	}
	if err := tab.ensureOpen(); err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(SurfaceEvaluateRequest{SurfaceID: tab.id, Expression: expression})
	if err != nil {
		return err
	}
	responsePayload, err := tab.caller.call(ctx, tab.sessionID, SurfaceEvaluateCallback, payload)
	if err != nil {
		return err
	}
	var response SurfaceEvaluateResponse
	if err := decodeWebSurfaceResponse(responsePayload, &response); err != nil {
		return err
	}
	if len(response.Value) > MaxWebSurfaceResultBytes {
		return fmt.Errorf("desktop WebSurface evaluation result exceeds %d bytes", MaxWebSurfaceResultBytes)
	}
	if result == nil {
		return nil
	}
	if len(response.Value) == 0 {
		return errors.New("desktop WebSurface evaluation response is missing value")
	}
	if err := json.Unmarshal(response.Value, result); err != nil {
		return fmt.Errorf("decode desktop WebSurface evaluation result: %w", err)
	}
	return nil
}

func (tab *RemoteWebSurfaceTab) Focus(ctx context.Context) error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	if !tab.caps.Focus {
		return errors.New("desktop WebSurface host does not support focus")
	}
	if err := tab.ensureOpen(); err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(SurfaceFocusRequest{SurfaceID: tab.id})
	if err != nil {
		return err
	}
	_, err = tab.caller.call(ctx, tab.sessionID, SurfaceFocusCallback, payload)
	return err
}

func (tab *RemoteWebSurfaceTab) SetVisible(ctx context.Context, visible bool) error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	if !tab.caps.Visibility {
		return errors.New("desktop WebSurface host does not support visibility")
	}
	if err := tab.ensureOpen(); err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(SurfaceVisibilityRequest{SurfaceID: tab.id, Visible: visible})
	if err != nil {
		return err
	}
	_, err = tab.caller.call(ctx, tab.sessionID, SurfaceVisibilityCallback, payload)
	return err
}

func (tab *RemoteWebSurfaceTab) Done() <-chan struct{} {
	if tab == nil {
		closed := make(chan struct{})
		close(closed)
		return closed
	}
	return tab.done
}

func (tab *RemoteWebSurfaceTab) Err() error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	tab.mu.Lock()
	defer tab.mu.Unlock()
	return tab.err
}

func (tab *RemoteWebSurfaceTab) Close(ctx context.Context) error {
	if tab == nil {
		return nil
	}
	tab.mu.Lock()
	if tab.closed {
		tab.mu.Unlock()
		return nil
	}
	tab.closed = true
	tab.mu.Unlock()
	payload, err := marshalWebSurfacePayload(SurfaceCloseRequest{SurfaceID: tab.id})
	if err == nil {
		_, err = tab.caller.call(ctx, tab.sessionID, SurfaceCloseCallback, payload)
	}
	tab.finish(err)
	return err
}

func (tab *RemoteWebSurfaceTab) ensureOpen() error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	if tab.closed {
		if tab.err != nil {
			return tab.err
		}
		return ErrWebSurfaceClosed
	}
	return nil
}

func (tab *RemoteWebSurfaceTab) fail(reason error) {
	if tab == nil {
		return
	}
	tab.mu.Lock()
	if tab.closed {
		tab.mu.Unlock()
		return
	}
	tab.closed = true
	tab.mu.Unlock()
	tab.finish(reason)
}

func (tab *RemoteWebSurfaceTab) finish(reason error) {
	tab.mu.Lock()
	if tab.err == nil && reason != nil {
		tab.err = errors.New(boundedWebSurfaceReason(reason.Error()))
	}
	select {
	case <-tab.done:
	default:
		close(tab.done)
	}
	tab.mu.Unlock()
}

func marshalWebSurfacePayload(value any) (json.RawMessage, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	if len(data) > desktopprotocol.MaxPayloadBytes {
		return nil, desktopProtocolError(desktopprotocol.ErrorTooLarge, "desktop WebSurface callback payload exceeds protocol limit")
	}
	return data, nil
}

func decodeWebSurfaceResponse(data json.RawMessage, target any) error {
	if len(data) == 0 {
		return errors.New("desktop WebSurface callback response is empty")
	}
	if len(data) > desktopprotocol.MaxPayloadBytes {
		return desktopProtocolError(desktopprotocol.ErrorTooLarge, "desktop WebSurface callback response exceeds protocol limit")
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return fmt.Errorf("decode desktop WebSurface callback response: %w", err)
	}
	return nil
}

func boundedWebSurfaceReason(value string) string {
	value = strings.TrimSpace(value)
	if len(value) <= 512 {
		return value
	}
	return value[:512]
}
