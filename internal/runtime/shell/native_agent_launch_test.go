package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

type rejectingNativeAgentLauncher struct {
	foreground int
	background int
}

type nativeLauncherWithoutBrokerLifecycle struct{}

func (nativeLauncherWithoutBrokerLifecycle) PrepareForeground(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
	return nil, ErrNativeAgentLauncherUnavailable
}

func (nativeLauncherWithoutBrokerLifecycle) PrepareBackground(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
	return nil, ErrNativeAgentLauncherUnavailable
}

func TestNativeLauncherInstallRequiresVerifiedPreflight(t *testing.T) {
	manager, _, _ := newShellTestManager(t)
	if err := manager.SetNativeAgentLauncher(nativeLauncherWithoutBrokerLifecycle{}); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("installed a native launcher without admission contract: %v", err)
	}
	if manager.nativeAgentLauncher() != nil {
		t.Fatal("unsafe native launcher changed active managed shell dispatch")
	}
}

func TestNativeLauncherReplacementOnlyBlocksActiveWork(t *testing.T) {
	manager, _, _ := newShellTestManager(t)
	launcher := &rejectingNativeAgentLauncher{}
	if err := manager.SetNativeAgentLauncher(launcher); err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	manager.foreground = map[string]*agentForegroundWork{"finished": {active: 0}}
	manager.background = map[string]*agentBackgroundWork{"finished": {active: 0}}
	manager.mu.Unlock()
	if err := manager.SetNativeAgentLauncher(nil); err != nil {
		t.Fatalf("completed activity prevented native launcher replacement: %v", err)
	}
	if err := manager.SetNativeAgentLauncher(launcher); err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	manager.foreground["running"] = &agentForegroundWork{active: 1}
	manager.mu.Unlock()
	if err := manager.SetNativeAgentLauncher(nil); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("foreground activity did not block native launcher replacement: %v", err)
	}
	manager.mu.Lock()
	delete(manager.foreground, "running")
	manager.background["running"] = &agentBackgroundWork{active: 1}
	manager.mu.Unlock()
	if err := manager.SetNativeAgentLauncher(nil); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("background activity did not block native launcher replacement: %v", err)
	}
}

func (*rejectingNativeAgentLauncher) CheckNativeAdmission(ctx context.Context) error {
	return ctx.Err()
}

func cleanupRejectedNativeAgentFixture(t *testing.T, ctx context.Context) {
	t.Helper()
	identity, ok := AgentIdentityFromContext(ctx)
	if !ok {
		t.Fatal("test agent identity is missing")
	}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("clean up rejected native attempt: %v", err)
		}
	})
}

func nativeWorkerTestEnvironment(root string) []string {
	home := filepath.Join(root, "home")
	values := []string{
		"HOME=" + home,
		"CM_CONFIG_DIR=" + filepath.Join(home, ".cm"),
		"XDG_CONFIG_HOME=" + filepath.Join(home, ".config"),
		"XDG_DATA_HOME=" + filepath.Join(home, ".local", "share"),
		"XDG_STATE_HOME=" + filepath.Join(home, ".local", "state"),
		"XDG_CACHE_HOME=" + filepath.Join(home, ".cache"),
		"XDG_RUNTIME_DIR=" + filepath.Join(root, "run"),
		"TMPDIR=" + filepath.Join(root, "tmp"),
		"TMP=" + filepath.Join(root, "tmp"),
		"TEMP=" + filepath.Join(root, "tmp"),
		"GIT_CONFIG_GLOBAL=" + filepath.Join(home, ".config", "git", "config"),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
	}
	if runtime.GOOS == "windows" {
		values = append(values, "USERPROFILE="+home, "APPDATA="+filepath.Join(home, "AppData", "Roaming"), "LOCALAPPDATA="+filepath.Join(home, "AppData", "Local"))
	}
	return values
}

func (launcher *rejectingNativeAgentLauncher) PrepareForeground(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
	launcher.foreground++
	return nil, ErrNativeAgentLauncherUnavailable
}

func (launcher *rejectingNativeAgentLauncher) PrepareBackground(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
	launcher.background++
	return nil, ErrNativeAgentLauncherUnavailable
}

