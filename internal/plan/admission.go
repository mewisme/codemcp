package plan

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/oslock"
)

var ErrExecutionRecoveryRequired = errors.New("worktree execution lease is uncertain; explicit operator recovery is required")

type LeaseRecoveryAudit struct {
	Actor      string
	ApprovalID string
	Rationale  string
}

type leaseRecoveryRecord struct {
	At         time.Time `json:"at"`
	Event      string    `json:"event"`
	Workspace  string    `json:"workspace_id"`
	Worktree   string    `json:"worktree_id"`
	LeaseHash  string    `json:"lease_sha256"`
	Provenance string    `json:"provenance,omitempty"`
	Actor      string    `json:"actor,omitempty"`
	ApprovalID string    `json:"approval_id,omitempty"`
	Rationale  string    `json:"rationale,omitempty"`
}

type executionLease struct {
	session string
	token   string
	path    string
	guard   *oslock.Lock
}

var persistNewLeaseMarker = func(file *os.File, token string) error {
	_, writeErr := file.WriteString(token + "\n")
	if writeErr == nil {
		writeErr = file.Sync()
	}
	return errors.Join(writeErr, file.Close())
}

func cleanupNewLeaseMarker(path string, created os.FileInfo) error {
	current, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !os.SameFile(created, current) {
		return fmt.Errorf("%w: execution lease marker was replaced before cleanup", ErrExecutionBindingConflict)
	}
	return os.Remove(path)
}

func executionWorktreeKey(workspaceID, worktreeID string) string {
	if worktreeID == "" {
		worktreeID = MainWorktreeID
	}
	return workspaceID + "\x00" + worktreeID
}

func (m *ExecutionManager) acquireLeaseLocked(session string, binding ExecutionBinding, stateRoot string) (string, error) {
	key := executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID)
	if current, ok := m.leases[key]; ok {
		if current.session != session {
			return "", fmt.Errorf("%w: %w", ErrExecutionBindingConflict, ErrExecutionWorktreeBusy)
		}
		if err := verifyLeaseFile(current); err != nil {
			return "", err
		}
		return current.token, nil
	}
	for ownerKey, existing := range m.bindings {
		if existing.WorkspaceID == binding.WorkspaceID &&
			executionWorktreeKey(existing.WorkspaceID, existing.WorktreeID) == key &&
			ownerKey != executionBindingKey(session, binding.WorkspaceID, binding.WorktreeID) {
			return "", fmt.Errorf("%w: %w", ErrExecutionBindingConflict, ErrExecutionWorktreeBusy)
		}
	}
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		return "", err
	}
	token := hex.EncodeToString(tokenBytes)
	lease := executionLease{session: session, token: token}
	if stateRoot != "" {
		directory := filepath.Join(stateRoot, "plan-execution-leases")
		if err := os.Mkdir(directory, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return "", err
		}
		info, err := os.Lstat(directory)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: unsafe execution lease directory", ErrExecutionBindingConflict)
		}
		id := binding.WorktreeID
		if id == "" {
			id = MainWorktreeID
		}
		if err := ValidateWorktreeID(id); err != nil {
			return "", err
		}
		lease.path = filepath.Join(directory, id+".lease")
		guard, acquired, lockErr := oslock.TryAcquire(filepath.Join(directory, id+".owner.lock"), oslock.Exclusive)
		if lockErr != nil {
			return "", lockErr
		}
		if !acquired {
			return "", fmt.Errorf("%w: %w (another runtime holds the worktree execution lock)", ErrExecutionBindingConflict, ErrExecutionRecoveryRequired)
		}
		lease.guard = guard
		file, err := os.OpenFile(lease.path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if errors.Is(err, os.ErrExist) {
			_ = guard.Release()
			return "", fmt.Errorf("%w: %w", ErrExecutionBindingConflict, ErrExecutionRecoveryRequired)
		}
		if err != nil {
			_ = guard.Release()
			return "", err
		}
		created, statErr := file.Stat()
		if statErr != nil {
			closeErr := file.Close()
			_ = guard.Release()
			return "", errors.Join(statErr, closeErr)
		}
		if persistErr := persistNewLeaseMarker(file, token); persistErr != nil {
			cleanupErr := cleanupNewLeaseMarker(lease.path, created)
			return "", errors.Join(persistErr, cleanupErr, guard.Release())
		}
		if err := guard.ReplaceContent([]byte(leaseOwnerDigest(token))); err != nil {
			cleanupErr := cleanupNewLeaseMarker(lease.path, created)
			return "", errors.Join(err, cleanupErr, guard.Release())
		}
	}
	m.leases[key] = lease
	return token, nil
}

