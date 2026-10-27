//go:build linux

package worker

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func helperListenerLockDirectory(t *testing.T) (string, int) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dir := t.TempDir()
	fd, err := unix.Open(dir, unix.O_DIRECTORY|unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { unix.Close(fd) })
	return dir, fd
}

func TestHelperListenerLockSerializesRestart(t *testing.T) {
	dir, parent := helperListenerLockDirectory(t)
	first, err := lockHelperListenerAt(parent, "helper.sock")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	before, err := os.Stat(filepath.Join(dir, ".helper.sock.lock"))
	if err != nil {
		t.Fatal(err)
	}
	if second, err := lockHelperListenerAt(parent, "helper.sock"); err == nil {
		second.Close()
		t.Fatal("second listener acquired an active service lock")
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := lockHelperListenerAt(parent, "helper.sock")
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	after, err := os.Stat(filepath.Join(dir, ".helper.sock.lock"))
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("restart replaced the singleton lock inode: %v", err)
	}
}

func TestHelperListenerLockReleasedAfterProcessExit(t *testing.T) {
	if os.Getenv("CM_HELPER_LOCK_CHILD") == "1" {
		file := os.NewFile(3, "helper-lock-directory")
		defer file.Close()
		lock, err := lockHelperListenerAt(int(file.Fd()), "helper.sock")
		if err != nil {
			t.Fatal(err)
		}
		_ = lock
		os.Exit(0)
	}
	dir, parent := helperListenerLockDirectory(t)
	directory, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer directory.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperListenerLockReleasedAfterProcessExit$")
	cmd.Env = append(os.Environ(), "CM_HELPER_LOCK_CHILD=1")
	cmd.ExtraFiles = []*os.File{directory}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("lock owner process: %v: %s", err, output)
	}
	lock, err := lockHelperListenerAt(parent, "helper.sock")
	if err != nil {
		t.Fatalf("dead owner retained its kernel lock: %v", err)
	}
	lock.Close()
}

func TestHelperListenerLockRejectsAmbiguousFiles(t *testing.T) {
	for _, kind := range []string{"symlink", "hardlink", "public", "directory", "fifo"} {
		t.Run(kind, func(t *testing.T) {
			dir, parent := helperListenerLockDirectory(t)
			path := filepath.Join(dir, ".helper.sock.lock")
			outside := filepath.Join(dir, "other")
			if err := os.WriteFile(outside, []byte("preserve"), 0600); err != nil {
				t.Fatal(err)
			}
			var err error
			switch kind {
			case "symlink":
				err = os.Symlink(outside, path)
			case "hardlink":
				err = os.Link(outside, path)
			case "public":
				err = os.WriteFile(path, nil, 0644)
			case "directory":
				err = os.Mkdir(path, 0700)
			case "fifo":
				err = unix.Mkfifo(path, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if lock, err := lockHelperListenerAt(parent, "helper.sock"); !errors.Is(err, ErrIdentity) {
				if lock != nil {
					lock.Close()
				}
				t.Fatalf("ambiguous lock admitted: %v", err)
			}
			if data, err := os.ReadFile(outside); err != nil || string(data) != "preserve" {
				t.Fatalf("lock check changed another file: %v", err)
			}
		})
	}
}

func TestHelperSocketStoppedRequiresConnectionRefusal(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path := filepath.Join(shortHelperSocketDir(t), "helper.sock")
	listener, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: path, Net: "unixpacket"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	listener.SetUnlinkOnClose(false)
	defer os.Remove(path)
	if err := requireHelperSocketStopped(context.Background(), path); !errors.Is(err, ErrIdentity) {
		t.Fatalf("live listener considered stopped: %v", err)
	}
	listener.Close()
	if err := requireHelperSocketStopped(context.Background(), path); err != nil {
		t.Fatalf("closed listener with a stale inode was not recoverable: %v", err)
	}
	if err := requireHelperSocketStopped(context.Background(), path+".missing"); !errors.Is(err, ErrIdentity) {
		t.Fatalf("missing endpoint treated as a stale inode: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := requireHelperSocketStopped(ctx, path); !errors.Is(err, ErrGrant) {
		t.Fatalf("cancelled recovery admitted: %v", err)
	}
}

func TestHelperSocketStoppedRejectsDifferentProtocol(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path := filepath.Join(shortHelperSocketDir(t), "helper.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := requireHelperSocketStopped(context.Background(), path); !errors.Is(err, ErrIdentity) {
		t.Fatalf("different live socket protocol admitted: %v", err)
	}
}

func TestHelperSocketStoppedRetainsSaturatedListener(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path := filepath.Join(shortHelperSocketDir(t), "helper.sock")
	fd, err := unix.Socket(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if err := unix.Bind(fd, &unix.SockaddrUnix{Name: path}); err != nil {
		t.Fatal(err)
	}
	if err := unix.Listen(fd, 0); err != nil {
		t.Fatal(err)
	}
	client, err := net.Dial("unixpacket", path)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := requireHelperSocketStopped(ctx, path); !errors.Is(err, ErrIdentity) {
		t.Fatalf("unresponsive live listener considered stopped: %v", err)
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("unresponsive live endpoint was removed: %v", err)
	}
}
