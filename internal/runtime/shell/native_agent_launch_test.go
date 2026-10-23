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

func TestNativeLauncherInstallRequiresPreflightAndBrokerRootRelease(t *testing.T) {
	manager, _, _ := newShellTestManager(t)
	if err := manager.SetNativeAgentLauncher(nativeLauncherWithoutBrokerLifecycle{}); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("installed a native launcher without admission and root-release contracts: %v", err)
	}
	if manager.nativeAgentLauncher() != nil {
		t.Fatal("unsafe native launcher changed active managed shell dispatch")
	}
}

func (*rejectingNativeAgentLauncher) CheckNativeAdmission(ctx context.Context) error {
	return ctx.Err()
}

func (*rejectingNativeAgentLauncher) ReleaseNativeWorkerRoot(context.Context, AgentIdentity, string) error {
	return ErrNativeAgentLauncherUnavailable
}

func cleanupRejectedNativeAgentFixture(t *testing.T, ctx context.Context) {
	t.Helper()
	identity, ok := AgentIdentityFromContext(ctx)
	if !ok {
		t.Fatal("test agent identity is missing")
	}
	t.Cleanup(func() {
		root, err := ensureAgentEnvironmentRoot(identity)
		if err != nil {
			return
		}
		if err := os.RemoveAll(root); err != nil {
			t.Errorf("remove rejected fixture root: %v", err)
			return
		}
		if err := ConfirmReleasedNativeAgentRoot(identity, root); err != nil {
			t.Errorf("forget rejected fixture root: %v", err)
		}
	})
}

type nativeWorkerReadinessFunc func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error

type nativeWorkerVerifiedAccessFixture struct {
	check func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
}

type nativeWorkerAuthorityFixture struct {
	authorize func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
	provision func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
	verify    func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
	cleanup   func(context.Context, AgentIdentity, string, NativeWorkerPrincipal) error
}

func (fixture nativeWorkerAuthorityFixture) ProvisionNativeWorkerRoot(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	if fixture.provision != nil {
		return fixture.provision(ctx, request, principal)
	}
	return nil
}

func (fixture nativeWorkerAuthorityFixture) AuthorizeNativeWorker(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	if fixture.authorize != nil {
		return fixture.authorize(ctx, request, principal)
	}
	return nil
}

func (fixture nativeWorkerAuthorityFixture) VerifyNativeWorkerAccess(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	if fixture.verify != nil {
		return fixture.verify(ctx, request, principal)
	}
	return nil
}

func (fixture nativeWorkerAuthorityFixture) ReleaseNativeWorkerResources(ctx context.Context, identity AgentIdentity, root string, principal NativeWorkerPrincipal) error {
	if fixture.cleanup != nil {
		return fixture.cleanup(ctx, identity, root, principal)
	}
	return errors.New("worker root release was not provisioned")
}

func (fixture nativeWorkerVerifiedAccessFixture) AuthorizeNativeWorker(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error {
	return nil
}

func (fixture nativeWorkerVerifiedAccessFixture) VerifyNativeWorkerAccess(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	return fixture.check(ctx, request, principal)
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

func (check nativeWorkerReadinessFunc) AuthorizeNativeWorker(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	return check(ctx, request, principal)
}

func TestOSNativeWorkerLauncherRequiresIndependentReadiness(t *testing.T) {
	if launcher, err := NewOSNativeWorkerLauncher(NativeWorkerPrincipal{}, nil); launcher != nil || !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("missing readiness was accepted: launcher=%T err=%v", launcher, err)
	}
	if launcher, err := NewOSNativeWorkerLauncher(NativeWorkerPrincipal{}, nativeWorkerReadinessFunc(func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error { return nil })); launcher != nil || !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("invalid OS worker principal was accepted: launcher=%T err=%v", launcher, err)
	}
}

