package desktopprotocol

import (
	"context"
	"fmt"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/idgen"
)

const (
	DefaultRequestTimeout   = 30 * time.Second
	DefaultHeartbeatTimeout = 45 * time.Second
	DefaultMaxPending       = 128
	DefaultMaxSessions      = 16
)

type Hello struct {
	SupportedVersions []int            `json:"supported_versions"`
	TargetID          TargetID         `json:"target_id"`
	Host              HostCapabilities `json:"host"`
}

func (hello Hello) Validate() error {
	if len(hello.SupportedVersions) == 0 {
		return validationError(ErrorUnsupportedVersion, "supported_versions", "at least one desktop protocol version is required")
	}
	if err := hello.TargetID.Validate(); err != nil {
		return validationError(ErrorInvalidRequest, "target_id", err.Error())
	}
	if err := hello.Host.Validate(); err != nil {
		return err
	}
	return nil
}

type RegistryOptions struct {
	RuntimeID        RuntimeID
	RunID            RunID
	TargetID         TargetID
	BootstrapTTL     time.Duration
	HandshakeTimeout time.Duration
	RequestTimeout   time.Duration
	HeartbeatTimeout time.Duration
	MaxPending       int
	MaxSessions      int
	Now              func() time.Time
}

type SessionInfo struct {
	Binding         SessionBinding   `json:"binding"`
	Host            HostCapabilities `json:"host"`
	ControlAttached bool             `json:"control_attached"`
	StreamAttached  bool             `json:"stream_attached"`
	PendingRequests int              `json:"pending_requests"`
	CreatedAt       time.Time        `json:"created_at"`
	LastSeenAt      time.Time        `json:"last_seen_at"`
}

type bootstrapRecord struct {
	hash      string
	expiresAt time.Time
}

type pendingRequest struct {
	cancel context.CancelFunc
}

type sessionRecord struct {
	binding         SessionBinding
	credentialHash  string
	host            HostCapabilities
	controlAttached bool
	streamAttached  bool
	pending         map[RequestID]pendingRequest
	createdAt       time.Time
	lastSeenAt      time.Time
}

type Registry struct {
	mu       sync.Mutex
	options  RegistryOptions
	tickets  map[string]bootstrapRecord
	sessions map[SessionID]*sessionRecord
	closed   bool
}

type RuntimeBinding struct {
	Version   int       `json:"version"`
	RuntimeID RuntimeID `json:"runtime_id"`
	RunID     RunID     `json:"run_id"`
	TargetID  TargetID  `json:"target_id"`
}

type BootstrapDelivery func(secret string, expiresAt time.Time) error
type SessionDelivery func(binding SessionBinding, credential string) error

