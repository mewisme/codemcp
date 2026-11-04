package agent

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	ClaimEntropyBytes = 32
)

var (
	DefaultClaimTTL     = 2 * time.Minute
	ErrClaimRejected    = errors.New("managed agent claim rejected")
	ErrClaimOutstanding = errors.New("managed agent already has an outstanding claim")
	ErrSessionBound     = errors.New("MCP session is already bound to another managed agent")
)

// ClaimFailureCode is a token-free diagnostic for trusted tool-call activity.
// The public error remains deliberately generic: a caller without a valid
// bootstrap token must not be able to probe agent state through error text.
type ClaimFailureCode string

const (
	ClaimFailureMissingIdentity   ClaimFailureCode = "missing_identity"
	ClaimFailureInvalidArguments  ClaimFailureCode = "invalid_arguments"
	ClaimFailureMissingCredential ClaimFailureCode = "missing_credential"
	ClaimFailureAgentUnavailable  ClaimFailureCode = "agent_unavailable"
	ClaimFailureRecoveryPending   ClaimFailureCode = "recovery_pending"
	ClaimFailureClaimTimeout      ClaimFailureCode = "claim_timeout"
	ClaimFailureAlreadyClaimed    ClaimFailureCode = "already_claimed"
	ClaimFailureSessionReused     ClaimFailureCode = "session_reused"
	ClaimFailureSessionBound      ClaimFailureCode = "session_bound"
	ClaimFailureNoPendingClaim    ClaimFailureCode = "no_pending_claim"
	ClaimFailureExpiredToken      ClaimFailureCode = "expired_token"
	ClaimFailureGeneration        ClaimFailureCode = "generation_mismatch"
	ClaimFailureInvalidToken      ClaimFailureCode = "invalid_token"
)

type ClaimFailure struct {
	Code              ClaimFailureCode
	AttemptGeneration uint64
	cause             error
}

func (failure *ClaimFailure) Error() string { return failure.cause.Error() }
func (failure *ClaimFailure) Unwrap() error { return failure.cause }

// NewClaimFailure retains the existing public error while carrying structured
// evidence for trusted activity/audit observers. It never stores credentials.
func NewClaimFailure(code ClaimFailureCode, generation uint64) error {
	cause := ErrClaimRejected
	if code == ClaimFailureSessionBound {
		cause = ErrSessionBound
	}
	return &ClaimFailure{Code: code, AttemptGeneration: generation, cause: cause}
}

func ClaimFailureDetails(err error) (ClaimFailureCode, uint64, bool) {
	var failure *ClaimFailure
	if !errors.As(err, &failure) {
		return "", 0, false
	}
	return failure.Code, failure.AttemptGeneration, true
}

type ClaimCredential struct {
	token     string
	ExpiresAt time.Time
}

func (credential ClaimCredential) Token() string {
	return credential.token
}

func (ClaimCredential) String() string {
	return "<managed-agent-claim>"
}

func (ClaimCredential) GoString() string {
	return "agent.ClaimCredential{<redacted>}"
}

type ClaimBinding struct {
	AgentID           ID
	WorkspaceID       string
	Backend           BackendID
	AttemptGeneration uint64
	Active            bool
}

type claimState struct {
	digest     [sha256.Size]byte
	expiresAt  time.Time
	generation uint64
	issued     bool
}

type sessionClaimBinding struct {
	AgentID           ID
	WorkspaceID       string
	Backend           BackendID
	AttemptGeneration uint64
	Active            bool
}

