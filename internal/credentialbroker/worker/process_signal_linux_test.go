//go:build linux

package worker

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"
)

type processSignalChild struct {
	command *exec.Cmd
	done    chan struct{}
	err     error
}

func startProcessSignalChild(t *testing.T, ignore bool, credential *syscall.Credential) *processSignalChild {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	inputReader, inputWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	outputReader, outputWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); inputReader.Close(); inputWriter.Close(); outputReader.Close(); outputWriter.Close() })
	trap := "exit 23"
	if ignore {
		trap = ""
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", "trap '"+trap+"' TERM; printf 'ready\\n'; read line; exit 24")
	cmd.Env = []string{"CM_CONFIG_DIR=" + os.Getenv("CM_CONFIG_DIR")}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = inputReader, outputWriter, outputWriter
	if credential != nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: credential}
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	child := &processSignalChild{command: cmd, done: make(chan struct{})}
	go func() {
		child.err = cmd.Wait()
		close(child.done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-child.done:
		case <-time.After(2 * time.Second):
			t.Error("signal test child did not reap")
		}
	})
	if err := outputReader.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	var ready [6]byte
	if _, err := io.ReadFull(outputReader, ready[:]); err != nil || string(ready[:]) != "ready\n" {
		t.Fatalf("signal test child was not ready: %q %v", ready, err)
	}
	return child
}

func waitProcessSignalChild(t *testing.T, child *processSignalChild, code int) {
	t.Helper()
	select {
	case <-child.done:
		if child.command.ProcessState == nil || child.command.ProcessState.ExitCode() != code {
			t.Fatalf("signal exit evidence lost: state=%v err=%v", child.command.ProcessState, child.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("signal test child did not exit")
	}
}

func TestProcessChildGracefulSignalPreservesTrapExitAndCannotSignalAfterWait(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	child := startProcessSignalChild(t, false, nil)
	if err := terminateProcessChild(child.command.Process); err != nil {
		t.Fatal(err)
	}
	waitProcessSignalChild(t, child, 23)
	sentinel := startProcessSignalChild(t, false, nil)
	if err := terminateProcessChild(child.command.Process); !errors.Is(err, os.ErrProcessDone) {
		t.Fatalf("reaped child handle remained signalable: %v", err)
	}
	select {
	case <-sentinel.done:
		t.Fatal("old child handle signalled an unrelated child")
	default:
	}
	if err := terminateProcessChild(sentinel.command.Process); err != nil {
		t.Fatal(err)
	}
	waitProcessSignalChild(t, sentinel, 23)
}

func TestProcessChildGracefulSignalDoesNotKillIgnoringChild(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	child := startProcessSignalChild(t, true, nil)
	if err := terminateProcessChild(child.command.Process); err != nil {
		t.Fatal(err)
	}
	select {
	case <-child.done:
		t.Fatalf("graceful request killed an ignoring child: %v", child.err)
	case <-time.After(50 * time.Millisecond):
	}
	if err := child.command.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	waitProcessSignalChild(t, child, -1)
}

func TestProcessChildConcurrentGracefulSignalAndWaitRetainExitEvidence(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	child := startProcessSignalChild(t, false, nil)
	var calls sync.WaitGroup
	for range 16 {
		calls.Go(func() {
			if err := terminateProcessChild(child.command.Process); err != nil && !errors.Is(err, os.ErrProcessDone) {
				t.Error(err)
			}
		})
	}
	calls.Wait()
	waitProcessSignalChild(t, child, 23)
}

func TestWorkerProcessSignalRejectsUnprivilegedCallerWithoutChangingCredentials(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Geteuid() == 0 {
		t.Skip("requires an unprivileged caller")
	}
	child := startProcessSignalChild(t, false, nil)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	before, err := readProcessSignalIdentity()
	if err != nil {
		t.Fatal(err)
	}
	if err := signalWorkerProcess(t.Context(), child.command.Process, uint32(os.Getuid()), uint32(os.Getgid())); !errors.Is(err, ErrIdentity) {
		t.Fatalf("unprivileged helper gained signal authority: %v", err)
	}
	after, err := readProcessSignalIdentity()
	if err != nil || before.uids != after.uids || before.gids != after.gids || before.fsuid != after.fsuid || before.fsgid != after.fsgid ||
		before.caps != after.caps || !slices.Equal(before.groups, after.groups) {
		t.Fatal("rejected helper call altered credentials")
	}
	if err := terminateProcessChild(child.command.Process); err != nil {
		t.Fatal(err)
	}
	waitProcessSignalChild(t, child, 23)
}

func TestWorkerProcessSignalRestoresRestrictedHelperCredentials(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if verifyProcessLaunchRuntime() != nil {
		t.Skip("requires the provisioned root helper runtime and exact restricted capability set")
	}
	child := startProcessSignalChild(t, false, &syscall.Credential{Uid: 65534, Gid: 65534, Groups: []uint32{}})
	before, err := readProcessSignalIdentity()
	if err != nil {
		t.Fatal(err)
	}
	if err := signalWorkerProcess(t.Context(), child.command.Process, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	after, err := readProcessSignalIdentity()
	if err != nil || before.uids != after.uids || before.gids != after.gids || before.fsuid != after.fsuid || before.fsgid != after.fsgid ||
		before.caps != after.caps || !slices.Equal(before.groups, after.groups) {
		t.Fatal("worker signal did not restore the helper identity")
	}
	waitProcessSignalChild(t, child, 23)
}
