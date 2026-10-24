package shell

import (
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strings"
)

var shellHostReferencePattern = regexp.MustCompile(`\$\{[A-Za-z_][A-Za-z0-9_]*\}`)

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
	policy.Environment = policy.Environment.Effective()
	return policy
}

func (policy AgentSandboxPolicy) Validate() error {
	policy = policy.Effective()
	if policy.Mode != AgentSandboxModeIsolated && policy.Mode != AgentSandboxModeHost {
		return fmt.Errorf("invalid agent execution mode %q", policy.Mode)
	}
	return policy.Environment.Validate()
}

func (policy AgentSandboxEnvironmentPolicy) Effective() AgentSandboxEnvironmentPolicy {
	if policy.Inherit == "" {
		policy.Inherit = AgentEnvironmentInheritAll
	}
	return policy
}

func (policy AgentSandboxEnvironmentPolicy) Validate() error {
	policy = policy.Effective()
	switch policy.Inherit {
	case AgentEnvironmentInheritAll, AgentEnvironmentInheritNone:
		if len(policy.Names) != 0 {
			return errors.New("selected environment names require selected inheritance mode")
		}
	case AgentEnvironmentInheritSelected:
		if len(policy.Names) == 0 {
			return errors.New("selected environment inheritance requires names")
		}
	default:
		return fmt.Errorf("invalid agent environment inheritance %q", policy.Inherit)
	}
	for _, name := range policy.Names {
		if err := validateAgentEnvironmentName(name); err != nil {
			return err
		}
	}
	seen := make(map[string]bool, len(policy.Set))
	for name, value := range policy.Set {
		if err := validateAgentEnvironmentName(name); err != nil {
			return err
		}
		if protectedAgentEnvironmentName(name) {
			return fmt.Errorf("reserved agent environment variable %q cannot be overridden", name)
		}
		key := normalizeShellEnvironmentName(name, runtime.GOOS == "windows")
		if seen[key] {
			return fmt.Errorf("duplicate agent environment variable %q", name)
		}
		seen[key] = true
		if err := validateShellEnvironmentValue(value); err != nil {
			return fmt.Errorf("invalid value for agent environment %q: %w", name, err)
		}
	}
	for _, name := range policy.Unset {
		if err := validateAgentEnvironmentName(name); err != nil {
			return err
		}
		if protectedAgentEnvironmentName(name) {
			return fmt.Errorf("reserved agent environment variable %q cannot be removed", name)
		}
	}
	for _, path := range append(append([]string{}, policy.PathPrepend...), policy.PathAppend...) {
		if err := validateShellEnvironmentValue(path); err != nil {
			return fmt.Errorf("invalid PATH operation: %w", err)
		}
	}
	return nil
}

func validateShellEnvironmentValue(value string) error {
	if strings.ContainsRune(value, 0) {
		return errors.New("NUL byte in environment value")
	}
	for _, reference := range shellHostReferencePattern.FindAllString(value, -1) {
		name := reference[2 : len(reference)-1]
		if protectedShellEnvironment(name) {
			return fmt.Errorf("reserved host variable %q cannot be referenced", name)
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
	name = strings.ToUpper(name)
	if strings.HasPrefix(name, "CM_") || strings.HasPrefix(name, "CODEMCP_") {
		return true
	}
	switch name {
	case "HOME", "CM_CONFIG_DIR", "CM_TOOL_CONTEXT", "CM_CONTROL_APPROVAL",
		"XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP",
		"USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "NPM_CONFIG_USERCONFIG":
		return true
	default:
		return false
	}
}