func (m *ExecutionManager) RecoverUncertainLease(stateRoot, workspaceID, worktreeID string, authorize func() error) error {
	if authorize == nil {
		return fmt.Errorf("%w: trusted operator confirmation is required", ErrExecutionBindingConflict)
	}
	return m.RecoverUncertainLeaseWithAudit(stateRoot, workspaceID, worktreeID, func() (LeaseRecoveryAudit, error) {
		return LeaseRecoveryAudit{}, authorize()
	})
}

func (m *ExecutionManager) RecoverUncertainLeaseWithAudit(stateRoot, workspaceID, worktreeID string, authorize func() (LeaseRecoveryAudit, error)) error {
	if m == nil || authorize == nil {
		return fmt.Errorf("%w: trusted operator confirmation is required", ErrExecutionBindingConflict)
	}
	if err := ValidateWorktreeID(worktreeID); err != nil {
		return err
	}
	if stateRoot == "" || workspaceID == "" {
		return ErrExecutionBindingConflict
	}
	m.mu.Lock()
	key := executionWorktreeKey(workspaceID, worktreeID)
	if _, ok := m.leases[key]; ok {
		m.mu.Unlock()
		return fmt.Errorf("%w: live owner cannot be recovered", ErrExecutionBindingConflict)
	}
	for _, binding := range m.bindings {
		if binding.WorkspaceID == workspaceID && executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID) == key {
			m.mu.Unlock()
			return fmt.Errorf("%w: live session still bound to worktree", ErrExecutionBindingConflict)
		}
	}
	m.mu.Unlock()
	directory := filepath.Join(stateRoot, "plan-execution-leases")
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: execution lease directory is not trusted", ErrExecutionBindingConflict)
	}
	lockPath := filepath.Join(directory, worktreeID+".owner.lock")
	lockInfo, err := os.Lstat(lockPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w: inspect trusted owner lock: %v", ErrExecutionBindingConflict, err)
	}
	if err == nil && (!lockInfo.Mode().IsRegular() || lockInfo.Mode()&os.ModeSymlink != 0) {
		return fmt.Errorf("%w: trusted owner lock is unavailable for this execution epoch", ErrExecutionBindingConflict)
	}
	var guard *oslock.Lock
	var acquired bool
	if lockInfo == nil {
		guard, acquired, err = oslock.TryAcquire(lockPath, oslock.Exclusive)
	} else {
		guard, acquired, err = oslock.TryAcquireExisting(lockPath, oslock.Exclusive)
	}
	if err != nil {
		return err
	}
	if !acquired {
		return fmt.Errorf("%w: another runtime holds the worktree execution lock", ErrExecutionBindingConflict)
	}
	defer guard.Release()
	path := filepath.Join(directory, worktreeID+".lease")
	info, token, err := inspectUncertainLeaseMarker(path)
	if err != nil {
		return err
	}
	same, err := guard.SameFile(lockPath)
	if err != nil || !same {
		return fmt.Errorf("%w: owner lock identity changed", ErrExecutionBindingConflict)
	}
	currentLock, err := os.Lstat(lockPath)
	if err != nil || !currentLock.Mode().IsRegular() || currentLock.Mode()&os.ModeSymlink != 0 ||
		(lockInfo != nil && !os.SameFile(lockInfo, currentLock)) {
		return fmt.Errorf("%w: trusted owner lock changed while acquiring recovery authority", ErrExecutionBindingConflict)
	}
	metadata, err := guard.ReadContent()
	if err != nil {
		return fmt.Errorf("%w: read lease owner provenance: %v", ErrExecutionBindingConflict, err)
	}
	provenance := "verified"
	if len(metadata) == 0 {
		provenance = "unattributed"
	} else if strings.TrimSpace(string(metadata)) != leaseOwnerDigest(token) {
		return fmt.Errorf("%w: lease owner provenance is missing or inconsistent", ErrExecutionBindingConflict)
	}
	audit, err := authorize()
	if err != nil {
		return fmt.Errorf("%w: operator recovery declined: %v", ErrExecutionBindingConflict, err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.leases[key]; exists || m.inflight[key] != 0 {
		return fmt.Errorf("%w: worktree ownership changed during operator authorization", ErrExecutionBindingConflict)
	}
	for _, binding := range m.bindings {
		if binding.WorkspaceID == workspaceID && executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID) == key {
			return fmt.Errorf("%w: worktree binding changed during operator authorization", ErrExecutionBindingConflict)
		}
	}
	current, currentToken, err := inspectUncertainLeaseMarker(path)
	if err != nil || current == nil || !os.SameFile(info, current) || currentToken != token {
		return fmt.Errorf("%w: execution lease changed during operator authorization", ErrExecutionBindingConflict)
	}
	if same, err := guard.SameFile(lockPath); err != nil || !same {
		return fmt.Errorf("%w: owner lock replaced during operator authorization", ErrExecutionBindingConflict)
	}
	currentLock, err = os.Lstat(lockPath)
	if err != nil || !currentLock.Mode().IsRegular() || currentLock.Mode()&os.ModeSymlink != 0 ||
		(lockInfo != nil && !os.SameFile(lockInfo, currentLock)) {
		return fmt.Errorf("%w: owner lock changed during operator authorization", ErrExecutionBindingConflict)
	}
	if currentMetadata, err := guard.ReadContent(); err != nil || !bytes.Equal(currentMetadata, metadata) {
		return fmt.Errorf("%w: owner provenance changed during operator authorization", ErrExecutionBindingConflict)
	}
	record := leaseRecoveryRecord{
		At: time.Now().UTC(), Workspace: workspaceID, Worktree: worktreeID,
		LeaseHash: leaseOwnerDigest(token), Provenance: provenance, Actor: audit.Actor, ApprovalID: audit.ApprovalID,
		Rationale: audit.Rationale, Event: "revocation_authorized",
	}
	if err := appendLeaseRecoveryRecord(directory, record); err != nil {
		return fmt.Errorf("%w: persist recovery audit before revocation: %v", ErrExecutionBindingConflict, err)
	}
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	revoked := filepath.Join(directory, ".revoked-"+hex.EncodeToString(nonce))
	if err := os.Rename(path, revoked); err != nil {
		return fmt.Errorf("%w: execution lease changed during recovery: %v", ErrExecutionBindingConflict, err)
	}
	renamed, statErr := os.Lstat(revoked)
	if statErr != nil || renamed == nil || !os.SameFile(info, renamed) {
		return fmt.Errorf("%w: execution lease changed during recovery rename", ErrExecutionBindingConflict)
	}
	if err := os.Remove(revoked); err != nil {
		return err
	}
	record.At = time.Now().UTC()
	record.Event = "lease_revoked"
	if err := appendLeaseRecoveryRecord(directory, record); err != nil {
		return fmt.Errorf("lease revoked but completion audit persistence failed: %w", err)
	}
	return nil
}

