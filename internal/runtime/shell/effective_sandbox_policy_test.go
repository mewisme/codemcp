package shell

import "testing"

func TestDefaultAgentSandboxPolicyKeepsIsolationAndInheritsHostEnvironment(t *testing.T) {
	policy := (AgentSandboxPolicy{}).Effective()
	if policy.Mode != AgentSandboxModeIsolated || policy.Environment.Inherit != AgentEnvironmentInheritAll {
		t.Fatalf("unexpected default sandbox policy: %#v", policy)
	}
	if err := policy.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestAgentSandboxPolicyValidatesEnvironmentOptOutAndProtectedVariables(t *testing.T) {
	for _, policy := range []AgentSandboxPolicy{
		{Environment: AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone}},
		{Environment: AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritSelected, Names: []string{"PATH", "GOPATH", "MY_TOKEN"}}},
		{Environment: AgentSandboxEnvironmentPolicy{Set: map[string]string{"MY_TOKEN": "fixture"}, Unset: []string{"EXTRA"}}},
	} {
		if err := policy.Validate(); err != nil {
			t.Errorf("valid policy rejected: %#v: %v", policy, err)
		}
	}
	for _, policy := range []AgentSandboxPolicy{
		{Mode: "unknown"},
		{Environment: AgentSandboxEnvironmentPolicy{Inherit: "unknown"}},
		{Environment: AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritSelected}},
		{Environment: AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone, Names: []string{"PATH"}}},
		{Environment: AgentSandboxEnvironmentPolicy{Set: map[string]string{"HOME": "/host"}}},
		{Environment: AgentSandboxEnvironmentPolicy{Set: map[string]string{"CM_CONTROL_APPROVAL": "fake"}}},
		{Environment: AgentSandboxEnvironmentPolicy{Unset: []string{"CM_CONFIG_DIR"}}},
		{Environment: AgentSandboxEnvironmentPolicy{Set: map[string]string{"BAD=NAME": "invalid"}}},
	} {
		if err := policy.Validate(); err == nil {
			t.Errorf("unsafe or malformed policy accepted: %#v", policy)
		}
	}
}
