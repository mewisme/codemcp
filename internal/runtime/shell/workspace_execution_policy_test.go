package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

func twoShellPolicyWorkspaces(t *testing.T) (*Manager, string, string) {
	t.Helper()
	manager, first, _ := newShellTestManager(t)
	second, err := manager.workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return manager, first, second.ID
}

func TestWorkspaceShellPoliciesAreAtomicAndIndependent(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("SHELL_POLICY_WORKSPACE_HOST_VALUE", "private-value")
	manager, first, second := twoShellPolicyWorkspaces(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritAll}); err != nil {
		t.Fatal(err)
	}
	firstPath, secondPath := filepath.Join(t.TempDir(), "first"), filepath.Join(t.TempDir(), "second")
	operator := map[string]ShellWorkspacePolicy{
		first: {
			Mode: AgentSandboxModeHost,
			Environment: &AgentSandboxEnvironmentPolicy{
				Inherit:     AgentEnvironmentInheritNone,
				Set:         map[string]string{"SHELL_POLICY_WORKSPACE_RESULT": "first"},
				PathPrepend: []string{firstPath},
			},
			Path: []string{firstPath},
		},
		second: {
			Mode: AgentSandboxModeIsolated,
			Environment: &AgentSandboxEnvironmentPolicy{
				Inherit: AgentEnvironmentInheritSelected,
				Names:   []string{"SHELL_POLICY_WORKSPACE_HOST_VALUE"},
				Set:     map[string]string{"SHELL_POLICY_WORKSPACE_RESULT": "second"},
			},
			Path: []string{secondPath},
		},
	}
	if err := manager.SetWorkspacePolicies(operator); err != nil {
		t.Fatal(err)
	}
	operator[first] = ShellWorkspacePolicy{Mode: AgentSandboxModeIsolated, Path: []string{"mutated"}}
	operator[second].Environment.Set["SHELL_POLICY_WORKSPACE_RESULT"] = "tampered"
	operator[second].Environment.Names[0] = "OTHER"
	operator[second].Path[0] = "tampered"
	for _, tc := range []struct {
		id      string
		mode    AgentSandboxMode
		result  string
		path    string
		inherit bool
	}{
		{first, AgentSandboxModeHost, "first", firstPath, false},
		{second, AgentSandboxModeIsolated, "second", secondPath, true},
	} {
		snapshot, err := manager.WorkspacePolicy(tc.id)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.Mode != tc.mode || len(snapshot.Path) != 1 || snapshot.Path[0] != tc.path {
			t.Fatalf("workspace %s resolved wrong snapshot: %#v", tc.id, snapshot)
		}
		snapshot.Environment.Set["SHELL_POLICY_WORKSPACE_RESULT"] = "read-mutation"
		next, err := manager.WorkspacePolicy(tc.id)
		if err != nil || next.Environment.Set["SHELL_POLICY_WORKSPACE_RESULT"] != tc.result {
			t.Fatalf("read-only workspace snapshot was mutable: %#v, %v", next, err)
		}
		env, err := next.environmentForCommand(context.Background(), snapshot.Path)
		if err != nil {
			t.Fatal(err)
		}
		if !containsShellEnvEntry(env.values, "SHELL_POLICY_WORKSPACE_RESULT="+tc.result) {
			t.Fatalf("workspace %s lost environment assignment", tc.id)
		}
		hostInherited := containsShellEnvEntry(env.values, "SHELL_POLICY_WORKSPACE_HOST_VALUE=private-value")
		if hostInherited != tc.inherit {
			t.Fatalf("workspace %s inherited unexpected host variable: %t", tc.id, hostInherited)
		}
		status, err := manager.Status(tc.id)
		if err != nil || status.ExecutionMode != tc.mode {
			t.Fatalf("workspace status mode mismatch: %#v %v", status, err)
		}
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		first:  {Mode: AgentSandboxModeHost},
		second: {Mode: "invalid"},
	}); err == nil {
		t.Fatal("invalid snapshot was accepted")
	}
	mode, err := manager.WorkspaceExecutionMode(second)
	if err != nil || mode != AgentSandboxModeIsolated {
		t.Fatalf("rejected map changed workspace mode: %q %v", mode, err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		first: {Environment: &AgentSandboxEnvironmentPolicy{Set: map[string]string{"CM_PRIVATE": "invalid"}}},
	}); err == nil {
		t.Fatal("accepted untrusted environment overlay")
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{"missing-workspace": {Mode: AgentSandboxModeHost}}); err == nil {
		t.Fatal("accepted policy for unknown workspace")
	}
}

