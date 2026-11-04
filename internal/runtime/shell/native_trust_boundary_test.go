package shell

import (
	"context"
	"os"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/controlplane"
)

func TestManagedNativeEnvironmentDoesNotInheritCredentialAuthorityByDefault(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("CM_SECRET_TEST_TOKEN", "no-managed-agent-authority")
	t.Setenv("CODEMCP_PRIVATE_FIXTURE", "no-control-plane-leak")
	t.Setenv("GITHUB_TOKEN", "ordinary-host-secret-marker")
	t.Setenv(controlplane.ControlApprovalEnv, "forged-approval-from-host")
	identity := AgentIdentity{ID: "agent_744ed111aa000001", Generation: 1}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Error(err)
		}
	})
	ctx := WithAgentIdentity(context.Background(), identity)
	ctx = controlguard.WithApproval(ctx, controlguard.Approval{Capability: "approved-control-capability"})
	env, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	values := environmentMap(env.values)
	for _, name := range []string{"CM_SECRET_TEST_TOKEN", "CODEMCP_PRIVATE_FIXTURE", "GITHUB_TOKEN", controlplane.ControlApprovalEnv} {
		if _, exists := values[strings.ToUpper(name)]; exists {
			t.Fatalf("managed native default environment inherited %s", name)
		}
	}
	if values[configformat.EnvConfigDir] != env.agentRoot+string(os.PathSeparator)+"home"+string(os.PathSeparator)+".cm" {
		t.Fatal("managed agent config root is not pinned to private agent home")
	}

	// Explicit "all" inheritance is a trusted operator choice, not a
	// sandbox guarantee; even then CodeMCP control-plane keys are reserved.
	granted, err := shellEnvironmentForExecutionWithPolicy(ctx, nil,
		AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritAll})
	if err != nil {
		t.Fatal(err)
	}
	visible := environmentMap(granted.values)
	if visible["GITHUB_TOKEN"] != "ordinary-host-secret-marker" {
		t.Fatal("explicit full host inheritance no longer matches the chosen policy")
	}
	for _, name := range []string{"CM_SECRET_TEST_TOKEN", "CODEMCP_PRIVATE_FIXTURE", controlplane.ControlApprovalEnv} {
		if _, exists := visible[strings.ToUpper(name)]; exists {
			t.Fatalf("explicit host inheritance leaked control-plane variable %s", name)
		}
	}
}
