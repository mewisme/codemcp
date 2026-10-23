package shell

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

type foregroundIsolationFixture struct {
	cmd            *exec.Cmd
	startErr       error
	terminateErr   error
	closeErr       error
	terminateCalls int
	closeCalls     int
}

type reapedBeforeStartReturnsIsolation struct {
	cmd            *exec.Cmd
	startErr       error
	terminateCalls int
	closeCalls     int
}

func (fixture *reapedBeforeStartReturnsIsolation) Start() error {
	if err := fixture.cmd.Start(); err != nil {
		return err
	}
	if err := fixture.cmd.Wait(); err != nil {
		return err
	}
	return fixture.startErr
}

func (fixture *reapedBeforeStartReturnsIsolation) Terminate(bool) error {
	fixture.terminateCalls++
	return errors.New("worker already reaped and cannot be terminated twice")
}

func (fixture *reapedBeforeStartReturnsIsolation) Close() error {
	fixture.closeCalls++
	return nil
}

func TestNativeForegroundStartFailureAfterInternalReapDoesNotWaitTwice(t *testing.T) {
	command := nativeForegroundFixtureCommand(t, false)
	startErr := errors.New("worker failed admission after internal reap")
	isolation := &reapedBeforeStartReturnsIsolation{cmd: command, startErr: startErr}
	runErr, truncated, cleanupErr := runNativeForegroundCommand(command, isolation)
	if truncated {
		t.Fatal("reaped native worker incorrectly reported output truncation")
	}
	if !errors.Is(runErr, startErr) || cleanupErr != nil {
		t.Fatalf("reaped native worker was treated as a live process: run=%v cleanup=%v", runErr, cleanupErr)
	}
	if isolation.terminateCalls != 0 || isolation.closeCalls != 1 {
		t.Fatalf("native worker lifecycle was finalized incorrectly: terminate=%d close=%d", isolation.terminateCalls, isolation.closeCalls)
	}
}

func (fixture *foregroundIsolationFixture) Start() error {
	if fixture.startErr != nil {
		return fixture.startErr
	}
	return fixture.cmd.Start()
}

func (fixture *foregroundIsolationFixture) Terminate(bool) error {
	fixture.terminateCalls++
	return fixture.terminateErr
}

func (fixture *foregroundIsolationFixture) Close() error {
	fixture.closeCalls++
	return fixture.closeErr
}

func TestNativeForegroundProcessChild(t *testing.T) {
	if os.Getenv("CM_NATIVE_FOREGROUND_CHILD") != "1" {
		return
	}
	if os.Getenv("CM_NATIVE_FOREGROUND_SPAWN_GRANDCHILD") == "1" {
		grandchild := exec.Command(os.Args[0], "-test.run=^TestNativeForegroundProcessGrandchild$")
		grandchild.Env = append(os.Environ(), "CM_NATIVE_FOREGROUND_GRANDCHILD=1")
		grandchild.Stdout, grandchild.Stderr = os.Stdout, os.Stderr
		if err := grandchild.Start(); err != nil {
			os.Exit(8)
		}
	}
	if os.Getenv("CM_NATIVE_FOREGROUND_FAIL") == "1" {
		os.Exit(7)
	}
}

func TestNativeForegroundProcessGrandchild(t *testing.T) {
	if os.Getenv("CM_NATIVE_FOREGROUND_GRANDCHILD") == "1" {
		time.Sleep(350 * time.Millisecond)
	}
}

func nativeForegroundFixtureCommand(t *testing.T, fail bool) *exec.Cmd {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-test.run=^TestNativeForegroundProcessChild$")
	cmd.Env = append(os.Environ(), "CM_NATIVE_FOREGROUND_CHILD=1")
	if fail {
		cmd.Env = append(cmd.Env, "CM_NATIVE_FOREGROUND_FAIL=1")
	}
	return cmd
}

func TestNativeForegroundProcessAlwaysClosesLifecycle(t *testing.T) {
	for _, tc := range []struct {
		name       string
		failChild  bool
		startErr   error
		cleanupErr error
	}{
		{name: "success"},
		{name: "exit-error", failChild: true},
		{name: "start-error", startErr: errors.New("start rejected")},
		{name: "cleanup-error", cleanupErr: errors.New("stop rejected")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := nativeForegroundFixtureCommand(t, tc.failChild)
			fixture := &foregroundIsolationFixture{cmd: cmd, startErr: tc.startErr, terminateErr: tc.cleanupErr}
			runErr, truncated, cleanupErr := runNativeForegroundCommand(cmd, fixture)
			if truncated {
				t.Fatal("ordinary native foreground command unexpectedly truncated output")
			}
			if fixture.terminateCalls != 1 || fixture.closeCalls != 1 {
				t.Fatalf("native process lifecycle not finalized: termination=%d close=%d", fixture.terminateCalls, fixture.closeCalls)
			}
			if tc.startErr != nil && !errors.Is(runErr, tc.startErr) {
				t.Fatalf("lost start failure: %v", runErr)
			}
			if tc.failChild {
				var exitErr *exec.ExitError
				if !errors.As(runErr, &exitErr) || exitErr.ExitCode() != 7 {
					t.Fatalf("lost child exit status: %v", runErr)
				}
			}
			if tc.cleanupErr != nil && !errors.Is(cleanupErr, tc.cleanupErr) {
				t.Fatalf("lost native cleanup error: %v", cleanupErr)
			}
			if !tc.failChild && tc.startErr == nil && runErr != nil {
				t.Fatalf("unexpected native foreground failure: %v", runErr)
			}
			if tc.cleanupErr == nil && cleanupErr != nil {
				t.Fatalf("unexpected lifecycle cleanup failure: %v", cleanupErr)
			}
		})
	}
}

func TestNativeForegroundInheritedOutputPipePreservesLeaderExit(t *testing.T) {
	cmd := nativeForegroundFixtureCommand(t, false)
	cmd.Env = append(cmd.Env, "CM_NATIVE_FOREGROUND_SPAWN_GRANDCHILD=1")
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	cmd.WaitDelay = 25 * time.Millisecond
	fixture := &foregroundIsolationFixture{cmd: cmd}
	runErr, truncated, cleanupErr := runNativeForegroundCommand(cmd, fixture)
	if runErr != nil || cleanupErr != nil || !truncated {
		t.Fatalf("inherited pipe changed leader outcome or hid truncation: run=%v cleanup=%v truncated=%t", runErr, cleanupErr, truncated)
	}
	if fixture.terminateCalls != 1 || fixture.closeCalls != 1 {
		t.Fatalf("native foreground did not release process resources: terminate=%d close=%d", fixture.terminateCalls, fixture.closeCalls)
	}
}

func TestNativeForegroundInheritedOutputPipePreservesNonzeroExit(t *testing.T) {
	cmd := nativeForegroundFixtureCommand(t, true)
	cmd.Env = append(cmd.Env, "CM_NATIVE_FOREGROUND_SPAWN_GRANDCHILD=1")
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	cmd.WaitDelay = 25 * time.Millisecond
	fixture := &foregroundIsolationFixture{cmd: cmd}
	runErr, _, cleanupErr := runNativeForegroundCommand(cmd, fixture)
	var exitErr *exec.ExitError
	if !errors.As(runErr, &exitErr) || exitErr.ExitCode() != 7 || cleanupErr != nil {
		t.Fatalf("inherited pipe obscured nonzero leader status: run=%v cleanup=%v", runErr, cleanupErr)
	}
}
