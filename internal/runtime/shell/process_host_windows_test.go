//go:build windows

package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	"golang.org/x/sys/windows"
)

func TestWindowsHostLifecycleJobClosesDescendants(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	ready := filepath.Join(t.TempDir(), "grandchild-pid")
	command := exec.CommandContext(context.Background(), windowsTestExecutable(t), "-test.run=^TestWindowsJobChild$")
	command.Env = append(os.Environ(), "CM_NATIVE_JOB_CHILD=1", "CM_NATIVE_JOB_READY="+ready)
	configureCommandLifecycle(command)
	lifecycle, err := newHostProcessLifecycle(command)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = lifecycle.Close()
		if command.Process != nil && command.ProcessState == nil {
			_ = command.Process.Kill()
			_ = command.Wait()
		}
	}()
	if err := lifecycle.Start(); err != nil {
		t.Fatalf("trusted Windows host process did not receive a job before launch: %v", err)
	}
	var grandchildPID uint64
	until := time.Now().Add(5 * time.Second)
	for time.Now().Before(until) {
		data, readErr := os.ReadFile(ready)
		if readErr == nil {
			grandchildPID, err = strconv.ParseUint(string(data), 10, 32)
			if err != nil {
				t.Fatal(err)
			}
			break
		}
		if !errors.Is(readErr, os.ErrNotExist) {
			t.Fatal(readErr)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if grandchildPID == 0 {
		t.Fatal("trusted Windows child never launched its descendant")
	}
	grandchild, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(grandchildPID))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(grandchild)
	if state, err := windows.WaitForSingleObject(grandchild, 0); err != nil || state != uint32(windows.WAIT_TIMEOUT) {
		t.Fatalf("Windows descendant ended before job cleanup: state=%d err=%v", state, err)
	}
	if err := lifecycle.Close(); err != nil {
		t.Fatalf("trusted Windows job cleanup failed: %v", err)
	}
	if err := lifecycle.Close(); err != nil {
		t.Fatalf("trusted Windows job cleanup not idempotent: %v", err)
	}
	if state, err := windows.WaitForSingleObject(grandchild, 5000); err != nil || state != uint32(windows.WAIT_OBJECT_0) {
		t.Fatalf("Windows job left a descendant alive: state=%d err=%v", state, err)
	}
	_ = command.Wait()
	if command.ProcessState == nil || !command.ProcessState.Exited() {
		t.Fatal("Windows job leader was not reaped after cleanup")
	}
}

func TestWindowsHostLifecycleCancellationStopsJob(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	command := exec.CommandContext(ctx, windowsTestExecutable(t), "-test.run=^TestWindowsJobChild$")
	command.Env = append(os.Environ(), "CM_NATIVE_JOB_CHILD=1", "CM_NATIVE_JOB_READY=")
	configureCommandLifecycle(command)
	lifecycle, err := newHostProcessLifecycle(command)
	if err != nil {
		t.Fatal(err)
	}
	if err := lifecycle.Start(); err != nil {
		t.Fatal(err)
	}
	cancel()
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("canceled Windows job process was not reaped")
	}
	if err := lifecycle.Close(); err != nil {
		t.Fatalf("canceled Windows Job Object leaked resources: %v", err)
	}
}

func TestWindowsHostLifecycleRejectsUnsafeLaunchFlags(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	command := exec.CommandContext(context.Background(), windowsTestExecutable(t), "-test.run=^TestWindowsJobChild$")
	command.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS}
	lifecycle, err := newHostProcessLifecycle(command)
	if err != nil {
		t.Fatal(err)
	}
	if err := lifecycle.Start(); err == nil || command.Process != nil {
		t.Fatalf("trusted Windows process accepted unsupported creation flags: %v", err)
	}
	if err := lifecycle.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsHostLifecycleClosesOwnedJobHandle(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	command := exec.CommandContext(context.Background(), windowsTestExecutable(t), "-test.run=^TestWindowsJobChild$")
	command.Env = append(os.Environ(), "CM_NATIVE_JOB_CHILD=1", "CM_NATIVE_JOB_READY=")
	configureCommandLifecycle(command)
	lifecycle, err := newHostProcessLifecycle(command)
	if err != nil {
		t.Fatal(err)
	}
	process := lifecycle.(*windowsHostProcess)
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	job := process.job
	if job == 0 {
		t.Fatal("trusted Windows process started without an owned job")
	}
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
	if err := windows.TerminateJobObject(job, 1); !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("trusted Windows job handle remained valid: %v", err)
	}
	_ = command.Wait()
	if err := process.Start(); err == nil {
		t.Fatal("closed Windows host lifecycle allowed another launch")
	}
}
