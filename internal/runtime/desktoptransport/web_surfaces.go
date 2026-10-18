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
	"unicode/utf8"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const (
	SurfaceCreateCallback       = "surface.create"
	SurfaceNavigateCallback     = "surface.navigate"
	SurfaceEvaluateCallback     = "surface.evaluate"
	SurfaceKeyCallback          = "surface.keyboard.key"
	SurfaceInsertTextCallback   = "surface.keyboard.text"
	SurfaceCloseCallback        = "surface.close"
	SurfaceFocusCallback        = "surface.focus"
	SurfaceVisibilityCallback   = "surface.visibility"
	ProfileLoginPrepareCallback = "profile.login.prepare"
	ProfileLoginVerifyCallback  = "profile.login.verify"
	ProfileLogoutCallback       = "profile.logout"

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
	AgentID     managedagent.ID           `json:"agent_id,omitempty"`
	WorkspaceID string                    `json:"workspace_id,omitempty"`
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

// Desktop keyboard commands are structured and allowlisted; the Go caller
// cannot choose an arbitrary DevTools method or supply raw CDP parameters.
type SurfaceKeyRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	Key       string                    `json:"key"`
}

type SurfaceInsertTextRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	Text      string                    `json:"text"`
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

type ProfileLoginPrepareRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	ProfileID desktopprotocol.ProfileID `json:"profile_id"`
}

type ProfileLoginPrepareResponse struct {
	Prepared bool `json:"prepared"`
}

type ProfileLoginVerifyRequest struct {
	SurfaceID     desktopprotocol.SurfaceID `json:"surface_id"`
	ProfileID     desktopprotocol.ProfileID `json:"profile_id"`
	Authenticated bool                      `json:"authenticated"`
}

type ProfileLoginVerifyResponse struct {
	Accepted bool `json:"accepted"`
}

type ProfileLogoutRequest struct {
	ProfileID desktopprotocol.ProfileID `json:"profile_id"`
}

type ProfileLogoutResponse struct {
	Cleared bool `json:"cleared"`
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
	timer      *time.Timer
	timerGen   uint64
}

type WebSurfaceBridge struct {
	mu           sync.Mutex
	primaryMu    sync.Mutex
	agents       *managedagent.Manager
	associations *AgentSurfaceRegistry
	caller       webSurfaceCaller
	hosts        map[desktopprotocol.SessionID]*webSurfaceHost
	leases       map[string]*webSurfaceLease
	primary      map[desktopprotocol.SessionID]*webSurfaceLease
	closed       bool
	now          func() time.Time
	idleTTL      time.Duration
}

