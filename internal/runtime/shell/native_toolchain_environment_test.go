package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func nativeToolchainTestRequest(t *testing.T, identity AgentIdentity) (context.Context, AgentProcessRequest, *exec.Cmd) {
	t.Helper()
	workspace := t.TempDir()
	agentRoot := t.TempDir()
	ctx := WithAgentIdentity(context.Background(), identity)
	request := AgentProcessRequest{WorkspaceID: "native-toolchain-test", WorkspaceRoot: workspace, CWD: workspace, AgentRoot: agentRoot, Identity: identity}
	command := exec.CommandContext(ctx, os.Args[0])
	command.Dir = workspace
	command.Env = append(nativeWorkerTestEnvironment(agentRoot), "PATH="+os.Getenv("PATH"))
	return ctx, request, command
}

func nativeToolchainTestValues(entries []string) map[string]string {
	values := make(map[string]string, len(entries))
	for _, entry := range entries {
		name, value, _ := strings.Cut(entry, "=")
		values[strings.ToUpper(name)] = value
	}
	return values
}

func TestNativeToolchainCacheDefaultsArePrivateAndIdempotent(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("PATH", filepath.Join(t.TempDir(), "bin"))
	identities := []AgentIdentity{{ID: "agent_1111222233334444", Generation: 1}, {ID: "agent_5555666677778888", Generation: 2}}
	var previous map[string]string
	for _, identity := range identities {
		ctx, request, command := nativeToolchainTestRequest(t, identity)
		if err := validateNativeAgentRequest(ctx, request, command); err != nil {
			t.Fatalf("native toolchain environment rejected: %v", err)
		}
		first := slices.Clone(command.Env)
		if err := validateNativeAgentRequest(ctx, request, command); err != nil || !slices.Equal(first, command.Env) {
			t.Fatalf("native admission changed toolchain environment on revalidation: %v", err)
		}
		values := nativeToolchainTestValues(command.Env)
		for _, variable := range nativeToolchainVariables(request.AgentRoot) {
			if values[variable.name] != variable.path {
				t.Fatalf("%s=%q, want %q", variable.name, values[variable.name], variable.path)
			}
			if previous != nil && previous[variable.name] == variable.path {
				t.Fatalf("two agents share %s=%q", variable.name, variable.path)
			}
		}
		pathEntries := filepath.SplitList(values["PATH"])
		home := filepath.Join(request.AgentRoot, "home")
		privateBins := []string{
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".cargo", "bin"),
			filepath.Join(home, "go", "bin"),
			filepath.Join(home, ".local", "share", "pnpm"),
		}
		if !slices.Equal(pathEntries, append(privateBins, filepath.SplitList(os.Getenv("PATH"))...)) {
			t.Fatalf("native PATH lost host executables or private tools: %q", pathEntries)
		}
		previous = values
	}
}

func TestNativeToolchainRejectsHostOverrides(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	ctx, request, command := nativeToolchainTestRequest(t, AgentIdentity{ID: "agent_1234567890abcdef", Generation: 1})
	for _, variable := range nativeToolchainVariables(request.AgentRoot) {
		t.Run(variable.name, func(t *testing.T) {
			original := slices.Clone(command.Env)
			command.Env = append(original, variable.name+"="+filepath.Join(t.TempDir(), "host-cache"))
			if err := validateNativeAgentEnvironment(request.AgentRoot, command.Env); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
				t.Fatalf("external %s was allowed: %v", variable.name, err)
			}
			if err := validateNativeAgentRequest(ctx, request, command); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
				t.Fatalf("native admission allowed external %s: %v", variable.name, err)
			}
			command.Env = original
		})
	}
}

func TestNativeToolchainEnvironmentDoesNotInheritHostCacheSettings(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	for _, name := range []string{"GOCACHE", "GOPATH", "CARGO_HOME", "NPM_CONFIG_CACHE", "NPM_CONFIG_PREFIX", "PIP_CACHE_DIR", "GRADLE_USER_HOME"} {
		t.Setenv(name, t.TempDir())
	}
	identity := AgentIdentity{ID: "agent_1020304050607080", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	environment, err := shellEnvironmentForExecution(ctx, []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("release isolated test environment: %v", err)
		}
	})
	workspace := t.TempDir()
	request := AgentProcessRequest{WorkspaceID: "native-toolchain-test", WorkspaceRoot: workspace, CWD: workspace, AgentRoot: environment.agentRoot, Identity: identity}
	command := exec.CommandContext(ctx, os.Args[0])
	command.Dir = workspace
	command.Env = environment.values
	if err := validateNativeAgentRequest(ctx, request, command); err != nil {
		t.Fatal(err)
	}
	values := nativeToolchainTestValues(command.Env)
	for _, variable := range nativeToolchainVariables(request.AgentRoot) {
		if got := values[variable.name]; got != variable.path || got == os.Getenv(variable.name) {
			t.Fatalf("%s retained host cache or lost worker cache: got=%q want=%q", variable.name, got, variable.path)
		}
	}
}

func TestNativeShellUsesInstalledPATHForArbitraryToolchains(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixtures")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("SHELL", "")
	bin := t.TempDir()
	writeProviderFixtureAt(t, filepath.Join(bin, "bash"), 0755, "#!/bin/sh\nif [ \"$1\" = '-c' ]; then shift; exec /bin/sh -c \"$1\"; fi\nexit 2\n")
	for _, name := range []string{"go", "node", "cargo", "python3", "java", "unknown-native-executable"} {
		writeProviderFixtureAt(t, filepath.Join(bin, name), 0755, "#!/bin/sh\nprintf '%s' '"+name+"'\n")
	}
	t.Setenv("PATH", strings.Join([]string{bin, "/usr/bin", "/bin"}, string(os.PathListSeparator)))
	resolver := NewProviderResolver()
	provider, err := resolver.Resolve(nil)
	if err != nil {
		t.Fatal(err)
	}
	if provider.Executable != filepath.Join(bin, "bash") || provider.Source != ProviderSourceSystem {
		t.Fatalf("provider did not resolve host PATH executable: %q", provider.Executable)
	}
	identity := AgentIdentity{ID: "agent_abcdef1234567890", Generation: 1}
	ctx, request, _ := nativeToolchainTestRequest(t, identity)
	for _, name := range []string{"go", "node", "cargo", "python3", "java", "unknown-native-executable"} {
		command, err := commandForProvider(ctx, name, provider)
		if err != nil {
			t.Fatal(err)
		}
		command.Dir = request.CWD
		command.Env = append(nativeWorkerTestEnvironment(request.AgentRoot), "PATH="+strings.Join(mergeExecutablePath(provider.Path, []string{bin, "/usr/bin", "/bin"}), string(os.PathListSeparator)))
		if err := validateNativeAgentRequest(ctx, request, command); err != nil {
			t.Fatalf("%s native admission refused: %v", name, err)
		}
		output, err := command.Output()
		if err != nil || string(output) != name {
			t.Fatalf("%s PATH resolution failed: output=%q err=%v", name, output, err)
		}
	}
}