func TestNativeAgentRequestRequiresMatchingIdentityAndRootedWorkspace(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	agentRoot := t.TempDir()
	cwd := filepath.Join(root, "src")
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	identity := AgentIdentity{ID: "agent_aabbccddeeff0022", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	request := AgentProcessRequest{WorkspaceID: "workspace-fixture", WorkspaceRoot: root, CWD: root, AgentRoot: agentRoot, Identity: identity}
	command := exec.CommandContext(ctx, "go", "version")
	command.Dir = root
	command.Env = nativeWorkerTestEnvironment(agentRoot)
	if err := validateNativeAgentRequest(ctx, request, command); err != nil {
		t.Fatalf("valid native request rejected: %v", err)
	}
	for _, item := range []struct {
		name    string
		ctx     context.Context
		request AgentProcessRequest
		command *exec.Cmd
	}{
		{"missing-identity", context.Background(), request, command},
		{"mismatched-identity", ctx, AgentProcessRequest{WorkspaceID: request.WorkspaceID, WorkspaceRoot: root, CWD: root, AgentRoot: agentRoot, Identity: AgentIdentity{ID: "agent_0011223344556677", Generation: 1}}, command},
		{"missing-workspace", ctx, AgentProcessRequest{WorkspaceRoot: root, CWD: root, AgentRoot: agentRoot, Identity: identity}, command},
		{"non-absolute-root", ctx, AgentProcessRequest{WorkspaceID: request.WorkspaceID, WorkspaceRoot: ".", CWD: root, AgentRoot: agentRoot, Identity: identity}, command},
		{"cwd-outside-root", ctx, AgentProcessRequest{WorkspaceID: request.WorkspaceID, WorkspaceRoot: cwd, CWD: root, AgentRoot: agentRoot, Identity: identity}, command},
		{"missing-agent-root", ctx, AgentProcessRequest{WorkspaceID: request.WorkspaceID, WorkspaceRoot: root, CWD: root, Identity: identity}, command},
		{"overlap-agent-root", ctx, AgentProcessRequest{WorkspaceID: request.WorkspaceID, WorkspaceRoot: root, CWD: root, AgentRoot: root, Identity: identity}, command},
		{"nested-agent-root", ctx, AgentProcessRequest{WorkspaceID: request.WorkspaceID, WorkspaceRoot: root, CWD: root, AgentRoot: cwd, Identity: identity}, command},
		{"nil-command", ctx, request, nil},
		{"empty-command", ctx, request, &exec.Cmd{Dir: root}},
	} {
		t.Run(item.name, func(t *testing.T) {
			if err := validateNativeAgentRequest(item.ctx, item.request, item.command); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
				t.Fatalf("unsafe native request did not fail closed: %v", err)
			}
		})
	}
}

func TestNativeWorkerEnvironmentRejectsHostRootAndAmbiguousVariables(t *testing.T) {
	root := t.TempDir()
	valid := nativeWorkerTestEnvironment(root)
	if err := validateNativeAgentEnvironment(root, valid); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		values []string
	}{
		{"empty", nil},
		{"host-home", append(append([]string(nil), valid...), "HOME="+t.TempDir())},
		{"duplicate-case", append(append([]string(nil), valid...), "home="+filepath.Join(root, "home"))},
		{"host-config", append(append([]string(nil), valid...), "CM_CONFIG_DIR="+t.TempDir())},
		{"bad-git-policy", append(append([]string(nil), valid...), "GIT_CONFIG_NOSYSTEM=0")},
		{"malformed", append(append([]string(nil), valid...), "BROKEN")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := validateNativeAgentEnvironment(root, tc.values); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
				t.Fatalf("unsafe native environment passed: %v", err)
			}
		})
	}
}

func TestNativeAgentLauncherRefusalDoesNotUseLegacyProcessProvider(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	launcher := &rejectingNativeAgentLauncher{}
	if err := manager.SetNativeAgentLauncher(launcher); err != nil {
		t.Fatal(err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	agent := agentTestContext("agent_ffeeddccbbaa0088", 1)
	cleanupRejectedNativeAgentFixture(t, agent)
	if _, err := processes.Start(agent, workspaceID, "echo forbidden"); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("native launcher refusal did not fail closed: %v", err)
	}
	if launcher.background != 1 {
		t.Fatalf("native launcher was not consulted: %d", launcher.background)
	}
	if info, err := processes.StatusContext(agent, workspaceID, ""); err != nil || len(info) != 0 {
		t.Fatalf("rejected native process was registered: %v %#v", err, info)
	}
}

func TestNativeAgentLauncherRefusalDoesNotUseLegacyForegroundProvider(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	launcher := &rejectingNativeAgentLauncher{}
	if err := manager.SetNativeAgentLauncher(launcher); err != nil {
		t.Fatal(err)
	}
	agent := agentTestContext("agent_abcdefabcdef0088", 1)
	cleanupRejectedNativeAgentFixture(t, agent)
	if _, err := manager.Exec(agent, workspaceID, "echo forbidden"); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("native foreground refusal did not fail closed: %v", err)
	}
	if launcher.foreground != 1 {
		t.Fatalf("native foreground launcher was not consulted: %d", launcher.foreground)
	}
}

func TestNativeLauncherCannotBypassWorkspaceCommandAuthorization(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	launcher := &rejectingNativeAgentLauncher{}
	if err := manager.SetNativeAgentLauncher(launcher); err != nil {
		t.Fatal(err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	agent := agentTestContext("agent_abcdefabcdef8899", 1)
	outside := filepath.Join(t.TempDir(), "escape.txt")
	command := "echo forbidden > " + outside
	if _, err := manager.Exec(agent, workspaceID, command); err == nil {
		t.Fatal("managed native foreground accepted an unauthorized workspace write")
	}
	if _, err := processes.Start(agent, workspaceID, command); err == nil {
		t.Fatal("managed native background accepted an unauthorized workspace write")
	}
	if launcher.foreground != 0 || launcher.background != 0 {
		t.Fatalf("native launcher received unauthorized commands: foreground=%d background=%d", launcher.foreground, launcher.background)
	}
	if _, err := os.Stat(outside); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unauthorized native command modified the host: %v", err)
	}
}
