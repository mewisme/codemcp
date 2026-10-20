package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/controlplane"
)

func agentEnvironmentTestContext(t *testing.T, id string, generation uint64) context.Context {
	t.Helper()
	identity := AgentIdentity{ID: id, Generation: generation}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("clean agent environment: %v", err)
		}
	})
	return WithAgentIdentity(context.Background(), identity)
}

func environmentMap(values []string) map[string]string {
	result := make(map[string]string, len(values))
	for _, entry := range values {
		name, value, ok := strings.Cut(entry, "=")
		if ok {
			result[strings.ToUpper(name)] = value
		}
	}
	return result
}

func TestAgentShellEnvironmentUsesPrivateHomeAndAllowlist(t *testing.T) {
	hostHome := t.TempDir()
	t.Setenv("HOME", hostHome)
	t.Setenv(configformat.EnvConfigDir, filepath.Join(hostHome, ".cm"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(hostHome, ".config"))
	for key, value := range map[string]string{
		"OPENAI_API_KEY": "secret-openai", "GITHUB_TOKEN": "secret-github",
		"AWS_SECRET_ACCESS_KEY": "secret-aws", "NPM_TOKEN": "secret-npm",
		"SSH_AUTH_SOCK": "/tmp/secret-agent.sock", "DOCKER_CONFIG": "/tmp/secret-docker",
		"KUBECONFIG": "/tmp/secret-kube", "CUSTOM_VISIBLE": "private-custom",
		"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "http.extraheader",
		"GIT_CONFIG_VALUE_0": "secret-header", "BASH_ENV": "/tmp/private-env",
	} {
		t.Setenv(key, value)
	}
	ctx := agentEnvironmentTestContext(t, "agent_e111111111111111", 1)
	spec, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if spec.agentRoot == "" {
		t.Fatal("agent shell returned no root for OS isolation")
	}
	values := environmentMap(spec.values)
	home := filepath.Join(spec.agentRoot, "home")
	if values["HOME"] != home || values[configformat.EnvConfigDir] != filepath.Join(home, ".cm") {
		t.Fatalf("agent home/config escaped ephemeral root: home=%q config=%q", values["HOME"], values[configformat.EnvConfigDir])
	}
	for _, name := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP", "GIT_CONFIG_GLOBAL", "NPM_CONFIG_USERCONFIG"} {
		if !pathWithinRoot(values[name], spec.agentRoot) {
			t.Errorf("%s escaped agent root: %q", name, values[name])
		}
	}
	for _, name := range []string{
		"OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "NPM_TOKEN", "SSH_AUTH_SOCK",
		"DOCKER_CONFIG", "KUBECONFIG", "CUSTOM_VISIBLE", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0",
		"GIT_CONFIG_VALUE_0", "BASH_ENV", controlplane.ControlApprovalEnv,
	} {
		if _, exists := values[name]; exists {
			t.Errorf("inherited forbidden variable %s", name)
		}
	}
	if values[controlplane.ToolContextEnv] != "1" {
		t.Fatalf("tool context = %q", values[controlplane.ToolContextEnv])
	}
	if err := validateAgentEnvironmentRoot(spec.agentRoot); err != nil {
		t.Fatal(err)
	}
	again, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil || again.agentRoot != spec.agentRoot {
		t.Fatalf("agent root was not stable: initial %q, again %q, err %v", spec.agentRoot, again.agentRoot, err)
	}
}

func TestAgentShellEnvironmentDoesNotForwardContextApproval(t *testing.T) {
	ctx := agentEnvironmentTestContext(t, "agent_e222222222222222", 1)
	ctx = controlguard.WithApproval(ctx, controlguard.Approval{Capability: "sensitive-capability"})
	spec, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := environmentMap(spec.values)[controlplane.ControlApprovalEnv]; exists {
		t.Fatal("agent environment forwarded privileged approval capability")
	}
}

