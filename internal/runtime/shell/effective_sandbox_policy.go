package shell

import (
	"errors"
	"fmt"
	"strings"
)

type AgentSandboxMode string

const (
	AgentSandboxModeIsolated AgentSandboxMode = "sandbox"
	AgentSandboxModeHost     AgentSandboxMode = "host"
)

type AgentEnvironmentInheritance string

const (
	AgentEnvironmentInheritAll      AgentEnvironmentInheritance = "all"
	AgentEnvironmentInheritNone     AgentEnvironmentInheritance = "none"
	AgentEnvironmentInheritSelected AgentEnvironmentInheritance = "selected"
)

type AgentSandboxEnvironmentPolicy struct {
	Inherit     AgentEnvironmentInheritance
	Names       []string
	Set         map[string]string
	Unset       []string
	PathPrepend []string
	PathAppend  []string
}

type AgentSandboxPolicy struct {
	Mode        AgentSandboxMode
	Environment AgentSandboxEnvironmentPolicy
}

func (policy AgentSandboxPolicy) Effective() AgentSandboxPolicy {
	if policy.Mode == "" {
		policy.Mode = AgentSandboxModeIsolated
	}
	if policy.Environment.Inherit == "" {
		policy.Environment.Inherit = AgentEnvironmentInheritAll
	}
	return policy
}

func (policy AgentSandboxPolicy) Validate() error {
	policy = policy.Effective()
	if policy.Mode != AgentSandboxModeIsolated && policy.Mode != AgentSandboxModeHost {
		return fmt.Errorf("invalid agent execution mode %q", policy.Mode)
	}
	switch policy.Environment.Inherit {
	case AgentEnvironmentInheritAll, AgentEnvironmentInheritNone:
		if len(policy.Environment.Names) != 0 {
			return errors.New("selected environment names require selected inheritance mode")
		}
	case AgentEnvironmentInheritSelected:
		if len(policy.Environment.Names) == 0 {
			return errors.New("selected environment inheritance requires names")
		}
	default:
		return fmt.Errorf("invalid agent environment inheritance %q", policy.Environment.Inherit)
	}
	for _, name := range policy.Environment.Names {
		if err := validateAgentEnvironmentName(name); err != nil {
			return err
		}
	}
	for name := range policy.Environment.Set {
		if err := validateAgentEnvironmentName(name); err != nil {
			return err
		}
		if protectedAgentEnvironmentName(name) {
			return fmt.Errorf("reserved agent environment variable %q cannot be overridden", name)
		}
	}
	for _, name := range policy.Environment.Unset {
		if err := validateAgentEnvironmentName(name); err != nil {
			return err
		}
		if protectedAgentEnvironmentName(name) {
			return fmt.Errorf("reserved agent environment variable %q cannot be removed", name)
		}
	}
	return nil
}

func validateAgentEnvironmentName(name string) error {
	if name == "" || strings.IndexFunc(name, func(char rune) bool {
		return !((char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z') || char == '_' || (char >= '0' && char <= '9'))
	}) >= 0 || (name[0] >= '0' && name[0] <= '9') {
		return fmt.Errorf("invalid agent environment variable name %q", name)
	}
	return nil
}

func protectedAgentEnvironmentName(name string) bool {
	switch strings.ToUpper(name) {
	case "HOME", "CM_CONFIG_DIR", "CM_TOOL_CONTEXT", "CM_CONTROL_APPROVAL", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP":
		return true
	default:
		return false
	}
}
