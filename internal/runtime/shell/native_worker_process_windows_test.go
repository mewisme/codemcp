//go:build windows

package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

type windowsWorkerAccessFixture struct {
	nativeWorkerReadinessFunc
	accessErr error
}

func (fixture windowsWorkerAccessFixture) VerifyNativeWorkerAccess(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error {
	return fixture.accessErr
}

func TestWindowsNativeWorkerNeedsExplicitBrokerACLVerification(t *testing.T) {
	root := t.TempDir()
	workspace := t.TempDir()
	for _, path := range []string{
		"home", "home/.cm", "home/.config", "home/.cache", "run", "tmp",
	} {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(path)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	request := AgentProcessRequest{WorkspaceRoot: workspace, CWD: workspace, AgentRoot: root}
	principal := NativeWorkerPrincipal{Token: 1}
	withoutACL := nativeWorkerReadinessFunc(func(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error { return nil })
	if err := verifyNativeWorkerAccess(context.Background(), request, principal, withoutACL); err == nil {
		t.Fatal("Windows worker allowed native execution without broker ACL verification")
	}
	denied := errors.New("operator credential root is accessible to worker")
	verifier := windowsWorkerAccessFixture{accessErr: denied}
	if err := verifyNativeWorkerAccess(context.Background(), request, principal, verifier); !errors.Is(err, denied) {
		t.Fatalf("broker ACL denial was not propagated: %v", err)
	}
}

func TestWindowsNativeWorkerRefusesUnbrokeredLaunch(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "cmd.exe", "/D", "/C", "exit 0")
	configureCommandLifecycle(cmd)
	process := newNativeWorkerProcess(cmd)
	defer process.Close()
	if err := process.Start(); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("unbrokered launch must fail closed: %v", err)
	}
	if cmd.Process != nil {
		t.Fatal("unbrokered worker started a process")
	}
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
	if err := process.Close(); err != nil {
		t.Fatalf("second Job Object close was not idempotent: %v", err)
	}
	if err := process.Start(); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("closed worker must not launch: %v", err)
	}
}

func TestWindowsNativeWorkerRejectsPrivilegeEscalation(t *testing.T) {
	allowed := windows.LUID{LowPart: 11}
	privileged := windows.LUID{LowPart: 12}
	for _, tc := range []struct {
		name       string
		privileges []windows.LUIDAndAttributes
		unsafe     bool
	}{
		{name: "no privileges"},
		{name: "disabled dangerous privilege", privileges: []windows.LUIDAndAttributes{{Luid: privileged}}, unsafe: true},
		{name: "disabled change-notify", privileges: []windows.LUIDAndAttributes{{Luid: allowed}}},
		{name: "enabled change-notify", privileges: []windows.LUIDAndAttributes{{Luid: allowed, Attributes: windows.SE_PRIVILEGE_ENABLED}}},
		{name: "enabled other privilege", privileges: []windows.LUIDAndAttributes{{Luid: privileged, Attributes: windows.SE_PRIVILEGE_ENABLED}}, unsafe: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateNativeWorkerPrivilegeAllowlist(tc.privileges, allowed)
			if (err != nil) != tc.unsafe {
				t.Fatalf("privilege admission: got %v, unsafe=%v", err, tc.unsafe)
			}
		})
	}
}

func TestWindowsNativeWorkerPrivateACLRejectsOtherIdentities(t *testing.T) {
	worker, err := windows.StringToSid("S-1-5-21-10-20-30-40")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		sddl   string
		unsafe bool
	}{
		{name: "worker only", sddl: "D:P(A;;GA;;;S-1-5-21-10-20-30-40)"},
		{name: "worker and system", sddl: "D:P(A;;GA;;;S-1-5-21-10-20-30-40)(A;;GA;;;SY)"},
		{name: "worker read only", sddl: "D:P(A;;GR;;;S-1-5-21-10-20-30-40)", unsafe: true},
		{name: "worker explicitly denied", sddl: "D:P(D;;GW;;;S-1-5-21-10-20-30-40)(A;;GA;;;S-1-5-21-10-20-30-40)", unsafe: true},
		{name: "everyone read", sddl: "D:P(A;;GA;;;S-1-5-21-10-20-30-40)(A;;GR;;;WD)", unsafe: true},
		{name: "administrator access", sddl: "D:P(A;;GA;;;S-1-5-21-10-20-30-40)(A;;GA;;;BA)", unsafe: true},
		{name: "system only", sddl: "D:P(A;;GA;;;SY)", unsafe: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sd, err := windows.SecurityDescriptorFromString(tc.sddl)
			if err != nil {
				t.Fatal(err)
			}
			acl, _, err := sd.DACL()
			if err != nil {
				t.Fatal(err)
			}
			err = validateNativeWorkerPrivateACL(acl, worker)
			if (err != nil) != tc.unsafe {
				t.Fatalf("worker private directory ACL: got %v, unsafe=%v", err, tc.unsafe)
			}
		})
	}
}

func TestWindowsNativeWorkerRejectsUnsafeProcessAttributes(t *testing.T) {
	for _, attr := range []syscall.SysProcAttr{
		{CreationFlags: windows.CREATE_BREAKAWAY_FROM_JOB},
		{CreationFlags: windows.DEBUG_PROCESS},
		{CreationFlags: windows.CREATE_NEW_CONSOLE},
		{ParentProcess: syscall.Handle(windows.CurrentProcess())},
		{AdditionalInheritedHandles: []syscall.Handle{syscall.Handle(windows.CurrentProcess())}},
	} {
		cmd := exec.Command("cmd.exe", "/D", "/C", "exit 0")
		cmd.SysProcAttr = &attr
		if err := prepareOSNativeWorkerCommand(cmd, NativeWorkerPrincipal{}); err == nil {
			t.Fatal("unsafe Windows process attribute was allowed")
		}
		if cmd.SysProcAttr.Token != 0 || cmd.Process != nil {
			t.Fatal("unsafe process attribute caused token assignment or process startup")
		}
	}
}

func TestWindowsNativeWorkerOwnsDuplicatedTokenUntilClose(t *testing.T) {
	var source windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_DUPLICATE|windows.TOKEN_QUERY, &source); err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	var duplicate windows.Token
	if err := windows.DuplicateTokenEx(source, windows.TOKEN_QUERY, nil, windows.SecurityImpersonation, windows.TokenPrimary, &duplicate); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{Token: syscall.Token(duplicate)}
	process := newNativeWorkerProcess(cmd)
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
	if err := process.Close(); err != nil {
		t.Fatalf("duplicate token close was not idempotent: %v", err)
	}
	if cmd.SysProcAttr.Token != 0 {
		t.Fatal("closed process retained an owned token")
	}
	if _, err := duplicate.GetTokenUser(); !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("duplicate token was not closed: %v", err)
	}
}

func TestWindowsNativeWorkerCancelDoesNotReenterStartLock(t *testing.T) {
	process := &nativeWorkerProcess{cmd: exec.Command("cmd.exe")}
	process.mu.Lock()
	result := make(chan error, 1)
	go func() { result <- process.cancelWorker() }()
	select {
	case err := <-result:
		if err != nil {
			t.Errorf("cancel request failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Error("cancel tried to reacquire the Start lock synchronously")
	}
	process.mu.Unlock()
	if !process.cancelRequested.Load() {
		t.Fatal("cancel request was not persisted while launch holds the lock")
	}
}