func appendLeaseRecoveryRecord(directory string, record leaseRecoveryRecord) error {
	path := filepath.Join(directory, "recovery-audit.jsonl")
	previous, err := os.Lstat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil && !previous.Mode().IsRegular() {
		return fmt.Errorf("%w: recovery audit journal is not a regular file", ErrExecutionBindingConflict)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	opened, statErr := file.Stat()
	if statErr != nil || !opened.Mode().IsRegular() || previous != nil && !os.SameFile(previous, opened) {
		return errors.Join(fmt.Errorf("%w: recovery audit journal changed", ErrExecutionBindingConflict), file.Close())
	}
	data, err := json.Marshal(record)
	if err != nil {
		return errors.Join(err, file.Close())
	}
	written, writeErr := file.Write(append(data, '\n'))
	if writeErr == nil && written != len(data)+1 {
		writeErr = io.ErrShortWrite
	}
	if writeErr == nil {
		writeErr = file.Sync()
	}
	return errors.Join(writeErr, file.Close())
}

func inspectUncertainLeaseMarker(path string) (os.FileInfo, string, error) {
	entry, err := os.Lstat(path)
	if err != nil || !entry.Mode().IsRegular() {
		return nil, "", fmt.Errorf("%w: canonical uncertain lease marker is unavailable", ErrExecutionBindingConflict)
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, "", fmt.Errorf("%w: open uncertain lease marker: %v", ErrExecutionBindingConflict, err)
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(entry, opened) {
		return nil, "", fmt.Errorf("%w: uncertain lease marker changed while opening", ErrExecutionBindingConflict)
	}
	data, err := io.ReadAll(io.LimitReader(file, 67))
	if err != nil {
		return nil, "", fmt.Errorf("%w: read uncertain lease marker: %v", ErrExecutionBindingConflict, err)
	}
	token := strings.TrimSuffix(string(data), "\n")
	decoded, err := hex.DecodeString(token)
	if err != nil || len(decoded) != 32 || hex.EncodeToString(decoded) != token {
		return nil, "", fmt.Errorf("%w: uncertain lease marker is malformed", ErrExecutionBindingConflict)
	}
	return opened, token, nil
}

func leaseOwnerDigest(token string) string {
	digest := sha256.Sum256([]byte(token))
	return hex.EncodeToString(digest[:])
}

func ExecutionLeaseMarkerPresent(stateRoot, worktreeID string) (bool, error) {
	if err := ValidateWorktreeID(worktreeID); err != nil {
		return false, err
	}
	directory := filepath.Join(stateRoot, "plan-execution-leases")
	info, err := os.Lstat(directory)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("%w: unsafe execution lease directory", ErrExecutionBindingConflict)
	}
	path := filepath.Join(directory, worktreeID+".lease")
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	if _, _, err := inspectUncertainLeaseMarker(path); err != nil {
		return false, err
	}
	return true, nil
}

func verifyLeaseFile(lease executionLease) error {
	if lease.path == "" {
		return nil
	}
	if lease.guard == nil {
		return fmt.Errorf("%w: execution lease owner lock is missing", ErrExecutionBindingConflict)
	}
	lockPath := strings.TrimSuffix(lease.path, ".lease") + ".owner.lock"
	if same, err := lease.guard.SameFile(lockPath); err != nil || !same {
		return fmt.Errorf("%w: execution lease owner lock was replaced", ErrExecutionBindingConflict)
	}
	content, err := lease.guard.ReadContent()
	if err != nil || strings.TrimSpace(string(content)) != leaseOwnerDigest(lease.token) {
		return fmt.Errorf("%w: execution lease owner identity changed", ErrExecutionBindingConflict)
	}
	data, err := os.ReadFile(lease.path)
	if err != nil || strings.TrimSpace(string(data)) != lease.token {
		return fmt.Errorf("%w: lost or changed worktree execution lease", ErrExecutionBindingConflict)
	}
	return nil
}

func (m *ExecutionManager) assertLeaseLocked(session, workspaceID, worktreeID string) error {
	if err := m.assertSessionActiveLocked(session); err != nil {
		return err
	}
	key := executionWorktreeKey(workspaceID, worktreeID)
	lease, ok := m.leases[key]
	if !ok || lease.session != session {
		return fmt.Errorf("%w: session does not own the worktree execution epoch", ErrExecutionBindingConflict)
	}
	return verifyLeaseFile(lease)
}

func (m *ExecutionManager) VerifiedPhaseClosureReceipt(session, workspaceID, worktreeID string) (string, error) {
	if m == nil {
		return "", ErrExecutionBindingConflict
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.assertLeaseLocked(session, workspaceID, worktreeID); err != nil {
		return "", err
	}
	binding, ok := m.bindings[executionBindingKey(session, workspaceID, worktreeID)]
	if !ok || !binding.Closed || binding.SchemaVersion != V2SchemaVersion {
		return "", fmt.Errorf("%w: phase has not been durably closed", ErrExecutionBindingConflict)
	}
	lease := m.leases[executionWorktreeKey(workspaceID, worktreeID)]
	signature := hmac.New(sha256.New, []byte(lease.token))
	signature.Write([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%s\x00%d\x00%s", workspaceID, worktreeID, binding.PlanName, binding.Phase.ID, binding.CompletedPhases, binding.BaselineContentID)))
	return "sha256:" + hex.EncodeToString(signature.Sum(nil)), nil
}

func (m *ExecutionManager) BeginMutation(session, workspaceID, worktreeID string) (func(), error) {
	return m.BeginScopedMutation(session, workspaceID, worktreeID, "")
}

func (m *ExecutionManager) BeginScopedMutation(session, workspaceID, worktreeID, stateRoot string) (func(), error) {
	if m == nil {
		return nil, ErrExecutionBindingConflict
	}
	m.mu.Lock()
	if err := m.assertSessionActiveLocked(session); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	key := executionWorktreeKey(workspaceID, worktreeID)
	if m.sealed[key] != "" {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: cooperative interruption sealed this worktree epoch", ErrExecutionBindingConflict)
	}
	lease, exists := m.leases[key]
	if !exists && stateRoot != "" {
		id := worktreeID
		if id == "" {
			id = MainWorktreeID
		}
		if err := ValidateWorktreeID(id); err != nil {
			m.mu.Unlock()
			return nil, err
		}
		marker := filepath.Join(stateRoot, "plan-execution-leases", id+".lease")
		if _, err := os.Lstat(marker); err == nil {
			m.mu.Unlock()
			return nil, fmt.Errorf("%w: %w", ErrExecutionBindingConflict, ErrExecutionRecoveryRequired)
		} else if !errors.Is(err, os.ErrNotExist) {
			m.mu.Unlock()
			return nil, err
		}
	}
	if !exists {
		m.inflight[key]++
		m.mu.Unlock()
		var once sync.Once
		return func() {
			once.Do(func() {
				m.mu.Lock()
				m.inflight[key]--
				if m.inflight[key] == 0 {
					delete(m.inflight, key)
				}
				m.retireEndedLeaseLocked(key)
				m.mu.Unlock()
			})
		}, nil
	}
	if lease.session != session {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: worktree is owned by another execution session", ErrExecutionBindingConflict)
	}
	if err := verifyLeaseFile(lease); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	m.inflight[key]++
	m.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			m.mu.Lock()
			m.inflight[key]--
			if m.inflight[key] == 0 {
				delete(m.inflight, key)
			}
			m.retireEndedLeaseLocked(key)
			m.mu.Unlock()
		})
	}, nil
}

func (m *ExecutionManager) BeginScopedSchedulingMutation(session, workspaceID, worktreeID, stateRoot, targetPlan string) (func(), error) {
	if m == nil {
		return nil, ErrExecutionBindingConflict
	}
	m.mu.Lock()
	if err := m.assertSessionActiveLocked(session); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	key := executionWorktreeKey(workspaceID, worktreeID)
	if m.sealed[key] != "" {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: cooperative interruption sealed this worktree epoch", ErrExecutionBindingConflict)
	}
	lease, exists := m.leases[key]
	if exists && m.ended[lease.session] {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: owning session has ended", ErrExecutionBindingConflict)
	}
	if !exists {
		m.mu.Unlock()
		return m.BeginScopedMutation(session, workspaceID, worktreeID, stateRoot)
	}
	binding, found := m.bindings[executionBindingKey(lease.session, workspaceID, worktreeID)]
	if !found || binding.PlanName == targetPlan {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: cannot mutate scheduling for the executing plan", ErrExecutionBindingConflict)
	}
	if err := verifyLeaseFile(lease); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	m.inflight[key]++
	m.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			m.mu.Lock()
			m.inflight[key]--
			if m.inflight[key] == 0 {
				delete(m.inflight, key)
			}
			m.retireEndedLeaseLocked(key)
			m.mu.Unlock()
		})
	}, nil
}

