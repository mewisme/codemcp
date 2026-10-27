//go:build linux || darwin

package worker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestWorkerProbeResultsRequireExactBoundedEvidence(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	got, err := decodeWorkerProbes([]byte("111\n000\n"), 2)
	if err != nil || len(got) != 2 || got[0] != "111" || got[1] != "000" {
		t.Fatalf("valid probe evidence rejected: %v %v", got, err)
	}
	for _, tc := range []struct {
		data  string
		count int
	}{{"", 0}, {"111\n", 129}, {"111\n", 2}, {"111", 1}, {"111\r\n", 1}, {"11x\n", 1}, {"111\nextra", 1}} {
		if _, err := decodeWorkerProbes([]byte(tc.data), tc.count); !errors.Is(err, ErrAccess) {
			t.Fatalf("ambiguous probe evidence accepted: %+v %v", tc, err)
		}
	}
}

func TestWorkerProbeCancellationDoesNotLeaveBlockedFIFOReaders(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	fifo := filepath.Join(t.TempDir(), "blocked")
	if err := unix.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", workerProbeScript, "worker-probe", fifo)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.WaitDelay = 100 * time.Millisecond
	if _, err := cmd.Output(); err == nil || !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		t.Fatalf("blocked probe did not cancel: %v", err)
	}
	fd, err := unix.Open(fifo, unix.O_WRONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err == nil {
		unix.Close(fd)
		t.Fatal("cancelled probe left a child blocked on the fixture FIFO")
	}
	if !errors.Is(err, unix.ENXIO) {
		t.Fatalf("inspect remaining FIFO readers: %v", err)
	}
}

func cleanupFixture(t *testing.T) (string, int, unixRootCleaner) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		t.Skip("unprivileged cleanup mechanics fixture")
	}
	path, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0755); err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { unix.Close(fd) })
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil {
		t.Fatal("read fixture inode")
	}
	cleaner := unixRootCleaner{controllerUID: uint32(os.Geteuid()), controllerGID: uint32(os.Getegid()),
		workerUID: uint32(os.Geteuid()), device: uint64(st.Dev)}
	cleaner.openChild = func(parent int, name string) (int, error) {
		var st unix.Stat_t
		if unix.Fstat(parent, &st) != nil || !privateWorkerDirectory(&st, cleaner.controllerUID, cleaner.controllerGID) {
			t.Error("child traversal began before its parent was sealed")
			return -1, ErrUnsafePath
		}
		return unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	}
	return path, fd, cleaner
}

func TestWorkerCleanupSealsParentsAndNeverFollowsExternalSymlinks(t *testing.T) {
	path, fd, cleaner := cleanupFixture(t)
	child := filepath.Join(path, "cache", "nested")
	if err := os.MkdirAll(child, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(child, "artifact"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "retained")
	if err := os.WriteFile(outside, []byte("retained"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(path, "external")); err != nil {
		t.Fatal(err)
	}
	remaining := 100
	if err := cleaner.removeContents(t.Context(), fd, 0, &remaining); err != nil {
		t.Fatal(err)
	}
	names, err := os.ReadDir(path)
	if err != nil || len(names) != 0 {
		t.Fatalf("worker contents retained: %v %v", names, err)
	}
	if data, err := os.ReadFile(outside); err != nil || string(data) != "retained" {
		t.Fatalf("external symlink target changed: %q %v", data, err)
	}
	if err := cleaner.removeContents(t.Context(), fd, 0, &remaining); err != nil {
		t.Fatalf("sealed cleanup retry failed: %v", err)
	}
}

func TestWorkerCleanupRetainsHardlinksAndHonorsCancellation(t *testing.T) {
	path, fd, cleaner := cleanupFixture(t)
	file := filepath.Join(path, "artifact")
	if err := os.WriteFile(file, []byte("retained"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(file, filepath.Join(path, "linked")); err != nil {
		t.Fatal(err)
	}
	remaining := 100
	if err := cleaner.removeContents(t.Context(), fd, 0, &remaining); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("hardlinked resource was deleted: %v", err)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := cleaner.removeContents(ctx, fd, 0, &remaining); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled cleanup proceeded: %v", err)
	}
}

func TestWorkerCleanupDoesNotAdoptControllerOwnedDescendants(t *testing.T) {
	path, fd, cleaner := cleanupFixture(t)
	child := filepath.Join(path, "foreign")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	retained := filepath.Join(child, "retained")
	if err := os.WriteFile(retained, []byte("retained"), 0600); err != nil {
		t.Fatal(err)
	}
	cleaner.workerUID++
	remaining := 100
	if err := cleaner.removeContents(t.Context(), fd, 0, &remaining); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("controller-owned subtree was adopted: %v", err)
	}
	if data, err := os.ReadFile(retained); err != nil || string(data) != "retained" {
		t.Fatalf("foreign subtree changed: %q %v", data, err)
	}
}
