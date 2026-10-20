package plan

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

var ErrExecutionRecoveryRequired = errors.New("worktree execution lease is uncertain after restart; explicit operator recovery is required")

type executionLease struct {
	session string
	token   string
	path    string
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
			return "", fmt.Errorf("%w: another session owns this worktree", ErrExecutionBindingConflict)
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
			return "", fmt.Errorf("%w: another bound session owns this worktree", ErrExecutionBindingConflict)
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
		file, err := os.OpenFile(lease.path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if errors.Is(err, os.ErrExist) {
			return "", fmt.Errorf("%w: %w", ErrExecutionBindingConflict, ErrExecutionRecoveryRequired)
		}
		if err != nil {
			return "", err
		}
		created, statErr := file.Stat()
		if statErr != nil {
			closeErr := file.Close()
			return "", errors.Join(statErr, closeErr)
		}
		if persistErr := persistNewLeaseMarker(file, token); persistErr != nil {
			return "", errors.Join(persistErr, cleanupNewLeaseMarker(lease.path, created))
		}
	}
	m.leases[key] = lease
	return token, nil
}

func (m *ExecutionManager) RecoverUncertainLease(stateRoot, workspaceID, worktreeID string, authorize func() error) error {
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
	defer m.mu.Unlock()
	key := executionWorktreeKey(workspaceID, worktreeID)
	if _, ok := m.leases[key]; ok {
		return fmt.Errorf("%w: live owner cannot be recovered", ErrExecutionBindingConflict)
	}
	for _, binding := range m.bindings {
		if binding.WorkspaceID == workspaceID && executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID) == key {
			return fmt.Errorf("%w: live session still bound to worktree", ErrExecutionBindingConflict)
		}
	}
	directory := filepath.Join(stateRoot, "plan-execution-leases")
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: execution lease directory is not trusted", ErrExecutionBindingConflict)
	}
	path := filepath.Join(directory, worktreeID+".lease")
	info, token, err := inspectUncertainLeaseMarker(path)
	if err != nil {
		return err
	}
	if err := authorize(); err != nil {
		return fmt.Errorf("%w: operator recovery declined: %v", ErrExecutionBindingConflict, err)
	}
	current, currentToken, err := inspectUncertainLeaseMarker(path)
	if err != nil || !os.SameFile(info, current) || currentToken != token {
		return fmt.Errorf("%w: execution lease changed during operator authorization", ErrExecutionBindingConflict)
	}
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	revoked := filepath.Join(directory, ".revoked-"+hex.EncodeToString(nonce))
	if err := os.Rename(path, revoked); err != nil {
		return fmt.Errorf("%w: execution lease changed during recovery: %v", ErrExecutionBindingConflict, err)
	}
	if err := os.Remove(revoked); err != nil {
		return err
	}
	return nil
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

func verifyLeaseFile(lease executionLease) error {
	if lease.path == "" {
		return nil
	}
	data, err := os.ReadFile(lease.path)
	if err != nil || strings.TrimSpace(string(data)) != lease.token {
		return fmt.Errorf("%w: lost or changed worktree execution lease", ErrExecutionBindingConflict)
	}
	return nil
}

func (m *ExecutionManager) assertLeaseLocked(session, workspaceID, worktreeID string) error {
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
			m.mu.Unlock()
		})
	}, nil
}

func (m *ExecutionManager) BeginScopedSchedulingMutation(session, workspaceID, worktreeID, stateRoot, targetPlan string) (func(), error) {
	if m == nil {
		return nil, ErrExecutionBindingConflict
	}
	m.mu.Lock()
	key := executionWorktreeKey(workspaceID, worktreeID)
	if m.sealed[key] != "" {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: cooperative interruption sealed this worktree epoch", ErrExecutionBindingConflict)
	}
	lease, exists := m.leases[key]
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
	return true
}
