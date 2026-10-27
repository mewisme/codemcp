package shell

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
)

type ShellWorkspacePolicy struct {
	Mode        AgentSandboxMode
	Environment *AgentSandboxEnvironmentPolicy
	Path        []string
}

func cloneAgentEnvironmentPolicy(policy *AgentSandboxEnvironmentPolicy) *AgentSandboxEnvironmentPolicy {
	if policy == nil {
		return nil
	}
	copy := *policy
	copy.Names = append([]string(nil), policy.Names...)
	copy.Unset = append([]string(nil), policy.Unset...)
	copy.PathPrepend = append([]string(nil), policy.PathPrepend...)
	copy.PathAppend = append([]string(nil), policy.PathAppend...)
	if policy.Set != nil {
		copy.Set = make(map[string]string, len(policy.Set))
		for key, value := range policy.Set {
			copy.Set[key] = value
		}
	}
	return &copy
}

func cloneShellWorkspacePolicy(policy ShellWorkspacePolicy) ShellWorkspacePolicy {
	policy.Environment = cloneAgentEnvironmentPolicy(policy.Environment)
	if policy.Path != nil {
		policy.Path = append([]string{}, policy.Path...)
	}
	return policy
}

func (m *Manager) effectiveWorkspacePolicyLocked(workspaceID string, overrides map[string]ShellWorkspacePolicy, mode AgentSandboxMode, environment *AgentSandboxEnvironmentPolicy) ShellWorkspacePolicy {
	if mode == "" {
		mode = AgentSandboxModeIsolated
	}
	effective := ShellWorkspacePolicy{Mode: mode, Environment: environment}
	if m.globalPathSet {
		effective.Path = m.globalShellPath
	}
	if configured, ok := overrides[workspaceID]; ok {
		if configured.Mode != "" {
			effective.Mode = configured.Mode
		}
		if configured.Environment != nil {
			effective.Environment = configured.Environment
		}
		if configured.Path != nil {
			effective.Path = configured.Path
		}
	}
	return effective
}

func (m *Manager) workspacePolicySnapshot(workspaceID string) ShellWorkspacePolicy {
	m.mu.Lock()
	effective := m.effectiveWorkspacePolicyLocked(workspaceID, m.workspacePolicies, m.executionMode, m.environmentPolicy)
	effective = cloneShellWorkspacePolicy(effective)
	m.mu.Unlock()
	return effective
}

func (m *Manager) WorkspacePolicy(workspaceID string) (ShellWorkspacePolicy, error) {
	if m == nil || m.workspaces == nil {
		return ShellWorkspacePolicy{}, errors.New("shell workspace manager is unavailable")
	}
	item, err := m.workspaces.Get(workspaceID)
	if err != nil {
		return ShellWorkspacePolicy{}, err
	}
	policy := m.workspacePolicySnapshot(item.ID)
	if policy.Path == nil {
		policy.Path = m.workspaces.ShellPath()
	}
	return policy, nil
}

func (m *Manager) WorkspaceExecutionMode(workspaceID string) (AgentSandboxMode, error) {
	policy, err := m.WorkspacePolicy(workspaceID)
	if err != nil {
		return "", err
	}
	return policy.Mode, nil
}

func (m *Manager) validatePolicyTransitionLocked(next map[string]ShellWorkspacePolicy, mode AgentSandboxMode, environment *AgentSandboxEnvironmentPolicy) error {
	changed := func(workspaceID string) bool {
		before := m.effectiveWorkspacePolicyLocked(workspaceID, m.workspacePolicies, m.executionMode, m.environmentPolicy)
		after := m.effectiveWorkspacePolicyLocked(workspaceID, next, mode, environment)
		return !reflect.DeepEqual(before, after)
	}
	for _, claim := range m.nativeRoots {
		if claim != nil && (claim.scope.WorkspaceID == "" || changed(claim.scope.WorkspaceID)) {
			return errors.New("cannot change managed shell policy while protected native workers are claimed")
		}
	}
	for _, work := range m.foreground {
		if work != nil && work.active > 0 && (work.workspaceID == "" || changed(work.workspaceID)) {
			return errors.New("cannot change managed shell policy while a foreground agent command is active")
		}
	}
	for _, work := range m.background {
		if work != nil && work.active > 0 && (work.workspaceID == "" || changed(work.workspaceID)) {
			return errors.New("cannot change managed shell policy while a managed background process is active")
		}
	}
	return nil
}

