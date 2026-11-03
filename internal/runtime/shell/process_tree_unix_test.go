//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func unixChildMarkerCommand(ctx context.Context, marker, ready string, keepLeader bool) *exec.Cmd {
	script := "(sleep 1; printf survived > " + strconv.Quote(marker) + ") & printf ready > " + strconv.Quote(ready) + ";"
	if keepLeader {
		script += " wait"
	}
	return exec.CommandContext(ctx, "sh", "-c", script)
}

func awaitUnixChildSpawn(t *testing.T, ready string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(ready); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("background descendant never reached the spawn barrier")
}

func TestUnixProcessTreeRejectsUnownedProcessGroup(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cmd := exec.Command("sh", "-c", "exit 0")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Wait()
	if err := signalCommandTree(cmd, true); err == nil || errors.Is(err, os.ErrProcessDone) {
		t.Fatalf("signaled a group not allocated for this child: %v", err)
	}
}

func TestUnixProcessTreeCancelKillsGrandchild(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	marker := filepath.Join(t.TempDir(), "survived")
	ready := filepath.Join(filepath.Dir(marker), "ready")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := unixChildMarkerCommand(ctx, marker, ready, true)
	configureCommandLifecycle(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	awaitUnixChildSpawn(t, ready)
	cancel()
	_ = cmd.Wait()
	time.Sleep(1100 * time.Millisecond)
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("context cancellation left a process-group child running: %v", err)
	}
}

func TestUnixHostCleanupKillsGroupAfterLeaderExit(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	marker := filepath.Join(t.TempDir(), "survived")
	ready := filepath.Join(filepath.Dir(marker), "ready")
	cmd := unixChildMarkerCommand(context.Background(), marker, ready, false)
	configureCommandLifecycle(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(ready); err != nil {
		t.Fatalf("descendant spawn was not confirmed: %v", err)
	}
	if err := signalCommandTree(cmd, true); err != nil && !errors.Is(err, os.ErrProcessDone) {
		t.Fatalf("cleanup failed after leader exit: %v", err)
	}
	time.Sleep(1100 * time.Millisecond)
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cleanup left an orphan in the owned process group: %v", err)
	}
}
