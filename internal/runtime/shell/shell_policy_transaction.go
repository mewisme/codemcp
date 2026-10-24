package shell

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
)

func (m *Manager) ApplyShellPolicySnapshot(mode AgentSandboxMode, environment *AgentSandboxEnvironmentPolicy, workspacePolicies map[string]ShellWorkspacePolicy, globalPath ...[]string) error {
	if m == nil {
		return errors.New("shell manager is unavailable")
	}
	if mode == "" {
		mode = AgentSandboxModeIsolated
	}
	if mode != AgentSandboxModeIsolated && mode != AgentSandboxModeHost {
		return errors.New("invalid managed shell execution mode")
	}
	if environment != nil {
		if err := environment.Validate(); err != nil {
			return err
		}
	}
	if len(workspacePolicies) > 0 && m.workspaces == nil {
		return errors.New("shell workspace manager is unavailable")
	}
	var path []string
	if len(globalPath) > 0 {
		var err error
		path, err = validatedGlobalShellPath(globalPath[0])
		if err != nil {
			return err
		}
	}
	next := make(map[string]ShellWorkspacePolicy, len(workspacePolicies))
	for workspaceID, raw := range workspacePolicies {
		if !canonicalShellWorkspaceID(workspaceID) {
			return fmt.Errorf("invalid canonical shell workspace ID %q", workspaceID)
		}
		if raw.Mode != "" && raw.Mode != AgentSandboxModeIsolated && raw.Mode != AgentSandboxModeHost {
			return fmt.Errorf("invalid shell execution mode for workspace %q", workspaceID)
		}
		if mode == AgentSandboxModeIsolated && raw.Mode == AgentSandboxModeHost {
			return fmt.Errorf("workspace %q cannot elevate isolated execution to host", workspaceID)
		}
		if raw.Environment != nil {
			if err := raw.Environment.Validate(); err != nil {
				return fmt.Errorf("invalid shell environment for workspace %q: %w", workspaceID, err)
			}
		}
		for _, path := range raw.Path {
			if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) || strings.TrimSpace(path) == "" {
				return fmt.Errorf("invalid shell PATH entry for workspace %q", workspaceID)
			}
		}
		if _, duplicate := next[workspaceID]; duplicate {
			return fmt.Errorf("duplicate shell policy for workspace %q", workspaceID)
		}
		next[workspaceID] = cloneShellWorkspacePolicy(raw)
	}
	resolvedEnvironment := cloneAgentEnvironmentPolicy(environment)
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(globalPath) > 0 {
		if err := m.validateShellPathTransitionLocked(path); err != nil {
			return err
		}
	}
	baseline := m.globalShellPath
	if len(globalPath) > 0 {
		baseline = path
	}
	if err := validateRuntimeWorkspacePaths(baseline, next); err != nil {
		return err
	}
	if err := validateRuntimeWorkspaceCeiling(mode, resolvedEnvironment, next); err != nil {
		return err
	}
	if err := m.validatePolicyTransitionLocked(next, mode, resolvedEnvironment); err != nil {
		return err
	}
	m.executionMode = mode
	m.environmentPolicy = resolvedEnvironment
	m.workspacePolicies = next
	if len(globalPath) > 0 {
		m.globalShellPath = path
		m.globalPathSet = true
	}
	return nil
}

func validatedGlobalShellPath(values []string) ([]string, error) {
	result := append([]string{}, values...)
	for _, entry := range result {
		if !filepath.IsAbs(entry) || strings.ContainsRune(entry, 0) || strings.TrimSpace(entry) == "" {
			return nil, errors.New("invalid global shell PATH entry")
		}
	}
	return result, nil
}

func (m *Manager) validateShellPathTransitionLocked(path []string) error {
	if m.globalPathSet && shellPathEqual(m.globalShellPath, path) {
		return nil
	}
	for _, claim := range m.nativeRoots {
		if claim != nil {
			return errors.New("cannot change shell PATH while a protected native worker is claimed")
		}
	}
	for _, work := range m.foreground {
		if work != nil && work.active > 0 {
			return errors.New("cannot change shell PATH while a managed foreground command is active")
		}
	}
	for _, work := range m.background {
		if work != nil && work.active > 0 {
			return errors.New("cannot change shell PATH while a managed background command is active")
		}
	}
	return nil
}

func (m *Manager) SetGlobalShellPath(paths []string) error {
	if m == nil {
		return errors.New("shell manager is unavailable")
	}
	path, err := validatedGlobalShellPath(paths)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.validateShellPathTransitionLocked(path); err != nil {
		return err
	}
	if err := validateRuntimeWorkspacePaths(path, m.workspacePolicies); err != nil {
		return err
	}
	m.globalShellPath = path
	m.globalPathSet = true
	return nil
}

func shellPathEqual(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}
	return true
}

func validateRuntimeWorkspacePaths(globalPath []string, overrides map[string]ShellWorkspacePolicy) error {
	for workspaceID, policy := range overrides {
		if policy.Path == nil || len(globalPath) == 0 {
			continue
		}
		if len(policy.Path) < len(globalPath) || !shellPathEqual(policy.Path[len(policy.Path)-len(globalPath):], globalPath) {
			return fmt.Errorf("workspace %q cannot remove or reorder the global shell PATH baseline", workspaceID)
		}
	}
	return nil
}