func (m *Manager) SetWorkspacePolicies(policies map[string]ShellWorkspacePolicy) error {
	if m == nil {
		return errors.New("shell manager is unavailable")
	}
	if len(policies) > 0 && m.workspaces == nil {
		return errors.New("shell workspace manager is unavailable")
	}
	next := make(map[string]ShellWorkspacePolicy, len(policies))
	for workspaceID, supplied := range policies {
		if !canonicalShellWorkspaceID(workspaceID) {
			return fmt.Errorf("invalid canonical shell workspace ID %q", workspaceID)
		}
		if _, exists := next[workspaceID]; exists {
			return fmt.Errorf("duplicate shell workspace policy for %q", workspaceID)
		}
		if supplied.Mode != "" && supplied.Mode != AgentSandboxModeHost && supplied.Mode != AgentSandboxModeIsolated {
			return fmt.Errorf("invalid shell execution mode for workspace %q: %q", workspaceID, supplied.Mode)
		}
		if supplied.Environment != nil {
			if err := supplied.Environment.Validate(); err != nil {
				return fmt.Errorf("invalid shell environment for workspace %q: %w", workspaceID, err)
			}
		}
		for _, path := range supplied.Path {
			if strings.TrimSpace(path) == "" || !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
				return fmt.Errorf("invalid shell PATH entry for workspace %q: %q", workspaceID, path)
			}
		}
		next[workspaceID] = cloneShellWorkspacePolicy(supplied)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := validateRuntimeWorkspacePaths(m.globalShellPath, next); err != nil {
		return err
	}
	if err := validateRuntimeWorkspaceCeiling(m.executionMode, m.environmentPolicy, next); err != nil {
		return err
	}
	if err := m.validatePolicyTransitionLocked(next, m.executionMode, m.environmentPolicy); err != nil {
		return err
	}
	m.workspacePolicies = next
	return nil
}

func (m *Manager) SetEnvironmentPolicy(policy *AgentSandboxEnvironmentPolicy) error {
	if m == nil {
		return errors.New("shell manager is unavailable")
	}
	if policy != nil {
		if err := policy.Validate(); err != nil {
			return err
		}
	}
	next := cloneAgentEnvironmentPolicy(policy)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.validatePolicyTransitionLocked(nil, m.executionMode, next); err != nil {
		return err
	}
	m.environmentPolicy = next
	m.workspacePolicies = nil
	return nil
}

func (m *Manager) SetAgentExecutionMode(mode AgentSandboxMode) error {
	if m == nil {
		return errors.New("shell manager is unavailable")
	}
	if mode == "" {
		mode = AgentSandboxModeIsolated
	}
	if mode != AgentSandboxModeHost && mode != AgentSandboxModeIsolated {
		return errors.New("invalid managed shell execution mode")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := validateRuntimeWorkspaceCeiling(mode, m.environmentPolicy, m.workspacePolicies); err != nil {
		return err
	}
	if err := m.validatePolicyTransitionLocked(m.workspacePolicies, mode, m.environmentPolicy); err != nil {
		return err
	}
	m.executionMode = mode
	return nil
}

func (m *Manager) AgentExecutionMode() AgentSandboxMode {
	if m == nil {
		return AgentSandboxModeIsolated
	}
	return m.workspacePolicySnapshot("").Mode
}

func (m *Manager) environmentForCommand(ctx context.Context, shellPath []string) (shellExecutionEnvironment, error) {
	if m == nil {
		return shellExecutionEnvironment{}, errors.New("shell manager is unavailable")
	}
	return m.workspacePolicySnapshot("").environmentForCommand(ctx, shellPath)
}

func (policy ShellWorkspacePolicy) environmentForCommand(ctx context.Context, shellPath []string) (shellExecutionEnvironment, error) {
	if policy.Environment == nil {
		return shellEnvironmentForExecution(ctx, shellPath)
	}
	return shellEnvironmentForExecutionWithPolicy(ctx, shellPath, *policy.Environment)
}
