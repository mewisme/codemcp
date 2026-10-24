package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestNativeEnvironmentRequiresOwnerSnapshotForCustomVariables(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("NATIVE_HOST_FIXTURE", "host-setting")
	workspace := t.TempDir()
	policy := AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"NATIVE_HOST_FIXTURE"},
		Set:     map[string]string{"NATIVE_CUSTOM_FIXTURE": "prefix-${NATIVE_HOST_FIXTURE}"},
	}
	identity := AgentIdentity{ID: "agent_445566778899aabb", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("cleanup native environment: %v", err)
		}
	})
	environment, err := shellEnvironmentForExecutionWithPolicy(ctx, nil, policy)
	if err != nil {
		t.Fatal(err)
	}
	if environment.nativeGrant == nil {
		t.Fatal("configured environment was not recorded in a trusted runtime snapshot")
	}
	request := AgentProcessRequest{
		WorkspaceID: "native-policy-workspace", WorkspaceRoot: workspace,
		CWD: workspace, AgentRoot: environment.agentRoot, Identity: identity,
		environmentGrant: environment.nativeGrant,
	}
	command := exec.CommandContext(ctx, os.Args[0])
	command.Dir = workspace
	command.Env = append([]string(nil), environment.values...)
	if err := validateNativeAgentRequest(ctx, request, command); err != nil {
		t.Fatalf("authorized custom environment was rejected: %v", err)
	}
	if err := validateNativeAgentRequest(ctx, request, command); err != nil {
		t.Fatalf("repeated native admission changed or rejected the immutable snapshot: %v", err)
	}
	for _, entry := range command.Env {
		if strings.HasPrefix(entry, "NATIVE_CUSTOM_FIXTURE=") && entry != "NATIVE_CUSTOM_FIXTURE=prefix-host-setting" {
			t.Fatalf("host reference was not resolved before native admission: %q", entry)
		}
	}
	command.Env = append(command.Env, "NATIVE_FORGED_VARIABLE=unexpected")
	if err := validateNativeAgentRequest(ctx, request, command); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("injected variable bypassed native runtime snapshot: %v", err)
	}
	command.Env = append([]string(nil), environment.values...)
	for index, entry := range command.Env {
		if strings.HasPrefix(entry, "NATIVE_CUSTOM_FIXTURE=") {
			command.Env[index] = "NATIVE_CUSTOM_FIXTURE=modified-after-approval"
			break
		}
	}
	if err := validateNativeAgentRequest(ctx, request, command); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("modified value bypassed native runtime snapshot: %v", err)
	}
	command.Env = append([]string(nil), environment.values...)
	request.environmentGrant = nil
	if err := validateNativeAgentRequest(ctx, request, command); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("custom variable was accepted without the runtime snapshot: %v", err)
	}
}

func TestNativeEnvironmentFullHostInheritanceKeepsPrivateToolchainCaches(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("NATIVE_HOST_APP_PATH", "explicit-host-value")
	hostCache := filepath.Join(t.TempDir(), "host-go-build")
	t.Setenv("GOCACHE", hostCache)
	identity := AgentIdentity{ID: "agent_1122334455667788", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	environment, err := shellEnvironmentForExecutionWithPolicy(ctx, nil, AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritAll,
	})
	if err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	request := AgentProcessRequest{
		WorkspaceID: "native-policy-all", WorkspaceRoot: workspace,
		CWD: workspace, AgentRoot: environment.agentRoot, Identity: identity,
		environmentGrant: environment.nativeGrant,
	}
	command := exec.CommandContext(ctx, os.Args[0])
	command.Dir = workspace
	command.Env = append([]string(nil), environment.values...)
	if err := validateNativeAgentRequest(ctx, request, command); err != nil {
		t.Fatalf("explicitly inherited host environment was refused: %v", err)
	}
	got := nativeToolchainTestValues(command.Env)
	if got["NATIVE_HOST_APP_PATH"] != "explicit-host-value" {
		t.Fatal("explicit host inheritance lost its permitted variable")
	}
	if got["GOCACHE"] == hostCache || got["GOCACHE"] != filepath.Join(environment.agentRoot, "home", ".cache", "go-build") {
		t.Fatalf("worker Go cache escaped its private root: %q", got["GOCACHE"])
	}
}