func TestWorkspaceShellPolicyGlobalFallbackAndReload(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("SHELL_POLICY_FALLBACK", "global")
	manager, first, second := twoShellPolicyWorkspaces(t)
	global := &AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"SHELL_POLICY_FALLBACK"},
	}
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetEnvironmentPolicy(global); err != nil {
		t.Fatal(err)
	}
	override := &AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone, Set: map[string]string{"SHELL_POLICY_FALLBACK": "second"}}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{second: {Mode: AgentSandboxModeIsolated, Environment: override}}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		id    string
		mode  AgentSandboxMode
		value string
	}{
		{first, AgentSandboxModeHost, "global"}, {second, AgentSandboxModeIsolated, "second"},
	} {
		policy, err := manager.WorkspacePolicy(tc.id)
		if err != nil {
			t.Fatal(err)
		}
		env, err := policy.environmentForCommand(context.Background(), nil)
		if err != nil || policy.Mode != tc.mode || !containsShellEnvEntry(env.values, "SHELL_POLICY_FALLBACK="+tc.value) {
			t.Fatalf("workspace fallback mismatch for %s: %#v %v", tc.id, policy, err)
		}
	}
	if err := manager.SetEnvironmentPolicy(global); err != nil {
		t.Fatal(err)
	}
	restored, err := manager.WorkspacePolicy(second)
	if err != nil || restored.Mode != AgentSandboxModeHost || restored.Environment.Inherit != AgentEnvironmentInheritSelected {
		t.Fatalf("global reload retained stale workspace override: %#v %v", restored, err)
	}
	env, err := restored.environmentForCommand(context.Background(), nil)
	if err != nil || !containsShellEnvEntry(env.values, "SHELL_POLICY_FALLBACK=global") {
		t.Fatalf("workspace did not restore global host inheritance: %#v %v", env.values, err)
	}
}

func TestWorkspaceShellPolicyRejectsActiveTrustTransitions(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, first, second := twoShellPolicyWorkspaces(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeHost}}); err != nil {
		t.Fatal(err)
	}
	identity := AgentIdentity{ID: "agent_9876543210abcdef", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	finish, err := manager.beginAgentBackground(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeIsolated}}); err == nil {
		t.Fatal("changed host trust mode while background worker was active")
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeHost}, second: {Mode: AgentSandboxModeHost}}); err != nil {
		t.Fatalf("unrelated workspace policy was blocked: %v", err)
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone}); err == nil {
		t.Fatal("global reload changed the environment of running background work")
	}
	finish()
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeIsolated}}); err != nil {
		t.Fatalf("completed background worker still held policy: %v", err)
	}
	finishForeground, err := manager.beginAgentForeground(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	manager.nativeRoots = map[string]*nativeAgentRootClaim{identity.key(): {scope: NativeWorkerRootScope{WorkspaceID: first}}}
	manager.mu.Unlock()
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeHost}}); err == nil {
		t.Fatal("changed trust mode with protected native worker claimed")
	}
	finishForeground()
	manager.mu.Lock()
	manager.nativeRoots = nil
	manager.mu.Unlock()
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeHost}}); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceShellPolicyRejectsForegroundModeSwitch(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, first, second := twoShellPolicyWorkspaces(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	identity := AgentIdentity{ID: "agent_1122334455667788", Generation: 1}
	finish, err := manager.beginAgentForeground(WithAgentIdentity(context.Background(), identity), first)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.SetAgentExecutionMode(AgentSandboxModeIsolated); err == nil {
		t.Fatal("global trust mode changed during an active foreground command")
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Mode: AgentSandboxModeIsolated}}); err == nil {
		t.Fatal("workspace trust mode changed during an active foreground command")
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{second: {Mode: AgentSandboxModeIsolated}}); err != nil {
		t.Fatalf("unrelated workspace trust choice was blocked: %v", err)
	}
	finish()
	if err := manager.SetAgentExecutionMode(AgentSandboxModeIsolated); err != nil {
		t.Fatalf("completed foreground command still held trust policy: %v", err)
	}
}