func (manager *Manager) IssueClaim(id ID) (ClaimCredential, error) {
	if manager == nil {
		return ClaimCredential{}, errors.New("managed agent manager is unavailable")
	}
	if err := ValidateID(id); err != nil {
		return ClaimCredential{}, err
	}
	tokenBytes := make([]byte, ClaimEntropyBytes)
	if _, err := rand.Read(tokenBytes); err != nil {
		return ClaimCredential{}, fmt.Errorf("generate managed agent claim: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(tokenBytes)
	digest := sha256.Sum256([]byte(token))
	now := manager.now().UTC()
	expiresAt := now.Add(manager.claimTTL)

	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[id]
	if item == nil {
		return ClaimCredential{}, NewClaimFailure(ClaimFailureAgentUnavailable, 0)
	}
	if item.record.State.Terminal() {
		return ClaimCredential{}, NewClaimFailure(ClaimFailureAgentUnavailable, item.record.AttemptGeneration)
	}
	if item.record.RecoveryState != RecoveryNone && item.record.RecoveryState != RecoverySpawning {
		return ClaimCredential{}, NewClaimFailure(ClaimFailureRecoveryPending, item.record.AttemptGeneration)
	}
	if manager.unclaimedDeadlineReachedLocked(&item.record, now) {
		return ClaimCredential{}, NewClaimFailure(ClaimFailureClaimTimeout, item.record.AttemptGeneration)
	}
	if item.hasClaimedSession {
		return ClaimCredential{}, NewClaimFailure(ClaimFailureAlreadyClaimed, item.record.AttemptGeneration)
	}
	if item.claim.issued && now.Before(item.claim.expiresAt) {
		return ClaimCredential{}, ErrClaimOutstanding
	}
	item.claim = claimState{digest: digest, expiresAt: expiresAt, generation: item.record.AttemptGeneration, issued: true}
	return ClaimCredential{token: token, ExpiresAt: expiresAt}, nil
}

func (manager *Manager) ConsumeClaim(id ID, token, sessionID string) (ClaimBinding, error) {
	if manager == nil {
		return ClaimBinding{}, errors.New("managed agent manager is unavailable")
	}
	if err := ValidateID(id); err != nil {
		return ClaimBinding{}, err
	}
	token = strings.TrimSpace(token)
	sessionID = strings.TrimSpace(sessionID)
	if token == "" || sessionID == "" {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureMissingCredential, 0)
	}
	tokenDigest := sha256.Sum256([]byte(token))
	sessionDigest := sha256.Sum256([]byte(sessionID))
	now := manager.now().UTC()

	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[id]
	if item == nil {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureAgentUnavailable, 0)
	}
	if item.record.State.Terminal() {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureAgentUnavailable, item.record.AttemptGeneration)
	}
	if item.record.RecoveryState != RecoveryNone && item.record.RecoveryState != RecoverySpawning {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureRecoveryPending, item.record.AttemptGeneration)
	}
	if manager.unclaimedDeadlineReachedLocked(&item.record, now) {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureClaimTimeout, item.record.AttemptGeneration)
	}
	// A session can never be reused after a generation was fenced, including
	// for the same public AgentID. Inactive bindings are negative authority.
	if previous, ok := manager.claimedSessions[sessionDigest]; ok {
		if previous.AgentID == id && previous.AttemptGeneration == item.record.AttemptGeneration {
			return ClaimBinding{}, NewClaimFailure(ClaimFailureSessionReused, item.record.AttemptGeneration)
		}
		return ClaimBinding{}, NewClaimFailure(ClaimFailureSessionBound, item.record.AttemptGeneration)
	}
	if item.record.Owner.Kind == ControllerMCP && (hex.EncodeToString(sessionDigest[:]) == item.record.Owner.ID || sessionID == item.record.Owner.ID) {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureSessionBound, item.record.AttemptGeneration)
	}

	if !item.claim.issued {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureNoPendingClaim, item.record.AttemptGeneration)
	}
	if item.claim.generation != item.record.AttemptGeneration {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureGeneration, item.record.AttemptGeneration)
	}
	if !now.Before(item.claim.expiresAt) {
		item.claim = claimState{}
		return ClaimBinding{}, NewClaimFailure(ClaimFailureExpiredToken, item.record.AttemptGeneration)
	}
	stored := item.claim.digest
	if subtle.ConstantTimeCompare(stored[:], tokenDigest[:]) != 1 {
		return ClaimBinding{}, NewClaimFailure(ClaimFailureInvalidToken, item.record.AttemptGeneration)
	}

	binding := sessionClaimBinding{
		AgentID: id, WorkspaceID: item.record.WorkspaceID,
		Backend: item.record.Backend, AttemptGeneration: item.record.AttemptGeneration, Active: true,
	}
	item.claim = claimState{}
	item.claimedSession = sessionDigest
	item.hasClaimedSession = true
	item.unclaimedFinalAt = time.Time{}
	item.claimSessions[sessionDigest] = struct{}{}
	manager.claimedSessions[sessionDigest] = binding
	return ClaimBinding(binding), nil
}

