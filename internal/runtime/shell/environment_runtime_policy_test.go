package shell

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestShellManagerEnvironmentPolicyCopiesSnapshot(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("POLICY_RUNTIME_HOST_FIXTURE", "host-value")
	manager := &Manager{}
	policy := &AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritNone,
		Set:     map[string]string{"POLICY_RUNTIME_CUSTOM_FIXTURE": "${POLICY_RUNTIME_HOST_FIXTURE}"},
	}
	if err := manager.SetEnvironmentPolicy(policy); err != nil {
		t.Fatal(err)
	}
	policy.Set["POLICY_RUNTIME_CUSTOM_FIXTURE"] = "mutated"
	result, err := manager.environmentForCommand(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !containsShellEnvEntry(result.values, "POLICY_RUNTIME_CUSTOM_FIXTURE=host-value") {
		t.Fatalf("execution did not snapshot trusted host environment: %v", result.values)
	}
	if containsShellEnvEntry(result.values, "POLICY_RUNTIME_HOST_FIXTURE=host-value") {
		t.Fatal("inherit=none unexpectedly copied host variable")
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{
		Set: map[string]string{"HOME": "/operator"},
	}); err == nil {
		t.Fatal("invalid policy was accepted")
	}
	result, err = manager.environmentForCommand(context.Background(), nil)
	if err != nil || !containsShellEnvEntry(result.values, "POLICY_RUNTIME_CUSTOM_FIXTURE=host-value") {
		t.Fatalf("rejected policy changed the active snapshot: env=%v err=%v", result.values, err)
	}
}

func TestShellManagerEnvironmentAssignmentsDoNotEnableImplicitFullInheritance(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("CM_RUNTIME_UNEXPECTED_HOST", "host-secret")
	identity := AgentIdentity{ID: "agent_aabbccddeeff1122", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	manager := &Manager{}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{
		Set: map[string]string{"CUSTOM_ENV": "explicit"},
	}); err != nil {
		t.Fatal(err)
	}
	result, err := manager.environmentForCommand(WithAgentIdentity(context.Background(), identity), nil)
	if err != nil {
		t.Fatal(err)
	}
	if containsShellEnvEntry(result.values, "CM_RUNTIME_UNEXPECTED_HOST=host-secret") {
		t.Fatal("an environment assignment accidentally enabled full host inheritance")
	}
	if !containsShellEnvEntry(result.values, "CUSTOM_ENV=explicit") {
		t.Fatal("explicit assignment was lost from restricted environment")
	}
}

func TestShellManagerEnvironmentRejectsInternalRuntimeVariables(t *testing.T) {
	for _, name := range []string{"CM_RUNTIME_PRIVATE_KEY", "CODEMCP_SESSION_TOKEN"} {
		policy := AgentSandboxEnvironmentPolicy{Set: map[string]string{name: "forged"}}
		if err := policy.Validate(); err == nil {
			t.Fatalf("accepted spoofed runtime variable %s", name)
		}
		policy = AgentSandboxEnvironmentPolicy{Set: map[string]string{"MY_VALUE": "${" + name + "}"}}
		if err := policy.Validate(); err == nil {
			t.Fatalf("accepted runtime host reference %s", name)
		}
	}
}

func TestShellManagerEnvironmentUnsetPathOverridesProviderPath(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	providerDirectory := filepath.Join(t.TempDir(), "provider")
	policy := &AgentSandboxEnvironmentPolicy{
		Inherit:     AgentEnvironmentInheritSelected,
		Names:       []string{"PATH"},
		Unset:       []string{"PATH"},
		PathPrepend: []string{filepath.Join(t.TempDir(), "prefix")},
	}
	manager := &Manager{}
	if err := manager.SetEnvironmentPolicy(policy); err != nil {
		t.Fatal(err)
	}
	result, err := manager.environmentForCommand(context.Background(), []string{providerDirectory})
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range result.values {
		if strings.HasPrefix(strings.ToUpper(entry), "PATH=") {
			t.Fatalf("provider path recreated explicitly removed PATH: %s", entry)
		}
	}
}

func containsShellEnvEntry(values []string, want string) bool {
	for _, value := range values {
		if strings.EqualFold(value, want) {
			return true
		}
	}
	return false
}
