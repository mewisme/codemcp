//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

type unixCheckedWorkerAuthorityFixture struct {
	nativeWorkerAuthorityFixture
}

func (unixCheckedWorkerAuthorityFixture) Check(ctx context.Context) error {
	return ctx.Err()
}

func TestUnixNativeWorkerConstructorRejectsBrokerWithoutPreflight(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	launcher, err := NewOSNativeWorkerLauncher(
		NativeWorkerPrincipal{UserID: 65534, GroupID: 65534},
		nativeWorkerAuthorityFixture{},
	)
	if launcher != nil || !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("worker launcher accepted an unverifiable broker: %T %v", launcher, err)
	}
}

func TestUnixNativeWorkerCommandUsesDistinctPrincipalAndClearsSupplementalGroups(t *testing.T) {
	root := t.TempDir()
	agentRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	uid, gid := uint32(65534), uint32(65534)
	if uid == uint32(os.Geteuid()) {
		uid--
	}
	principal := NativeWorkerPrincipal{UserID: uid, GroupID: gid}
	identity := AgentIdentity{ID: "agent_aabbccddeeff0044", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	request := AgentProcessRequest{WorkspaceID: "workspace-test", WorkspaceRoot: root, CWD: root, AgentRoot: agentRoot, Identity: identity}
	denied := errors.New("protected broker is not ready")
	launcher, err := NewOSNativeWorkerLauncher(principal, unixCheckedWorkerAuthorityFixture{nativeWorkerAuthorityFixture: nativeWorkerAuthorityFixture{
		authorize: func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error { return denied },
	}})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, "sh", "-c", "exit 0")
	cmd.Dir = root
	cmd.Env = nativeWorkerTestEnvironment(agentRoot)
	if wrapped, err := launcher.PrepareForeground(ctx, request, cmd); wrapped != nil || !errors.Is(err, denied) {
		t.Fatalf("unready broker attempted native execution: %T %v", wrapped, err)
	}
	if cmd.SysProcAttr != nil && cmd.SysProcAttr.Credential != nil {
		t.Fatal("denied request installed a worker credential")
	}
	launcher, err = NewOSNativeWorkerLauncher(principal, unixCheckedWorkerAuthorityFixture{nativeWorkerAuthorityFixture: nativeWorkerAuthorityFixture{
		authorize: func(_ context.Context, _ AgentProcessRequest, requested NativeWorkerPrincipal) error {
			if requested != principal {
				return errors.New("unexpected native worker principal")
			}
			return nil
		},
	}})
	if err != nil {
		t.Fatal(err)
	}
	wrapped, err := launcher.PrepareForeground(ctx, request, cmd)
	if wrapped != nil || !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("operator-owned private HOME was accepted for another UID: cmd=%T err=%v", wrapped, err)
	}
	if cmd.SysProcAttr != nil && cmd.SysProcAttr.Credential != nil {
		t.Fatal("inaccessible private HOME still allowed process preparation")
	}
	if err := prepareOSNativeWorkerCommand(cmd, principal); err != nil {
		t.Fatal(err)
	}
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.Credential == nil {
		t.Fatal("native launcher did not prepare an OS-credential-bound process")
	}
	credential := cmd.SysProcAttr.Credential
	if credential.Uid != uid || credential.Gid != gid || credential.NoSetGroups || len(credential.Groups) != 0 {
		t.Fatalf("native worker would inherit privileges: %#v", credential)
	}
	if _, err := launcher.PrepareBackground(ctx, request, cmd); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("worker command credential was allowed to be overwritten: %v", err)
	}
}

func TestUnixNativeWorkerRefusesCredentialMutationBeforeStart(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	for _, mutate := range []struct {
		name   string
		change func(*exec.Cmd)
	}{
		{name: "replace-uid", change: func(cmd *exec.Cmd) { cmd.SysProcAttr.Credential.Uid = 0 }},
		{name: "supplemental-groups", change: func(cmd *exec.Cmd) { cmd.SysProcAttr.Credential.Groups = []uint32{0} }},
		{name: "skip-group-reset", change: func(cmd *exec.Cmd) { cmd.SysProcAttr.Credential.NoSetGroups = true }},
		{name: "remove-credential", change: func(cmd *exec.Cmd) { cmd.SysProcAttr.Credential = nil }},
	} {
		t.Run(mutate.name, func(t *testing.T) {
			cmd := exec.Command("go", "version")
			if err := prepareOSNativeWorkerCommand(cmd, NativeWorkerPrincipal{UserID: 65534, GroupID: 65534}); err != nil {
				t.Fatal(err)
			}
			process := newNativeWorkerProcess(cmd)
			mutate.change(cmd)
			if err := process.Start(); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
				t.Fatalf("credential change reached OS launch: %v", err)
			}
			if cmd.Process != nil {
				t.Fatal("invalid native credentials started a child")
			}
		})
	}
}

func TestUnixNativeWorkerRejectsSymlinkedPrivateSubdirectory(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "home"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "home", ".cm")); err != nil {
		t.Fatal(err)
	}
	// Exercise the directory validator independently of principal separation.
	principal := NativeWorkerPrincipal{UserID: uint32(os.Geteuid()), GroupID: uint32(os.Getegid())}
	request := AgentProcessRequest{AgentRoot: root}
	if err := validateOSNativeWorkerResources(context.Background(), request, principal, nil); err == nil {
		t.Fatal("symlinked worker configuration directory passed native validation")
	}
}

func TestUnixAgentPrivateStateCleanupRetainsFailedRootForRetry(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can remove protected directories regardless of mode")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	identity := AgentIdentity{ID: "agent_1122334455667788", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(root, "home", ".cache")
	if err := os.WriteFile(filepath.Join(directory, "retained"), []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(directory, 0500); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = os.Chmod(directory, 0700)
		_ = CleanupAgentShellEnvironment(identity)
	}()
	if err := CleanupAgentShellEnvironment(identity); err == nil {
		t.Fatal("inaccessible native worker private state was reported cleaned")
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("cleanup discarded live worker state after an error: %v", err)
	}
	if err := os.Chmod(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := CleanupAgentShellEnvironment(identity); err != nil {
		t.Fatalf("failed cleanup could not be retried: %v", err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("cleanup left private state after retry: %v", err)
	}
}
