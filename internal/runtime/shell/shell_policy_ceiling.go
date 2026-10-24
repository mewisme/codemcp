package shell

import (
	"fmt"
	"strings"
)

func validateRuntimeWorkspaceCeiling(globalMode AgentSandboxMode, global *AgentSandboxEnvironmentPolicy, overrides map[string]ShellWorkspacePolicy) error {
	if globalMode == "" {
		globalMode = AgentSandboxModeIsolated
	}
	for workspaceID, policy := range overrides {
		if globalMode == AgentSandboxModeIsolated && policy.Mode == AgentSandboxModeHost {
			return fmt.Errorf("workspace %q cannot elevate isolated execution to host", workspaceID)
		}
		if policy.Environment == nil {
			continue
		}
		baseMode, baseNames := shellInheritedCeiling(global)
		requestedMode, requestedNames := shellInheritedCeiling(policy.Environment)
		if requestedMode == AgentEnvironmentInheritAll && baseMode != AgentEnvironmentInheritAll {
			return fmt.Errorf("workspace %q cannot expand host environment inheritance", workspaceID)
		}
		if requestedMode == AgentEnvironmentInheritSelected && baseMode != AgentEnvironmentInheritAll {
			for _, name := range requestedNames {
				if baseMode != AgentEnvironmentInheritSelected || !shellEnvironmentNameUnset(baseNames, name) || !shellGlobalHostReferenceAllowed(global, name) {
					return fmt.Errorf("workspace %q cannot inherit host variable %q", workspaceID, name)
				}
			}
		}
		if global != nil {
			for _, name := range global.Unset {
				if !shellEnvironmentNameUnset(policy.Environment.Unset, name) {
					return fmt.Errorf("workspace %q cannot restore globally removed host variable %q", workspaceID, name)
				}
			}
		}
		for name, template := range policy.Environment.Set {
			globalAssignment := false
			if global != nil {
				for assigned, value := range global.Set {
					if strings.EqualFold(name, assigned) {
						if name != assigned || value != template {
							return fmt.Errorf("workspace %q cannot replace a global environment assignment", workspaceID)
						}
						globalAssignment = true
					}
				}
			}
			if !globalAssignment {
				if err := validateRuntimeWorkspaceReferences(global, template); err != nil {
					return fmt.Errorf("workspace %q assignment %q: %w", workspaceID, name, err)
				}
			}
		}
		for _, path := range append(append([]string(nil), policy.Environment.PathPrepend...), policy.Environment.PathAppend...) {
			if err := validateRuntimeWorkspaceReferences(global, path); err != nil {
				return fmt.Errorf("workspace %q PATH entry: %w", workspaceID, err)
			}
		}
	}
	return nil
}

func shellInheritedCeiling(policy *AgentSandboxEnvironmentPolicy) (AgentEnvironmentInheritance, []string) {
	if policy == nil || policy.Inherit == "" {
		return AgentEnvironmentInheritSelected, agentDefaultInheritedEnvironment
	}
	return policy.Inherit, policy.Names
}

func validateRuntimeWorkspaceReferences(global *AgentSandboxEnvironmentPolicy, template string) error {
	for _, reference := range shellHostReferencePattern.FindAllString(template, -1) {
		name := reference[2 : len(reference)-1]
		if !shellGlobalHostReferenceAllowed(global, name) {
			return fmt.Errorf("host reference %q exceeds the global policy", name)
		}
	}
	return nil
}

func shellGlobalHostReferenceAllowed(global *AgentSandboxEnvironmentPolicy, name string) bool {
	if protectedShellEnvironment(name) || global == nil || global.Inherit == "" {
		return false
	}
	if shellEnvironmentNameUnset(global.Unset, name) {
		return false
	}
	if global.Inherit == AgentEnvironmentInheritAll {
		return true
	}
	return global.Inherit == AgentEnvironmentInheritSelected && shellEnvironmentNameUnset(global.Names, name)
}