func TestNativeWorkerAccessVerificationMustBeProvidedByProtectedBroker(t *testing.T) {
	request := AgentProcessRequest{WorkspaceID: "workspace-scope"}
	principal := NativeWorkerPrincipal{UserID: 65534, GroupID: 65534}
	withoutVerifier := nativeWorkerReadinessFunc(func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error {
		return nil
	})
	if err := verifyNativeWorkerAccess(context.Background(), request, principal, withoutVerifier); err == nil {
		t.Fatal("native worker admitted without independent broker access verification")
	}
	denied := errors.New("worker can access operator credential state")
	seen := 0
	verifier := nativeWorkerVerifiedAccessFixture{check: func(_ context.Context, got AgentProcessRequest, gotPrincipal NativeWorkerPrincipal) error {
		seen++
		if got.WorkspaceID != request.WorkspaceID || gotPrincipal != principal {
			return errors.New("broker received a different native worker scope")
		}
		return denied
	}}
	for range 2 {
		if err := verifyNativeWorkerAccess(context.Background(), request, principal, verifier); !errors.Is(err, denied) {
			t.Fatalf("broker credential-access denial was not preserved: %v", err)
		}
	}
	if seen != 2 {
		t.Fatalf("native access verifier was not consulted per attempt: %d", seen)
	}
}

func TestNativeRootProvisioningRequiresPriorBrokerAuthorization(t *testing.T) {
	workspace := t.TempDir()
	agentRoot := t.TempDir()
	identity := AgentIdentity{ID: "agent_abcd1122eeff3344", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	request := AgentProcessRequest{
		WorkspaceID: "workspace-test", WorkspaceRoot: workspace,
		CWD: workspace, AgentRoot: agentRoot, Identity: identity,
	}
	command := exec.CommandContext(ctx, "go", "version")
	command.Dir = workspace
	command.Env = nativeWorkerTestEnvironment(agentRoot)
	provisioned := 0
	denied := errors.New("broker principal grant is denied")
	launcher := &osNativeWorkerLauncher{readiness: nativeWorkerAuthorityFixture{
		authorize: func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error { return denied },
		provision: func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error {
			provisioned++
			return nil
		},
	}}
	if isolation, err := launcher.PrepareForeground(ctx, request, command); isolation != nil || !errors.Is(err, denied) {
		t.Fatalf("denied broker grant did not prevent native provisioning: isolation=%T err=%v", isolation, err)
	}
	if provisioned != 0 {
		t.Fatal("broker changed private root ownership before authorizing agent")
	}
	provisionErr := errors.New("worker ACLs cannot be safely provisioned")
	launcher.readiness = nativeWorkerAuthorityFixture{
		provision: func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error {
			provisioned++
			return provisionErr
		},
	}
	if isolation, err := launcher.PrepareForeground(ctx, request, command); isolation != nil || !errors.Is(err, provisionErr) {
		t.Fatalf("provisioning failure was ignored: isolation=%T err=%v", isolation, err)
	}
	if provisioned != 1 || command.Process != nil {
		t.Fatalf("failed provisioning started a native worker or skipped broker: calls=%d process=%v", provisioned, command.Process)
	}
}

func TestNativeWorkerAdmissionRechecksRevokedGrantImmediatelyBeforeStart(t *testing.T) {
	workspace := t.TempDir()
	agentRoot := t.TempDir()
	identity := AgentIdentity{ID: "agent_13579bdf2468ace0", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	request := AgentProcessRequest{
		WorkspaceID: "workspace-test", WorkspaceRoot: workspace,
		CWD: workspace, AgentRoot: agentRoot, Identity: identity,
	}
	command := exec.CommandContext(ctx, "go", "version")
	command.Dir = workspace
	command.Env = nativeWorkerTestEnvironment(agentRoot)
	revoked := errors.New("protected broker generation was revoked")
	checks := 0
	launcher := &osNativeWorkerLauncher{readiness: nativeWorkerAuthorityFixture{
		authorize: func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error {
			checks++
			return revoked
		},
	}}
	admission := launcher.admission(ctx, request, command)
	if err := admission.Start(); !errors.Is(err, revoked) {
		t.Fatalf("native process was accepted after broker revocation: %v", err)
	}
	if checks != 1 || command.Process != nil {
		t.Fatalf("revoked worker created a process or skipped readiness: checks=%d process=%v", checks, command.Process)
	}
	if err := admission.Start(); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("revoked native admission was reusable: %v", err)
	}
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