func (m *ExecutionManager) AssertTerminalReleaseReady(session, workspaceID, worktreeID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.assertLeaseLocked(session, workspaceID, worktreeID); err != nil {
		return err
	}
	if m.inflight[executionWorktreeKey(workspaceID, worktreeID)] != 0 {
		return fmt.Errorf("%w: phase mutation still in flight", ErrExecutionBindingConflict)
	}
	return nil
}

func (m *ExecutionManager) AssertMutationAdmission(session, workspaceID, worktreeID string) error {
	if m == nil {
		return ErrExecutionBindingConflict
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.assertSessionActiveLocked(session); err != nil {
		return err
	}
	lease, exists := m.leases[executionWorktreeKey(workspaceID, worktreeID)]
	if !exists {
		return nil
	}
	if lease.session != session {
		return fmt.Errorf("%w: worktree is owned by another execution session", ErrExecutionBindingConflict)
	}
	return verifyLeaseFile(lease)
}

func (m *ExecutionManager) AssertWorktreeLease(session, workspaceID, worktreeID string) error {
	if m == nil {
		return ErrExecutionBindingConflict
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.assertLeaseLocked(session, workspaceID, worktreeID)
}

func (m *ExecutionManager) releaseLeaseLocked(session, workspaceID, worktreeID string) bool {
	key := executionWorktreeKey(workspaceID, worktreeID)
	lease, ok := m.leases[key]
	if !ok || lease.session != session || verifyLeaseFile(lease) != nil || m.inflight[key] != 0 {
		return false
	}
	if lease.path != "" {
		if err := os.Remove(lease.path); err != nil {
			return false
		}
	}
	delete(m.leases, key)
	delete(m.sealed, key)
	if lease.guard != nil {
		_ = lease.guard.Release()
	}
	return true
}