func newWebSurfaceBridge(agents *managedagent.Manager, associations *AgentSurfaceRegistry, caller webSurfaceCaller) *WebSurfaceBridge {
	return &WebSurfaceBridge{
		agents: agents, associations: associations, caller: caller,
		hosts: map[desktopprotocol.SessionID]*webSurfaceHost{}, leases: map[string]*webSurfaceLease{}, primary: map[desktopprotocol.SessionID]*webSurfaceLease{},
		now: time.Now, idleTTL: browser.DefaultAgentIdleTTL,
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
	if lease := bridge.primary[sessionID]; lease != nil {
		delete(bridge.primary, sessionID)
		lease.counted = false
		if lease.associated {
			lease.associated = false
			failed = append(failed, lease.surfaceID)
		}
		if lease.tab != nil {
			tabs = append(tabs, lease.tab)
		}
	}
	for agentID, lease := range bridge.leases {
		if lease == nil || lease.sessionID != sessionID {
			continue
		}
		lease.counted = false
		if lease.timer != nil {
			lease.timer.Stop()
			lease.timer = nil
		}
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
		if host != nil && host.info.Host.ProfileReady && host.info.Host.Surface.SupportsManagedChatGPT() {
			capacity += max(0, host.info.Host.MaxSurfaces-host.used)
		}
	}
	return capacity > 0, capacity
}

func (bridge *WebSurfaceBridge) ProfileStatus() chatgptweb.DesktopProfileStatus {
	if bridge == nil {
		return chatgptweb.DesktopProfileStatus{}
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	if bridge.closed {
		return chatgptweb.DesktopProfileStatus{}
	}
	host := bridge.selectProfileHostLocked(false)
	if host == nil {
		return chatgptweb.DesktopProfileStatus{}
	}
	_, primaryAttached := bridge.primary[host.info.Binding.SessionID]
	activeAgents := 0
	for key, lease := range bridge.leases {
		if strings.HasPrefix(key, "agent_") && lease != nil && lease.sessionID == host.info.Binding.SessionID && lease.snapshot.State == browser.LeaseActive {
			activeAgents++
		}
	}
	return chatgptweb.DesktopProfileStatus{
		Available:       true,
		Engine:          strings.TrimSpace(host.info.Host.Engine),
		ProfileID:       string(host.info.Host.ProfileID),
		Ready:           host.info.Host.ProfileReady,
		Capacity:        max(0, host.info.Host.MaxSurfaces-host.used),
		ActiveAgents:    activeAgents,
		PrimaryAttached: primaryAttached,
	}
}

func (bridge *WebSurfaceBridge) AcquirePrimary(ctx context.Context) (browser.BrowserTab, error) {
	if bridge == nil || bridge.caller == nil {
		return nil, ErrWebSurfaceHostUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	bridge.primaryMu.Lock()
	defer bridge.primaryMu.Unlock()

	bridge.mu.Lock()
	if bridge.closed {
		bridge.mu.Unlock()
		return nil, ErrWebSurfaceHostUnavailable
	}
	host := bridge.selectProfileHostLocked(false)
	if host == nil {
		bridge.mu.Unlock()
		return nil, ErrWebSurfaceHostUnavailable
	}
	if lease := bridge.primary[host.info.Binding.SessionID]; lease != nil && lease.tab != nil {
		tab := lease.tab
		bridge.mu.Unlock()
		if err := tab.ensureOpen(); err == nil {
			return tab, nil
		}
		bridge.mu.Lock()
		if bridge.primary[host.info.Binding.SessionID] == lease {
			delete(bridge.primary, host.info.Binding.SessionID)
			if lease.counted && host.used > 0 {
				host.used--
			}
		}
		bridge.mu.Unlock()
		bridge.mu.Lock()
		host = bridge.selectProfileHostLocked(false)
		if host == nil {
			bridge.mu.Unlock()
			return nil, ErrWebSurfaceHostUnavailable
		}
	}
	if host.used >= host.info.Host.MaxSurfaces {
		bridge.mu.Unlock()
		return nil, browser.ErrCapacity
	}
	surfaceID := desktopprotocol.SurfaceID(idgen.Must("surface", 8))
	tab := newRemoteWebSurfaceTab(surfaceID, host.info.Binding.SessionID, host.info.Host.Surface, bridge.caller)
	lease := &webSurfaceLease{
		snapshot:  browser.LeaseSnapshot{TabID: string(surfaceID), State: browser.LeaseActive, AcquiredAt: bridge.now().UTC(), LastActivity: bridge.now().UTC()},
		sessionID: host.info.Binding.SessionID,
		surfaceID: surfaceID,
		tab:       tab,
		counted:   true,
	}
	host.used++
	bridge.primary[lease.sessionID] = lease
	bridge.mu.Unlock()

	payload, err := marshalWebSurfacePayload(SurfaceCreateRequest{SurfaceID: surfaceID, Owner: AgentSurfaceOwnerLauncherPrimary})
	if err == nil {
		var response SurfaceCreateResponse
		var responsePayload json.RawMessage
		responsePayload, err = bridge.caller.call(ctx, lease.sessionID, SurfaceCreateCallback, payload)
		if err == nil {
			err = decodeWebSurfaceResponse(responsePayload, &response)
		}
		if err == nil && !response.Created {
			err = errors.New("desktop WebSurface host did not confirm primary surface creation")
		}
	}
	if err != nil {
		bridge.rollbackPrimary(lease, err)
		return nil, err
	}

	bridge.mu.Lock()
	current := bridge.primary[lease.sessionID]
	currentHost := bridge.hosts[lease.sessionID]
	if bridge.closed || current != lease || currentHost == nil {
		bridge.mu.Unlock()
		_ = tab.Close(context.Background())
		return nil, ErrWebSurfaceHostUnavailable
	}
	if bridge.associations != nil {
		if _, err := bridge.associations.AcquirePrimary(surfaceID); err != nil {
			delete(bridge.primary, lease.sessionID)
			if lease.counted && currentHost.used > 0 {
				currentHost.used--
			}
			lease.counted = false
			bridge.mu.Unlock()
			_ = tab.Close(context.Background())
			return nil, err
		}
		lease.associated = true
	}
	bridge.mu.Unlock()
	return tab, nil
}

func (bridge *WebSurfaceBridge) PrepareLogin(ctx context.Context) error {
	lease, host, err := bridge.primaryLease()
	if err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(ProfileLoginPrepareRequest{SurfaceID: lease.surfaceID, ProfileID: host.info.Host.ProfileID})
	if err != nil {
		return err
	}
	responsePayload, err := bridge.caller.call(ctx, lease.sessionID, ProfileLoginPrepareCallback, payload)
	if err != nil {
		return err
	}
	var response ProfileLoginPrepareResponse
	if err := decodeWebSurfaceResponse(responsePayload, &response); err != nil {
		return err
	}
	if !response.Prepared {
		return errors.New("desktop host did not prepare the ChatGPT login surface")
	}
	return nil
}

func (bridge *WebSurfaceBridge) VerifyLogin(ctx context.Context, authenticated bool) error {
	lease, host, err := bridge.primaryLease()
	if err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(ProfileLoginVerifyRequest{SurfaceID: lease.surfaceID, ProfileID: host.info.Host.ProfileID, Authenticated: authenticated})
	if err != nil {
		return err
	}
	responsePayload, err := bridge.caller.call(ctx, lease.sessionID, ProfileLoginVerifyCallback, payload)
	if err != nil {
		return err
	}
	var response ProfileLoginVerifyResponse
	if err := decodeWebSurfaceResponse(responsePayload, &response); err != nil {
		return err
	}
	if !response.Accepted {
		return errors.New("desktop host rejected ChatGPT profile verification")
	}
	bridge.mu.Lock()
	if current := bridge.hosts[lease.sessionID]; current != nil && current.info.Host.ProfileID == host.info.Host.ProfileID {
		current.info.Host.ProfileReady = authenticated
	}
	bridge.mu.Unlock()
	return nil
}

func (bridge *WebSurfaceBridge) Logout(ctx context.Context) error {
	if bridge == nil || bridge.caller == nil {
		return ErrWebSurfaceHostUnavailable
	}
	bridge.primaryMu.Lock()
	defer bridge.primaryMu.Unlock()
	bridge.mu.Lock()
	host := bridge.selectProfileHostLocked(false)
	if host == nil {
		bridge.mu.Unlock()
		return ErrWebSurfaceHostUnavailable
	}
	sessionID := host.info.Binding.SessionID
	profileID := host.info.Host.ProfileID
	lease := bridge.primary[sessionID]
	bridge.mu.Unlock()
	payload, err := marshalWebSurfacePayload(ProfileLogoutRequest{ProfileID: profileID})
	if err != nil {
		return err
	}
	responsePayload, err := bridge.caller.call(ctx, sessionID, ProfileLogoutCallback, payload)
	if err != nil {
		return err
	}
	var response ProfileLogoutResponse
	if err := decodeWebSurfaceResponse(responsePayload, &response); err != nil {
		return err
	}
	if !response.Cleared {
		return errors.New("desktop host did not clear the ChatGPT profile")
	}
	var (
		failedAgentTabs []*RemoteWebSurfaceTab
		failedSurfaces  []desktopprotocol.SurfaceID
	)
	bridge.mu.Lock()
	if current := bridge.hosts[sessionID]; current != nil && current.info.Host.ProfileID == profileID {
		current.info.Host.ProfileReady = false
	}
	for agentID, active := range bridge.leases {
		if active == nil || active.sessionID != sessionID {
			continue
		}
		delete(bridge.leases, agentID)
		if active.counted {
			if current := bridge.hosts[sessionID]; current != nil && current.used > 0 {
				current.used--
			}
			active.counted = false
		}
		active.snapshot.State = browser.LeaseFailed
		active.snapshot.TabID = ""
		active.snapshot.Failure = "desktop ChatGPT profile logged out"
		if active.associated {
			active.associated = false
			failedSurfaces = append(failedSurfaces, active.surfaceID)
		}
		if active.tab != nil {
			failedAgentTabs = append(failedAgentTabs, active.tab)
		}
	}
	if lease != nil && bridge.primary[sessionID] == lease {
		delete(bridge.primary, sessionID)
		if lease.counted {
			if current := bridge.hosts[sessionID]; current != nil && current.used > 0 {
				current.used--
			}
			lease.counted = false
		}
	}
	bridge.mu.Unlock()
	for _, tab := range failedAgentTabs {
		tab.fail(errors.New("desktop ChatGPT profile logged out"))
	}
	for _, surfaceID := range failedSurfaces {
		if bridge.associations != nil {
			_, _ = bridge.associations.Fail(surfaceID, "profile_logout")
		}
	}
	if lease != nil {
		if lease.tab != nil {
			_ = lease.tab.Close(ctx)
		}
		if lease.associated && bridge.associations != nil {
			_, _ = bridge.associations.Release(lease.surfaceID)
			lease.associated = false
		}
	}
	return nil
}

func (bridge *WebSurfaceBridge) primaryLease() (*webSurfaceLease, *webSurfaceHost, error) {
	if bridge == nil {
		return nil, nil, ErrWebSurfaceHostUnavailable
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	if bridge.closed {
		return nil, nil, ErrWebSurfaceHostUnavailable
	}
	host := bridge.selectProfileHostLocked(false)
	if host == nil {
		return nil, nil, ErrWebSurfaceHostUnavailable
	}
	lease := bridge.primary[host.info.Binding.SessionID]
	if lease == nil || lease.tab == nil {
		return nil, nil, errors.New("desktop ChatGPT primary surface is unavailable")
	}
	copyHost := *host
	return lease, &copyHost, nil
}

func (bridge *WebSurfaceBridge) rollbackPrimary(lease *webSurfaceLease, reason error) {
	if bridge == nil || lease == nil {
		return
	}
	bridge.mu.Lock()
	if bridge.primary[lease.sessionID] == lease {
		delete(bridge.primary, lease.sessionID)
		if host := bridge.hosts[lease.sessionID]; lease.counted && host != nil && host.used > 0 {
			host.used--
		}
		lease.counted = false
	}
	bridge.mu.Unlock()
	if lease.tab != nil {
		lease.tab.fail(reason)
	}
}

func (bridge *WebSurfaceBridge) Acquire(ctx context.Context, agentID string) (browser.LeaseSnapshot, error) {
	if bridge == nil || bridge.caller == nil || bridge.agents == nil {
		return browser.LeaseSnapshot{}, ErrWebSurfaceHostUnavailable
	}
	agentID = strings.TrimSpace(agentID)
	id, generation, err := managedagent.ParseAttemptResourceKey(agentID)
	if err != nil {
		return browser.LeaseSnapshot{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	agentSnapshot, err := bridge.agents.Get(ctx, managedagent.OperatorController(), id)
	if err != nil {
		return browser.LeaseSnapshot{}, err
	}
	if agentSnapshot.AttemptGeneration != generation ||
		(agentSnapshot.RecoveryState != managedagent.RecoveryNone &&
			agentSnapshot.RecoveryState != managedagent.RecoverySpawning) {
		return browser.LeaseSnapshot{}, managedagent.ErrClaimRejected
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
			AgentID: string(id), TabID: string(surfaceID), State: browser.LeaseActive,
			AcquiredAt: now, LastActivity: now,
		},
		sessionID: host.info.Binding.SessionID, surfaceID: surfaceID, tab: tab, counted: true,
	}
	host.used++
	bridge.leases[agentID] = lease
	bridge.resetLeaseTimerLocked(agentID, lease)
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

	// An old generation may have been fenced while the Desktop host was
	// creating its surface; reject the late result before association.
	latest, currentErr := bridge.agents.Get(ctx, managedagent.OperatorController(), id)
	if currentErr != nil || latest.AttemptGeneration != generation ||
		(latest.RecoveryState != managedagent.RecoveryNone &&
			latest.RecoveryState != managedagent.RecoverySpawning) {
		bridge.rollbackAcquire(agentID, lease, managedagent.ErrClaimRejected)
		_ = tab.Close(context.Background())
		return browser.LeaseSnapshot{}, managedagent.ErrClaimRejected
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

func (bridge *WebSurfaceBridge) AcquireEffortProbe(ctx context.Context) (browser.BrowserTab, func(context.Context) error, error) {
	if bridge == nil || bridge.caller == nil {
		return nil, nil, ErrWebSurfaceHostUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	key, err := idgen.New("probe", 8)
	if err != nil {
		return nil, nil, err
	}
	bridge.mu.Lock()
	if bridge.closed {
		bridge.mu.Unlock()
		return nil, nil, ErrWebSurfaceHostUnavailable
	}
	host := bridge.selectHostLocked()
	if host == nil {
		bridge.mu.Unlock()
		return nil, nil, browser.ErrCapacity
	}
	surfaceID := desktopprotocol.SurfaceID(idgen.Must("surface", 8))
	now := bridge.now().UTC()
	tab := newRemoteWebSurfaceTab(surfaceID, host.info.Binding.SessionID, host.info.Host.Surface, bridge.caller)
	lease := &webSurfaceLease{
		snapshot:  browser.LeaseSnapshot{AgentID: key, TabID: string(surfaceID), State: browser.LeaseActive, AcquiredAt: now, LastActivity: now},
		sessionID: host.info.Binding.SessionID, surfaceID: surfaceID, tab: tab, counted: true,
	}
	host.used++
	bridge.leases[key] = lease
	bridge.resetLeaseTimerLocked(key, lease)
	bridge.mu.Unlock()

	payload, err := marshalWebSurfacePayload(SurfaceCreateRequest{SurfaceID: surfaceID, Owner: AgentSurfaceOwnerEffortProbe})
	if err == nil {
		var responsePayload json.RawMessage
		responsePayload, err = bridge.caller.call(ctx, lease.sessionID, SurfaceCreateCallback, payload)
		if err == nil {
			var response SurfaceCreateResponse
			err = decodeWebSurfaceResponse(responsePayload, &response)
			if err == nil && !response.Created {
				err = errors.New("desktop WebSurface host did not create effort probe surface")
			}
		}
	}
	if err != nil {
		bridge.rollbackAcquire(key, lease, err)
		return nil, nil, err
	}
	bridge.mu.Lock()
	current, currentHost := bridge.leases[key], bridge.hosts[lease.sessionID]
	if bridge.closed || current != lease || currentHost == nil {
		bridge.mu.Unlock()
		_ = tab.Close(context.Background())
		return nil, nil, ErrWebSurfaceHostUnavailable
	}
	if bridge.associations != nil {
		if _, err := bridge.associations.AcquireEffortProbe(surfaceID); err != nil {
			bridge.mu.Unlock()
			bridge.rollbackAcquire(key, lease, err)
			_ = tab.Close(context.Background())
			return nil, nil, err
		}
		lease.associated = true
	}
	bridge.mu.Unlock()
	return tab, func(releaseCtx context.Context) error { return bridge.Release(releaseCtx, key) }, nil
}

func (bridge *WebSurfaceBridge) rollbackAcquire(agentID string, lease *webSurfaceLease, reason error) {
	if bridge == nil || lease == nil {
		return
	}
	bridge.mu.Lock()
	if bridge.leases[agentID] == lease {
		delete(bridge.leases, agentID)
		if lease.timer != nil {
			lease.timer.Stop()
			lease.timer = nil
		}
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
		if host != nil && host.info.Host.ProfileReady && host.info.Host.Surface.SupportsManagedChatGPT() && host.used < host.info.Host.MaxSurfaces {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	return bridge.hosts[ids[0]]
}

func (bridge *WebSurfaceBridge) selectProfileHostLocked(requireReady bool) *webSurfaceHost {
	ids := make([]desktopprotocol.SessionID, 0, len(bridge.hosts))
	for id, host := range bridge.hosts {
		if host == nil || !host.info.Host.Surface.SupportsManagedChatGPT() || (requireReady && !host.info.Host.ProfileReady) {
			continue
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return nil
	}
	sort.Slice(ids, func(i, j int) bool {
		left, right := bridge.hosts[ids[i]], bridge.hosts[ids[j]]
		leftPrimary := bridge.primary[ids[i]] != nil
		rightPrimary := bridge.primary[ids[j]] != nil
		if leftPrimary != rightPrimary {
			return leftPrimary
		}
		if left.info.Host.ProfileReady != right.info.Host.ProfileReady {
			return left.info.Host.ProfileReady
		}
		return ids[i] < ids[j]
	})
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
	bridge.resetLeaseTimerLocked(strings.TrimSpace(agentID), lease)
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
	if lease.timer != nil {
		lease.timer.Stop()
		lease.timer = nil
	}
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

func (bridge *WebSurfaceBridge) resetLeaseTimerLocked(agentID string, lease *webSurfaceLease) {
	if bridge == nil || lease == nil {
		return
	}
	if lease.timer != nil {
		lease.timer.Stop()
		lease.timer = nil
	}
	if bridge.idleTTL <= 0 {
		return
	}
	lease.timerGen++
	generation := lease.timerGen
	surfaceID := lease.surfaceID
	lease.timer = time.AfterFunc(bridge.idleTTL, func() {
		bridge.expireLease(agentID, surfaceID, generation)
	})
}

func (bridge *WebSurfaceBridge) expireLease(agentID string, surfaceID desktopprotocol.SurfaceID, generation uint64) {
	if bridge == nil {
		return
	}
	bridge.mu.Lock()
	lease := bridge.leases[agentID]
	if lease == nil || lease.surfaceID != surfaceID || lease.timerGen != generation || lease.snapshot.State != browser.LeaseActive {
		bridge.mu.Unlock()
		return
	}
	lease.timer = nil
	if host := bridge.hosts[lease.sessionID]; lease.counted && host != nil && host.used > 0 {
		host.used--
	}
	lease.counted = false
	lease.snapshot.State = browser.LeaseExpired
	lease.snapshot.Failure = boundedWebSurfaceReason("desktop WebSurface lease expired after inactivity")
	lease.snapshot.TabID = ""
	tab := lease.tab
	lease.tab = nil
	associated := lease.associated
	lease.associated = false
	bridge.mu.Unlock()

	if tab != nil {
		_ = tab.Close(context.Background())
	}
	if associated && bridge.associations != nil {
		_, _ = bridge.associations.Fail(surfaceID, "lease_expired")
	}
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

// PressKey forwards only ChatGPT composer control keys through the native
// WebView2 CDP input path; synthetic JavaScript KeyboardEvents do not activate
// ChatGPT's mention state machine.
func (tab *RemoteWebSurfaceTab) PressKey(ctx context.Context, key string) error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	if !tab.caps.Keyboard {
		return errors.New("desktop WebSurface host does not support native keyboard")
	}
	if key != "@" && key != " " && key != "\x1b" {
		return errors.New("desktop WebSurface keyboard key is not allowlisted")
	}
	if err := tab.ensureOpen(); err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(SurfaceKeyRequest{SurfaceID: tab.id, Key: key})
	if err != nil {
		return err
	}
	_, err = tab.caller.call(ctx, tab.sessionID, SurfaceKeyCallback, payload)
	return err
}

func (tab *RemoteWebSurfaceTab) InsertText(ctx context.Context, value string) error {
	if tab == nil {
		return ErrWebSurfaceClosed
	}
	if !tab.caps.Keyboard {
		return errors.New("desktop WebSurface host does not support native keyboard")
	}
	if value == "" {
		return nil
	}
	if !utf8.ValidString(value) || len(value) > 4096 {
		return errors.New("desktop WebSurface native text must be valid UTF-8 within 4096 bytes")
	}
	if err := tab.ensureOpen(); err != nil {
		return err
	}
	payload, err := marshalWebSurfacePayload(SurfaceInsertTextRequest{SurfaceID: tab.id, Text: value})
	if err != nil {
		return err
	}
	_, err = tab.caller.call(ctx, tab.sessionID, SurfaceInsertTextCallback, payload)
	return err
}

var _ browser.KeyboardInputTab = (*RemoteWebSurfaceTab)(nil)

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