func NewRegistry(options RegistryOptions) (*Registry, error) {
	if err := options.RuntimeID.Validate(); err != nil {
		return nil, err
	}
	if err := options.RunID.Validate(); err != nil {
		return nil, err
	}
	if err := options.TargetID.Validate(); err != nil {
		return nil, err
	}
	if options.BootstrapTTL <= 0 {
		options.BootstrapTTL = DefaultBootstrapTicketTTL
	}
	if options.HandshakeTimeout <= 0 {
		options.HandshakeTimeout = DefaultHandshakeTimeout
	}
	if options.RequestTimeout <= 0 {
		options.RequestTimeout = DefaultRequestTimeout
	}
	if options.HeartbeatTimeout <= 0 {
		options.HeartbeatTimeout = DefaultHeartbeatTimeout
	}
	if options.MaxPending <= 0 {
		options.MaxPending = DefaultMaxPending
	}
	if options.MaxSessions <= 0 {
		options.MaxSessions = DefaultMaxSessions
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	return &Registry{
		options:  options,
		tickets:  map[string]bootstrapRecord{},
		sessions: map[SessionID]*sessionRecord{},
	}, nil
}

func (registry *Registry) IssueBootstrap(deliver BootstrapDelivery) error {
	if registry == nil || deliver == nil {
		return validationError(ErrorInvalidRequest, "bootstrap", "bootstrap delivery is required")
	}
	now := registry.now()
	raw := auth.GenerateToken("desktop_bootstrap")
	hash := auth.HashToken(raw)
	expiresAt := now.Add(registry.options.BootstrapTTL)
	if _, err := NewBootstrapTicket(raw, expiresAt); err != nil {
		return err
	}

	registry.mu.Lock()
	if registry.closed {
		registry.mu.Unlock()
		return validationError(ErrorUnavailable, "bootstrap", "desktop session registry is closed")
	}
	registry.sweepTicketsLocked(now)
	registry.tickets[hash] = bootstrapRecord{hash: hash, expiresAt: expiresAt}
	registry.mu.Unlock()

	if err := deliver(raw, expiresAt); err != nil {
		registry.mu.Lock()
		delete(registry.tickets, hash)
		registry.mu.Unlock()
		return err
	}
	return nil
}

func (registry *Registry) Handshake(ctx context.Context, bootstrapSecret string, hello Hello, deliver SessionDelivery) (SessionInfo, error) {
	if registry == nil || deliver == nil {
		return SessionInfo{}, validationError(ErrorInvalidRequest, "handshake", "session delivery is required")
	}
	if err := hello.Validate(); err != nil {
		return SessionInfo{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, registry.options.HandshakeTimeout)
	defer cancel()
	select {
	case <-ctx.Done():
		return SessionInfo{}, validationError(ErrorTimeout, "handshake", "desktop handshake timed out")
	default:
	}

	now := registry.now()
	hash := auth.HashToken(bootstrapSecret)
	registry.mu.Lock()
	if registry.closed {
		registry.mu.Unlock()
		return SessionInfo{}, validationError(ErrorUnavailable, "handshake", "desktop session registry is closed")
	}
	registry.sweepTicketsLocked(now)
	// A busy Desktop can create more than MaxSessions over repeated
	// disconnects/rebuilds. Reclaim expired sessions at admission as well as
	// on the server's background sweep, so a stale registry cannot permanently
	// reject all new handshakes.
	registry.sweepSessionsLocked(now)
	record, ok := registry.tickets[hash]
	if !ok || !auth.VerifyToken(bootstrapSecret, record.hash) {
		registry.mu.Unlock()
		return SessionInfo{}, validationError(ErrorUnauthenticated, "bootstrap", "desktop bootstrap ticket is invalid or already used")
	}
	if !now.Before(record.expiresAt) {
		delete(registry.tickets, hash)
		registry.mu.Unlock()
		return SessionInfo{}, validationError(ErrorUnauthenticated, "bootstrap", "desktop bootstrap ticket has expired")
	}
	if hello.TargetID != registry.options.TargetID {
		registry.mu.Unlock()
		return SessionInfo{}, validationError(ErrorStaleSession, "target_id", "desktop target no longer matches the active runtime")
	}
	versionOK := false
	for _, version := range hello.SupportedVersions {
		if version == Version {
			versionOK = true
			break
		}
	}
	if !versionOK {
		registry.mu.Unlock()
		return SessionInfo{}, validationError(ErrorUnsupportedVersion, "supported_versions", fmt.Sprintf("desktop protocol version %d is not supported by the client", Version))
	}
	if len(registry.sessions) >= registry.options.MaxSessions {
		registry.mu.Unlock()
		return SessionInfo{}, validationError(ErrorUnavailable, "session_id", "desktop session limit reached")
	}
	delete(registry.tickets, hash)
	runtimeID := registry.options.RuntimeID
	runID := registry.options.RunID
	targetID := registry.options.TargetID
	registry.mu.Unlock()

	sessionID := SessionID(idgen.Must("dsk", 8))
	credential := auth.GenerateToken("desktop_session")
	if _, err := NewSessionCredential(credential); err != nil {
		return SessionInfo{}, err
	}
	binding := SessionBinding{
		Version:   Version,
		RuntimeID: runtimeID,
		RunID:     runID,
		TargetID:  targetID,
		SessionID: sessionID,
	}
	if err := binding.Validate(); err != nil {
		return SessionInfo{}, err
	}
	if err := deliver(binding, credential); err != nil {
		return SessionInfo{}, err
	}

	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.closed {
		return SessionInfo{}, validationError(ErrorUnavailable, "handshake", "desktop session registry is closed")
	}
	if registry.options.RuntimeID != runtimeID || registry.options.RunID != runID || registry.options.TargetID != targetID {
		return SessionInfo{}, validationError(ErrorStaleSession, "session_id", "runtime changed while desktop handshake was completing")
	}
	registry.sweepSessionsLocked(registry.now())
	if len(registry.sessions) >= registry.options.MaxSessions {
		return SessionInfo{}, validationError(ErrorUnavailable, "session_id", "desktop session limit reached")
	}
	if _, exists := registry.sessions[sessionID]; exists {
		return SessionInfo{}, validationError(ErrorConflict, "session_id", "desktop session id collision")
	}
	session := &sessionRecord{
		binding:        binding,
		credentialHash: auth.HashToken(credential),
		host:           hello.Host,
		pending:        map[RequestID]pendingRequest{},
		createdAt:      now,
		lastSeenAt:     now,
	}
	registry.sessions[sessionID] = session
	return sessionInfo(session), nil
}

func (registry *Registry) Authenticate(binding SessionBinding, credential string) (SessionInfo, error) {
	if registry == nil {
		return SessionInfo{}, validationError(ErrorUnavailable, "session_id", "desktop session registry is unavailable")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session, err := registry.authenticateLocked(binding, credential)
	if err != nil {
		return SessionInfo{}, err
	}
	session.lastSeenAt = registry.now()
	return sessionInfo(session), nil
}

func (registry *Registry) AttachChannel(binding SessionBinding, credential string, role ChannelRole) (*ChannelLease, error) {
	if registry == nil {
		return nil, validationError(ErrorUnavailable, "session_id", "desktop session registry is unavailable")
	}
	if !role.Valid() {
		return nil, validationError(ErrorInvalidRequest, "channel", "unknown desktop protocol channel")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session, err := registry.authenticateLocked(binding, credential)
	if err != nil {
		return nil, err
	}
	switch role {
	case ChannelControl:
		if session.controlAttached {
			return nil, validationError(ErrorConflict, "channel", "desktop control channel is already attached")
		}
		session.controlAttached = true
	case ChannelStream:
		if session.streamAttached {
			return nil, validationError(ErrorConflict, "channel", "desktop stream channel is already attached")
		}
		session.streamAttached = true
	}
	session.lastSeenAt = registry.now()
	return &ChannelLease{registry: registry, binding: binding, role: role}, nil
}

type ChannelLease struct {
	once     sync.Once
	registry *Registry
	binding  SessionBinding
	role     ChannelRole
}

func (lease *ChannelLease) Close() {
	if lease == nil {
		return
	}
	lease.once.Do(func() {
		if lease.registry != nil {
			lease.registry.detachChannel(lease.binding, lease.role)
		}
	})
}

func (registry *Registry) Heartbeat(binding SessionBinding, credential string, role ChannelRole) error {
	if registry == nil {
		return validationError(ErrorUnavailable, "session_id", "desktop session registry is unavailable")
	}
	if !role.Valid() {
		return validationError(ErrorInvalidRequest, "channel", "unknown desktop protocol channel")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session, err := registry.authenticateLocked(binding, credential)
	if err != nil {
		return err
	}
	if (role == ChannelControl && !session.controlAttached) || (role == ChannelStream && !session.streamAttached) {
		return validationError(ErrorConflict, "channel", "desktop channel is not attached")
	}
	session.lastSeenAt = registry.now()
	return nil
}

func (registry *Registry) BeginRequest(ctx context.Context, binding SessionBinding, credential string, requestID RequestID) (context.Context, func(), error) {
	return registry.BeginRequestWithTimeout(ctx, binding, credential, requestID, 0)
}

// BeginRequestWithTimeout keeps the regular request timeout unless the trusted
// caller explicitly specifies a longer deadline for an interactive operation.
// Authentication, pending-request limits, and disconnect cancellation remain
// identical to ordinary requests.
func (registry *Registry) BeginRequestWithTimeout(ctx context.Context, binding SessionBinding, credential string, requestID RequestID, requestTimeout time.Duration) (context.Context, func(), error) {
	if registry == nil {
		return nil, nil, validationError(ErrorUnavailable, "session_id", "desktop session registry is unavailable")
	}
	if err := requestID.Validate(); err != nil {
		return nil, nil, validationError(ErrorInvalidRequest, "request_id", err.Error())
	}
	if ctx == nil {
		ctx = context.Background()
	}
	registry.mu.Lock()
	session, err := registry.authenticateLocked(binding, credential)
	if err != nil {
		registry.mu.Unlock()
		return nil, nil, err
	}
	if !session.controlAttached {
		registry.mu.Unlock()
		return nil, nil, validationError(ErrorConflict, "channel", "desktop control channel is not attached")
	}
	if len(session.pending) >= registry.options.MaxPending {
		registry.mu.Unlock()
		return nil, nil, validationError(ErrorUnavailable, "request_id", "desktop pending request limit reached")
	}
	if _, exists := session.pending[requestID]; exists {
		registry.mu.Unlock()
		return nil, nil, validationError(ErrorConflict, "request_id", "desktop request is already pending")
	}
	if requestTimeout <= 0 {
		requestTimeout = registry.options.RequestTimeout
	}
	requestCtx, cancel := context.WithTimeout(ctx, requestTimeout)
	session.pending[requestID] = pendingRequest{cancel: cancel}
	session.lastSeenAt = registry.now()
	registry.mu.Unlock()

	var once sync.Once
	finish := func() {
		once.Do(func() {
			cancel()
			registry.finishRequest(binding.SessionID, requestID)
		})
	}
	go func() {
		<-requestCtx.Done()
		registry.finishRequest(binding.SessionID, requestID)
	}()
	return requestCtx, finish, nil
}

func (registry *Registry) CancelRequest(binding SessionBinding, credential string, requestID RequestID) error {
	if registry == nil {
		return validationError(ErrorUnavailable, "session_id", "desktop session registry is unavailable")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session, err := registry.authenticateLocked(binding, credential)
	if err != nil {
		return err
	}
	pending, ok := session.pending[requestID]
	if !ok {
		return validationError(ErrorInvalidRequest, "request_id", "desktop request is not pending")
	}
	delete(session.pending, requestID)
	pending.cancel()
	session.lastSeenAt = registry.now()
	return nil
}

func (registry *Registry) CloseSession(binding SessionBinding, credential string) error {
	if registry == nil {
		return validationError(ErrorUnavailable, "session_id", "desktop session registry is unavailable")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session, err := registry.authenticateLocked(binding, credential)
	if err != nil {
		return err
	}
	registry.cancelSessionLocked(session)
	delete(registry.sessions, binding.SessionID)
	return nil
}

func (registry *Registry) ReplaceRuntime(runtimeID RuntimeID, runID RunID, targetID TargetID) error {
	if registry == nil {
		return validationError(ErrorUnavailable, "runtime_id", "desktop session registry is unavailable")
	}
	if err := runtimeID.Validate(); err != nil {
		return err
	}
	if err := runID.Validate(); err != nil {
		return err
	}
	if err := targetID.Validate(); err != nil {
		return err
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.closed {
		return validationError(ErrorUnavailable, "runtime_id", "desktop session registry is closed")
	}
	if registry.options.RuntimeID == runtimeID && registry.options.RunID == runID && registry.options.TargetID == targetID {
		return nil
	}
	for id, session := range registry.sessions {
		registry.cancelSessionLocked(session)
		delete(registry.sessions, id)
	}
	clear(registry.tickets)
	registry.options.RuntimeID = runtimeID
	registry.options.RunID = runID
	registry.options.TargetID = targetID
	return nil
}

func (registry *Registry) Sweep(now time.Time) int {
	if registry == nil {
		return 0
	}
	now = now.UTC()
	registry.mu.Lock()
	defer registry.mu.Unlock()
	registry.sweepTicketsLocked(now)
	return registry.sweepSessionsLocked(now)
}

// sweepSessionsLocked evicts orphaned or disconnected session records.
// Caller must hold registry.mu. A live session remains eligible as long as
// either channel supplies heartbeats within the configured interval.
func (registry *Registry) sweepSessionsLocked(now time.Time) int {
	removed := 0
	for id, session := range registry.sessions {
		if now.Sub(session.lastSeenAt) <= registry.options.HeartbeatTimeout {
			continue
		}
		registry.cancelSessionLocked(session)
		delete(registry.sessions, id)
		removed++
	}
	return removed
}

func (registry *Registry) SessionCount() int {
	if registry == nil {
		return 0
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	return len(registry.sessions)
}

func (registry *Registry) RuntimeBinding() RuntimeBinding {
	if registry == nil {
		return RuntimeBinding{}
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	return RuntimeBinding{
		Version:   Version,
		RuntimeID: registry.options.RuntimeID,
		RunID:     registry.options.RunID,
		TargetID:  registry.options.TargetID,
	}
}

func (registry *Registry) Close() {
	if registry == nil {
		return
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.closed {
		return
	}
	registry.closed = true
	for id, session := range registry.sessions {
		registry.cancelSessionLocked(session)
		delete(registry.sessions, id)
	}
	clear(registry.tickets)
}

func (registry *Registry) authenticateLocked(binding SessionBinding, credential string) (*sessionRecord, error) {
	if registry.closed {
		return nil, validationError(ErrorUnavailable, "session_id", "desktop session registry is closed")
	}
	if err := binding.Validate(); err != nil {
		return nil, err
	}
	if binding.RuntimeID != registry.options.RuntimeID || binding.RunID != registry.options.RunID || binding.TargetID != registry.options.TargetID {
		return nil, validationError(ErrorStaleSession, "session_id", "desktop session belongs to a stale runtime")
	}
	session := registry.sessions[binding.SessionID]
	if session == nil || session.binding != binding || !auth.VerifyToken(credential, session.credentialHash) {
		return nil, validationError(ErrorUnauthenticated, "session_id", "desktop session authentication failed")
	}
	return session, nil
}

func (registry *Registry) detachChannel(binding SessionBinding, role ChannelRole) {
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session := registry.sessions[binding.SessionID]
	if session == nil || session.binding != binding {
		return
	}
	switch role {
	case ChannelControl:
		session.controlAttached = false
		for id, pending := range session.pending {
			delete(session.pending, id)
			pending.cancel()
		}
	case ChannelStream:
		session.streamAttached = false
	}
	// Either channel may drop transiently and reattach to its existing
	// authenticated session. Once BOTH have detached, no active desktop
	// transport remains to own the session: reclaim it immediately instead of
	// reserving one of the bounded slots until a backend restart.
	if !session.controlAttached && !session.streamAttached {
		registry.cancelSessionLocked(session)
		delete(registry.sessions, binding.SessionID)
		return
	}
	session.lastSeenAt = registry.now()
}

func (registry *Registry) finishRequest(sessionID SessionID, requestID RequestID) {
	registry.mu.Lock()
	defer registry.mu.Unlock()
	session := registry.sessions[sessionID]
	if session == nil {
		return
	}
	delete(session.pending, requestID)
}

func (registry *Registry) cancelSessionLocked(session *sessionRecord) {
	if session == nil {
		return
	}
	for id, pending := range session.pending {
		delete(session.pending, id)
		pending.cancel()
	}
	session.controlAttached = false
	session.streamAttached = false
}

func (registry *Registry) sweepTicketsLocked(now time.Time) {
	for hash, ticket := range registry.tickets {
		if !now.Before(ticket.expiresAt) {
			delete(registry.tickets, hash)
		}
	}
}

func (registry *Registry) now() time.Time {
	if registry == nil || registry.options.Now == nil {
		return time.Now().UTC()
	}
	return registry.options.Now().UTC()
}

func sessionInfo(session *sessionRecord) SessionInfo {
	if session == nil {
		return SessionInfo{}
	}
	return SessionInfo{
		Binding:         session.binding,
		Host:            session.host,
		ControlAttached: session.controlAttached,
		StreamAttached:  session.streamAttached,
		PendingRequests: len(session.pending),
		CreatedAt:       session.createdAt,
		LastSeenAt:      session.lastSeenAt,
	}
}