func (manager *Manager) SessionBinding(sessionID string) (ClaimBinding, bool) {
	if manager == nil {
		return ClaimBinding{}, false
	}
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return ClaimBinding{}, false
	}
	key := sha256.Sum256([]byte(sessionID))
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	binding, ok := manager.claimedSessions[key]
	if !ok {
		return ClaimBinding{}, false
	}
	item := manager.entries[binding.AgentID]
	if item == nil || item.record.State.Terminal() ||
		item.record.AttemptGeneration != binding.AttemptGeneration ||
		item.record.RecoveryState != RecoveryNone ||
		!item.hasClaimedSession || item.claimedSession != key {
		binding.Active = false
	}
	return ClaimBinding(binding), true
}

// sessionBindingLocked must be called with Manager.mu held.
func (manager *Manager) sessionBindingLocked(sessionID string) (ClaimBinding, bool) {
	key := sha256.Sum256([]byte(strings.TrimSpace(sessionID)))
	binding, ok := manager.claimedSessions[key]
	if !ok || sessionID == "" {
		return ClaimBinding{}, false
	}
	item := manager.entries[binding.AgentID]
	if item == nil || item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone || item.record.AttemptGeneration != binding.AttemptGeneration || !item.hasClaimedSession || item.claimedSession != key {
		binding.Active = false
	}
	return ClaimBinding(binding), true
}

// BeginToolCall accounts only for a trusted claimed session. The returned
// generation must be supplied to FinishToolCall, preventing late responses
// from changing activity after a recovery fence.
func (manager *Manager) BeginToolCall(sessionID string) (ClaimBinding, bool) {
	if manager == nil || strings.TrimSpace(sessionID) == "" {
		return ClaimBinding{}, false
	}
	key := sha256.Sum256([]byte(strings.TrimSpace(sessionID)))
	manager.mu.Lock()
	defer manager.mu.Unlock()
	binding, ok := manager.claimedSessions[key]
	item := manager.entries[binding.AgentID]
	if !ok || !binding.Active || item == nil || item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone || item.record.AttemptGeneration != binding.AttemptGeneration || !item.hasClaimedSession || item.claimedSession != key {
		return ClaimBinding{}, false
	}
	item.record.InflightToolCalls++
	return ClaimBinding(binding), true
}

