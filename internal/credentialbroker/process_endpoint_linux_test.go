//go:build linux

package credentialbroker

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func processTestConfig(t *testing.T) Config {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base, err := os.MkdirTemp("/tmp", "broker-process-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	if err := os.Chmod(base, 0710); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "s")
	if err := os.Mkdir(dir, 02750); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, os.ModeSetgid|0750); err != nil {
		t.Fatal(err)
	}
	return Config{SocketPath: filepath.Join(dir, "broker.process"), BrokerUID: os.Getuid(), ControllerUID: os.Getuid() + 1, SocketGID: os.Getgid()}
}

func TestProcessEndpointRejectsForeignIdentityAndUnsafeDirectory(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := Config{SocketPath: "/tmp/broker-process-test", BrokerUID: os.Getuid(), ControllerUID: os.Getuid() + 1, SocketGID: os.Getgid()}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := ServeWorkerProcessEndpoint(ctx, cfg, func(context.Context, *net.UnixConn) error { return nil }); !errors.Is(err, ErrIdentity) {
		t.Fatalf("serve: %v", err)
	}
	if _, _, err := DialWorkerProcessEndpoint(ctx, cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("dial: %v", err)
	}
	foreign := cfg
	foreign.ControllerUID, foreign.BrokerUID = os.Getuid(), os.Getuid()+2
	if err := ServeWorkerProcessEndpoint(ctx, foreign, func(context.Context, *net.UnixConn) error { t.Fatal("foreign broker admitted"); return nil }); !errors.Is(err, ErrIdentity) {
		t.Fatalf("foreign broker: %v", err)
	}
	cfg.SocketPath = "/" + string(make([]byte, 96))
	if _, err := processEndpointConfig(cfg, true); err == nil {
		t.Fatal("oversize path accepted")
	}
}

func TestProcessEndpointLockIdentityAndExclusion(t *testing.T) {
	cfg := processTestConfig(t)
	parent, err := processEndpointParent(cfg)
	if err != nil {
		t.Skipf("protected private parent unavailable: %v", err)
	}
	lock, err := processEndpointLock(cfg, parent)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := processEndpointLock(cfg, parent); err == nil {
		t.Fatal("second lock was granted")
	}
	if err := os.Chmod(cfg.SocketPath+".lock", 0644); err != nil {
		t.Fatal(err)
	}
	if err := verifyProcessLock(lock, cfg, parent); !errors.Is(err, ErrIdentity) {
		t.Fatalf("altered lock accepted: %v", err)
	}
}