func TestOperatorShellEnvironmentPreservesDeveloperHome(t *testing.T) {
	hostHome := t.TempDir()
	t.Setenv("HOME", hostHome)
	t.Setenv(configformat.EnvConfigDir, filepath.Join(hostHome, ".cm"))
	t.Setenv("CUSTOM_VISIBLE", "operator-allowed")
	spec, err := shellEnvironmentForExecution(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if spec.agentRoot != "" {
		t.Fatalf("trusted operator received agent root %q", spec.agentRoot)
	}
	values := environmentMap(spec.values)
	if values["HOME"] != hostHome || values["CUSTOM_VISIBLE"] != "operator-allowed" ||
		values[configformat.EnvConfigDir] != configformat.RootPath() {
		t.Fatalf("operator config semantics changed: home=%q custom=%q root=%q", values["HOME"], values["CUSTOM_VISIBLE"], values[configformat.EnvConfigDir])
	}
}

func TestAgentShellEnvironmentsIsolateAttemptsAndCleanup(t *testing.T) {
	first := agentEnvironmentTestContext(t, "agent_e333333333333333", 1)
	retry := agentEnvironmentTestContext(t, "agent_e333333333333333", 2)
	second := agentEnvironmentTestContext(t, "agent_e444444444444444", 1)
	roots := map[string]bool{}
	for _, ctx := range []context.Context{first, retry, second} {
		spec, err := shellEnvironmentForExecution(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		if roots[spec.agentRoot] {
			t.Fatalf("agent attempts shared root %q", spec.agentRoot)
		}
		roots[spec.agentRoot] = true
	}
	spec, err := shellEnvironmentForExecution(first, nil)
	if err != nil {
		t.Fatal(err)
	}
	identity, ok := AgentIdentityFromContext(first)
	if !ok {
		t.Fatal("trusted agent context lost identity")
	}
	if err := CleanupAgentShellEnvironment(identity); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(spec.agentRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cleaned root still exists: %v", err)
	}
	if _, err := shellEnvironmentForExecution(first, nil); !errors.Is(err, ErrAgentEnvironmentUnavailable) {
		t.Fatalf("cleaned agent environment recreated root: %v", err)
	}
	if _, err := shellEnvironmentForExecution(retry, nil); err != nil {
		t.Fatalf("next attempt was incorrectly fenced: %v", err)
	}
}

func TestAgentShellEnvironmentFailsClosedWhenRootUnavailable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("test targets POSIX TMPDIR selection")
	}
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "missing"))
	ctx := agentEnvironmentTestContext(t, "agent_e555555555555555", 1)
	if _, err := shellEnvironmentForExecution(ctx, nil); !errors.Is(err, ErrAgentEnvironmentUnavailable) {
		t.Fatalf("unavailable temp root unexpectedly accepted: %v", err)
	}
}

func TestAgentShellEnvironmentRejectsRemovedRoot(t *testing.T) {
	ctx := agentEnvironmentTestContext(t, "agent_e666666666666666", 1)
	spec, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(spec.agentRoot, "home", ".cm")); err != nil {
		t.Fatal(err)
	}
	if _, err := shellEnvironmentForExecution(ctx, nil); !errors.Is(err, ErrAgentEnvironmentUnavailable) {
		t.Fatalf("tampered root unexpectedly accepted: %v", err)
	}
}

func TestAgentShellEnvironmentRejectsHostConfigPath(t *testing.T) {
	hostHome := t.TempDir()
	hostConfig := filepath.Join(hostHome, ".cm")
	ordinary := t.TempDir()
	t.Setenv("HOME", hostHome)
	t.Setenv(configformat.EnvConfigDir, hostConfig)
	t.Setenv("PATH", strings.Join([]string{filepath.Join(hostConfig, "bin"), ordinary}, string(os.PathListSeparator)))
	ctx := agentEnvironmentTestContext(t, "agent_e777777777777777", 1)
	spec, err := shellEnvironmentForExecution(ctx, []string{filepath.Join(hostConfig, "tools")})
	if err != nil {
		t.Fatal(err)
	}
	paths := filepath.SplitList(environmentMap(spec.values)["PATH"])
	if len(paths) != 1 || paths[0] != ordinary {
		t.Fatalf("agent path retained host config executables: %#v", paths)
	}
}

func TestAgentShellLegacyEnvironmentRequiresOSIsolation(t *testing.T) {
	ctx := agentEnvironmentTestContext(t, "agent_e888888888888888", 1)
	defer func() {
		if recovered := recover(); recovered == nil {
			t.Fatal("legacy shell boundary silently allowed agent execution without OS sandbox")
		}
	}()
	_ = shellEnvironment(ctx, nil)
}