func (manager *Manager) FinishToolCall(binding ClaimBinding) {
	if manager == nil || !binding.Active {
		return
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[binding.AgentID]
	if item == nil || item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone || item.record.AttemptGeneration != binding.AttemptGeneration || item.record.InflightToolCalls <= 0 {
		return
	}
	item.record.InflightToolCalls--
	item.record.LastActivityAt = manager.now().UTC()
	item.changedLocked(manager.now())
}

func (manager *Manager) FinishClaimActivity(sessionID string) {
	if manager == nil || strings.TrimSpace(sessionID) == "" {
		return
	}
	key := sha256.Sum256([]byte(strings.TrimSpace(sessionID)))
	manager.mu.Lock()
	defer manager.mu.Unlock()
	binding, ok := manager.claimedSessions[key]
	item := manager.entries[binding.AgentID]
	if !ok || !binding.Active || item == nil || item.record.State.Terminal() || item.record.AttemptGeneration != binding.AttemptGeneration || !item.hasClaimedSession || item.claimedSession != key {
		return
	}
	now := manager.now().UTC()
	item.record.ClaimedAt = now
	item.record.LastActivityAt = now
	item.changedLocked(now)
}

func (manager *Manager) PurgeExpiredClaims() int {
	if manager == nil {
		return 0
	}
	now := manager.now().UTC()
	manager.mu.Lock()
	defer manager.mu.Unlock()
	removed := 0
	for _, item := range manager.entries {
		if !item.claim.issued || now.Before(item.claim.expiresAt) {
			continue
		}
		item.claim = claimState{}
		removed++
	}
	return removed
}

func (manager *Manager) RevokeAllClaimsAndBindings() {
	if manager == nil {
		return
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	for _, item := range manager.entries {
		item.claim = claimState{}
		item.hasClaimedSession = false
		item.claimedSession = [sha256.Size]byte{}
		clear(item.claimSessions)
	}
	clear(manager.claimedSessions)
}

func (manager *Manager) revokeClaimAndBindingLocked(item *entry) {
	if item == nil {
		return
	}
	item.claim = claimState{}
	if item.hasClaimedSession {
		if binding, ok := manager.claimedSessions[item.claimedSession]; ok {
			binding.Active = false
			manager.claimedSessions[item.claimedSession] = binding
		}
	}
}

func (manager *Manager) forgetClaimBindingLocked(item *entry) {
	if item == nil {
		return
	}
	for session := range item.claimSessions {
		delete(manager.claimedSessions, session)
	}
	clear(item.claimSessions)
	item.hasClaimedSession = false
	item.claimedSession = [sha256.Size]byte{}
	item.unclaimedFinalAt = time.Time{}
}

// advanceAttemptGenerationLocked is the sole generation transition authority.
// Caller MUST hold Manager.mu; expected prevents duplicate watchdog/refresh
// winners from forking two replacements. A later generation may claim only
// after the previous session has been atomically made inactive.
func (manager *Manager) advanceAttemptGenerationLocked(item *entry, expected uint64, reason string) (uint64, error) {
	if manager.closed || item == nil || manager.entries[item.record.ID] != item ||
		(item.record.State != StateWorking &&
			!(item.record.State == StateIdle && item.record.ClaimedAt.IsZero())) ||
		item.record.AttemptGeneration != expected || expected == 0 ||
		item.record.RecoveryState != RecoveryNone || item.record.InflightToolCalls != 0 {
		return 0, ErrClaimRejected
	}
	if expected >= uint64(manager.maxAttempts) {
		return 0, errors.New("managed agent retry budget exhausted")
	}
	manager.revokeClaimAndBindingLocked(item)
	item.hasClaimedSession = false
	item.claimedSession = [sha256.Size]byte{}
	item.unclaimedFinalAt = time.Time{}
	item.record.AttemptGeneration++
	item.record.Title = "" // New browser attempt may generate a different conversation title.
	// A provider can finish a browser turn without the child claiming at all.
	// Preserve the legacy idle projection until the deadline, then restore the
	// working lifecycle before scheduling its replacement generation.
	item.record.State = StateWorking
	item.record.ClaimedAt = time.Time{}
	item.record.LastActivityAt = time.Time{}
	item.record.AttemptStartedAt = time.Time{}
	item.record.ProviderActive = false
	item.record.ProviderObservedAt = time.Time{}
	item.record.ProviderProgressAt = time.Time{}
	item.record.InflightToolCalls = 0
	item.record.RecoveryState = RecoveryFencing
	item.record.RecoveryReason = BoundErrorText(reason)
	item.changedLocked(manager.now())
	return item.record.AttemptGeneration, nil
}