func TestWorkspaceShellHostForegroundAndBackgroundStayScoped(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, hostID, isolatedID := twoShellPolicyWorkspaces(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		hostID: {Mode: AgentSandboxModeHost, Environment: &AgentSandboxEnvironmentPolicy{
			Inherit: AgentEnvironmentInheritNone,
			Set:     map[string]string{"WORKSPACE_RUNTIME_RESULT": "host-workspace"},
		}},
		isolatedID: {Mode: AgentSandboxModeIsolated, Environment: &AgentSandboxEnvironmentPolicy{
			Inherit: AgentEnvironmentInheritNone,
			Set:     map[string]string{"WORKSPACE_RUNTIME_RESULT": "isolated-workspace"},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	identity := uniqueShellTestAgentIdentity(t)
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	foreground, err := manager.Exec(ctx, hostID, "printf %s \"$WORKSPACE_RUNTIME_RESULT\"")
	if err != nil || foreground.ExitCode != 0 || !strings.Contains(foreground.Stdout, "host-workspace") {
		t.Fatalf("workspace host foreground command failed: %#v %v", foreground, err)
	}
	background := NewProcessManager(manager.workspaces, manager)
	started, err := background.Start(ctx, hostID, "printf %s \"$WORKSPACE_RUNTIME_RESULT\"")
	if err != nil {
		t.Fatal(err)
	}
	process, err := background.get(hostID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(5 * time.Second):
		t.Fatal("host background process did not finish")
	}
	output, err := background.Output(hostID, started.ID, 1024)
	if err != nil || !strings.Contains(output.Stdout, "host-workspace") {
		t.Fatalf("workspace background inherited wrong environment: %#v %v", output, err)
	}
	background.SetAgentProcessSandbox(nil)
	_, err = background.Start(ctx, isolatedID, "printf isolated")
	if !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("isolated workspace background bypassed OS isolation: %v", err)
	}
}

func TestWorkspaceShellPolicyPathSnapshotAndNativeFailure(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, first, second := twoShellPolicyWorkspaces(t)
	path := filepath.Join(t.TempDir(), "bin")
	if err := os.Mkdir(path, 0755); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{first: {Path: []string{path}}, second: {Mode: AgentSandboxModeIsolated}}); err != nil {
		t.Fatal(err)
	}
	policy, err := manager.WorkspacePolicy(first)
	if err != nil {
		t.Fatal(err)
	}
	env, err := policy.environmentForCommand(context.Background(), policy.Path)
	if err != nil {
		t.Fatal(err)
	}
	hasPath := false
	for _, entry := range env.values {
		if key, value, ok := strings.Cut(entry, "="); ok && strings.EqualFold(key, "PATH") {
			hasPath = strings.Contains(value, path)
		}
	}
	if !hasPath {
		t.Fatal("workspace PATH snapshot was not applied")
	}
	identity := uniqueShellTestAgentIdentity(t)
	ctx := WithAgentIdentity(context.Background(), identity)
	cleanupRejectedNativeAgentFixture(t, ctx)
	if err := manager.SetNativeAgentLauncher(&rejectingNativeAgentLauncher{}); err != nil {
		t.Fatal(err)
	}
	_, err = manager.Exec(ctx, second, "echo isolated")
	if !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("isolated workspace did not surface protected native failure: %v", err)
	}
	background := NewProcessManager(manager.workspaces, manager)
	_, err = background.Start(ctx, second, "echo isolated")
	if !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("isolated background did not surface protected native failure: %v", err)
	}
}
