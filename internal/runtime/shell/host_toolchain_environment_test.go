package shell

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestHostToolchainCachesArePrivateAndDoNotRestoreUnsetPATH(t *testing.T) {
	root := t.TempDir()
	command := &exec.Cmd{Env: []string{"GOCACHE=/operator/cache", "gocache=/operator/alias", "CARGO_HOME=/operator/cargo", "PATH=/usr/bin", "CUSTOM=retained"}}
	appendHostToolchainEnvironment(root, command)
	values := nativeToolchainTestValues(command.Env)
	for _, variable := range nativeToolchainVariables(root) {
		if values[variable.name] != variable.path {
			t.Fatalf("%s did not use the agent cache: got=%q want=%q", variable.name, values[variable.name], variable.path)
		}
	}
	if values["CUSTOM"] != "retained" {
		t.Fatal("unrelated environment variable was removed")
	}
	first := slices.Clone(command.Env)
	appendHostToolchainEnvironment(root, command)
	if !slices.Equal(command.Env, first) {
		t.Fatalf("host cache injection changed an identical environment: %v", command.Env)
	}
	withoutPATH := &exec.Cmd{Env: []string{"CUSTOM=retained"}}
	appendHostToolchainEnvironment(root, withoutPATH)
	if _, ok := nativeToolchainTestValues(withoutPATH.Env)["PATH"]; ok {
		t.Fatal("managed host cache initialization recreated a deliberately removed PATH")
	}
}

func TestHostForegroundAndBackgroundSharePrivateToolchainCaches(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX command fixture; Windows profiles and environment are covered by cross-platform unit tests")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	operatorCache := filepath.Join(t.TempDir(), "operator-go-cache")
	t.Setenv("GOCACHE", operatorCache)
	manager, workspaceID, _ := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritAll,
		Set:     map[string]string{"GOCACHE": operatorCache},
	}); err != nil {
		t.Fatal(err)
	}
	identity := uniqueShellTestAgentIdentity(t)
	ctx := WithAgentIdentity(context.Background(), identity)
	privateRoot, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("clean up private test state: %v", err)
		}
	})
	want := strings.Join([]string{
		filepath.Join(privateRoot, "home", ".cache", "go-build"),
		filepath.Join(privateRoot, "home", "go", "pkg", "mod"),
		filepath.Join(privateRoot, "home", ".cargo"),
	}, "|")
	command := "printf '%s|%s|%s' \"$GOCACHE\" \"$GOMODCACHE\" \"$CARGO_HOME\""
	foreground, err := manager.Exec(ctx, workspaceID, command)
	if err != nil || foreground.ExitCode != 0 || strings.TrimSpace(foreground.Stdout) != want {
		t.Fatalf("foreground host toolchain cache: result=%#v err=%v want=%q", foreground, err, want)
	}
	background := NewProcessManager(manager.workspaces, manager)
	started, err := background.Start(ctx, workspaceID, command)
	if err != nil {
		t.Fatal(err)
	}
	process, err := background.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(5 * time.Second):
		t.Fatal("managed host background cache test did not complete")
	}
	output, err := background.Output(workspaceID, started.ID, 2048)
	if err != nil || output.ExitCode == nil || *output.ExitCode != 0 || strings.TrimSpace(output.Stdout) != want {
		t.Fatalf("background host toolchain cache: result=%#v err=%v want=%q", output, err, want)
	}
	if privateRoot == operatorCache {
		t.Fatal("agent cache reused the operator cache")
	}
	if _, err := os.Stat(privateRoot); err != nil {
		t.Fatalf("host execution lost its private cache root before cleanup: %v", err)
	}
}

func TestTrustedHostRunsUnlistedNativeToolchainFromOperatorPATH(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	bin := t.TempDir()
	writeProviderFixtureAt(t, filepath.Join(bin, "unlisted-native-tool"), 0755, "#!/bin/sh\nprintf native-toolchain-ok\n")
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeHost, nil, nil, []string{bin}); err != nil {
		t.Fatal(err)
	}
	identity := uniqueShellTestAgentIdentity(t)
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	foreground, err := manager.Exec(ctx, workspaceID, "unlisted-native-tool")
	if err != nil || foreground.ExitCode != 0 || foreground.Stdout != "native-toolchain-ok" {
		t.Fatalf("foreground toolchain lookup failed: result=%#v err=%v", foreground, err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	defer func() { _ = processes.Shutdown(context.Background()) }()
	started, err := processes.Start(ctx, workspaceID, "unlisted-native-tool")
	if err != nil {
		t.Fatal(err)
	}
	process, err := processes.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(5 * time.Second):
		t.Fatal("native toolchain process did not terminate")
	}
	output, err := processes.Output(workspaceID, started.ID, 1024)
	if err != nil || output.ExitCode == nil || *output.ExitCode != 0 || strings.TrimSpace(output.Stdout) != "native-toolchain-ok" {
		t.Fatalf("background toolchain lookup failed: output=%#v err=%v", output, err)
	}
}