func TestProcessEndpointStaleAndLiveSocket(t *testing.T) {
	cfg := processTestConfig(t)
	parent, err := processEndpointParent(cfg)
	if err != nil {
		t.Skipf("protected private parent unavailable: %v", err)
	}
	lock, err := processEndpointLock(cfg, parent)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	listener, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: cfg.SocketPath, Net: "unixpacket"})
	if err != nil {
		t.Fatal(err)
	}
	listener.SetUnlinkOnClose(false)
	pinned, err := os.Lstat(cfg.SocketPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := chmodOwnedSocket(cfg.SocketPath, pinned); err != nil {
		t.Fatal(err)
	}
	if err := prepareProcessSocket(t.Context(), cfg, parent, lock); !errors.Is(err, ErrIdentity) {
		t.Fatalf("live listener accepted: %v", err)
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if err := prepareProcessSocket(t.Context(), cfg, parent, lock); err != nil {
		t.Fatalf("stale listener not recovered: %v", err)
	}
	if _, err := os.Lstat(cfg.SocketPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket remains: %v", err)
	}
}

func TestProcessEndpointRejectsReplacedSocket(t *testing.T) {
	cfg := processTestConfig(t)
	parent, err := processEndpointParent(cfg)
	if err != nil {
		t.Skipf("protected private parent unavailable: %v", err)
	}
	lock, err := processEndpointLock(cfg, parent)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	l, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: cfg.SocketPath, Net: "unixpacket"})
	if err != nil {
		t.Fatal(err)
	}
	l.SetUnlinkOnClose(false)
	info, err := os.Lstat(cfg.SocketPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := chmodOwnedSocket(cfg.SocketPath, info); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(cfg.SocketPath); err != nil {
		t.Fatal(err)
	}
	if err := removeOwnedSocket(cfg.SocketPath, info); !errors.Is(err, os.ErrNotExist) && err != nil {
		t.Fatal(err)
	}
	_ = l.Close()
	if err := os.WriteFile(cfg.SocketPath, []byte("spoof"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := prepareProcessSocket(t.Context(), cfg, parent, lock); !errors.Is(err, ErrIdentity) {
		t.Fatalf("replaced endpoint accepted: %v", err)
	}
}

func TestProcessEndpointCancelledContext(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	cfg := Config{SocketPath: "/tmp/broker-process-test", BrokerUID: os.Getuid(), ControllerUID: os.Getuid() + 1, SocketGID: os.Getgid()}
	if err := ServeWorkerProcessEndpoint(ctx, cfg, func(context.Context, *net.UnixConn) error { return nil }); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled serve: %v", err)
	}
	if _, _, err := DialWorkerProcessEndpoint(ctx, cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("wrong principal unexpectedly admitted: %v", err)
	}
}

func TestProcessEndpointKeepsLockUntilCallbacksDrain(t *testing.T) {
	for _, reason := range []string{"cancel", "changed-lock"} {
		t.Run(reason, func(t *testing.T) {
			cfg := processTestConfig(t)
			cfg.ControllerUID = os.Getuid()
			ctx, cancel := context.WithCancel(t.Context())
			entered, cancelled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			finish := func() { releaseOnce.Do(func() { close(release) }) }
			done := make(chan error, 1)
			terminated := make(chan struct{})
			go func() {
				defer close(terminated)
				done <- serveWorkerProcessEndpointAuthorized(ctx, cfg, func(handlerCtx context.Context, _ *net.UnixConn) error {
					close(entered)
					<-handlerCtx.Done()
					close(cancelled)
					<-release
					return nil
				})
			}()
			t.Cleanup(func() {
				cancel()
				finish()
				select {
				case <-terminated:
				case <-time.After(3 * time.Second):
					t.Error("endpoint callbacks did not drain")
				}
			})
			deadline := time.NewTimer(3 * time.Second)
			defer deadline.Stop()
			var client *net.UnixConn
			for client == nil {
				conn, err := net.DialUnix("unixpacket", nil, &net.UnixAddr{Name: cfg.SocketPath, Net: "unixpacket"})
				if err == nil {
					client = conn
					break
				}
				select {
				case <-terminated:
					t.Fatal("endpoint stopped before accepting")
				case <-deadline.C:
					t.Fatal("endpoint did not start")
				case <-time.After(time.Millisecond):
				}
			}
			defer client.Close()
			select {
			case <-entered:
			case <-deadline.C:
				t.Fatal("authorized callback did not start")
			}
			if reason == "cancel" {
				cancel()
			} else {
				if err := os.Chmod(cfg.SocketPath+".lock", 0644); err != nil {
					t.Fatal(err)
				}
				probe, err := net.DialUnix("unixpacket", nil, &net.UnixAddr{Name: cfg.SocketPath, Net: "unixpacket"})
				if err != nil {
					t.Fatal(err)
				}
				probe.Close()
			}
			select {
			case <-cancelled:
			case <-deadline.C:
				t.Fatal("callback context survived endpoint shutdown")
			}
			lock, err := unix.Open(cfg.SocketPath+".lock", unix.O_RDWR|unix.O_CLOEXEC, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(lock)
			if err := unix.Flock(lock, unix.LOCK_EX|unix.LOCK_NB); err == nil {
				t.Fatal("endpoint released lock before callback cleanup")
			}
			if _, err := os.Lstat(cfg.SocketPath); err != nil {
				t.Fatal("endpoint removed before callback cleanup")
			}
			finish()
			select {
			case err := <-done:
				if reason == "cancel" && err != nil || reason == "changed-lock" && !errors.Is(err, ErrIdentity) {
					t.Fatalf("shutdown result: %v", err)
				}
			case <-deadline.C:
				t.Fatal("endpoint failed to drain")
			}
			if err := unix.Flock(lock, unix.LOCK_EX|unix.LOCK_NB); err != nil {
				t.Fatal("drained endpoint retained lock")
			}
			if reason == "cancel" {
				if _, err := os.Lstat(cfg.SocketPath); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("endpoint retained after clean drain: %v", err)
				}
			}
		})
	}
}
