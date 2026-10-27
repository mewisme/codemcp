//go:build linux

package credentialbroker

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

const processEndpointLimit = 128

func processEndpointConfig(cfg Config, server bool) (Config, error) {
	if err := validateConfig(cfg, server); err != nil {
		return Config{}, err
	}
	cfg.SocketPath += ".process"
	if err := validateConfig(cfg, server); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func processEndpointParent(cfg Config) (os.FileInfo, error) {
	if err := verifySocketDirectory(cfg); err != nil {
		return nil, err
	}
	info, err := os.Lstat(filepath.Dir(cfg.SocketPath))
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrIdentity
	}
	return info, nil
}

func verifyProcessParent(cfg Config, pinned os.FileInfo) error {
	current, err := processEndpointParent(cfg)
	if err != nil || !os.SameFile(pinned, current) {
		return ErrIdentity
	}
	return nil
}

func processEndpointLock(cfg Config, parent os.FileInfo) (*os.File, error) {
	path := cfg.SocketPath + ".lock"
	if len(path) > 108 {
		return nil, ErrProtocol
	}
	if err := verifyProcessParent(cfg, parent); err != nil {
		return nil, err
	}
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), path)
	fail := func(err error) (*os.File, error) { _ = file.Close(); return nil, err }
	info, err := file.Stat()
	if err != nil {
		return fail(err)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 || st.Nlink != 1 || int(st.Uid) != cfg.BrokerUID {
		return fail(ErrIdentity)
	}
	current, err := os.Lstat(path)
	if err != nil || !os.SameFile(info, current) {
		return fail(ErrIdentity)
	}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return fail(err)
	}
	if err := verifyProcessLock(file, cfg, parent); err != nil {
		return fail(err)
	}
	return file, nil
}

func verifyProcessLock(file *os.File, cfg Config, parent os.FileInfo) error {
	if err := verifyProcessParent(cfg, parent); err != nil {
		return err
	}
	before, err := file.Stat()
	if err != nil {
		return err
	}
	current, err := os.Lstat(cfg.SocketPath + ".lock")
	if err != nil || !os.SameFile(before, current) {
		return ErrIdentity
	}
	st, ok := current.Sys().(*syscall.Stat_t)
	if !ok || !current.Mode().IsRegular() || current.Mode().Perm() != 0600 || current.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 || st.Nlink != 1 || int(st.Uid) != cfg.BrokerUID {
		return ErrIdentity
	}
	return nil
}

func prepareProcessSocket(ctx context.Context, cfg Config, parent os.FileInfo, lock *os.File) error {
	if ctx == nil || ctx.Err() != nil {
		return context.Canceled
	}
	if err := verifyProcessLock(lock, cfg, parent); err != nil {
		return err
	}
	current, err := os.Lstat(cfg.SocketPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	pinned, err := verifySocketEndpoint(cfg)
	if err != nil || !os.SameFile(current, pinned) {
		return ErrIdentity
	}
	probe, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()
	conn, dialErr := (&net.Dialer{Timeout: IOTimeout}).DialContext(probe, "unixpacket", cfg.SocketPath)
	if dialErr == nil {
		_ = conn.Close()
		return fmt.Errorf("%w: live process endpoint", ErrIdentity)
	}
	if !errors.Is(dialErr, syscall.ECONNREFUSED) {
		return fmt.Errorf("%w: process endpoint not proven stale: %v", ErrIdentity, dialErr)
	}
	if err := verifyProcessLock(lock, cfg, parent); err != nil {
		return err
	}
	again, err := verifySocketEndpoint(cfg)
	if err != nil || !os.SameFile(pinned, again) {
		return ErrIdentity
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Remove(cfg.SocketPath)
}

func setProcessPasscred(conn *net.UnixConn) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var sockErr error
	if err := raw.Control(func(fd uintptr) { sockErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1) }); err != nil {
		return err
	}
	return sockErr
}

func serveWorkerProcessEndpointAuthorized(ctx context.Context, cfg Config, handler func(context.Context, *net.UnixConn) error) (runErr error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	parent, err := processEndpointParent(cfg)
	if err != nil {
		return err
	}
	lock, err := processEndpointLock(cfg, parent)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := prepareProcessSocket(ctx, cfg, parent, lock); err != nil {
		return err
	}
	listener, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: cfg.SocketPath, Net: "unixpacket"})
	if err != nil {
		return err
	}
	listener.SetUnlinkOnClose(false)
	created, err := os.Lstat(cfg.SocketPath)
	if err != nil {
		_ = listener.Close()
		return err
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	active := make(map[*net.UnixConn]struct{})
	slots := make(chan struct{}, processEndpointLimit)
	stop := context.AfterFunc(ctx, func() {
		_ = listener.Close()
		mu.Lock()
		for c := range active {
			_ = c.Close()
		}
		mu.Unlock()
	})
	defer func() {
		cancel()
		stop()
		_ = listener.Close()
		mu.Lock()
		for c := range active {
			_ = c.Close()
		}
		mu.Unlock()
		wg.Wait()
		if err := verifyProcessLock(lock, cfg, parent); err != nil {
			runErr = errors.Join(runErr, err)
			return
		}
		if err := removeOwnedSocket(cfg.SocketPath, created); err != nil {
			runErr = errors.Join(runErr, err)
		}
	}()
	if err := setProcessPasscredForListener(listener); err != nil {
		return err
	}
	if err := chmodOwnedSocket(cfg.SocketPath, created); err != nil {
		return err
	}
	if err := verifyProcessLock(lock, cfg, parent); err != nil {
		return err
	}
	verified, err := verifySocketEndpoint(cfg)
	if err != nil || !os.SameFile(created, verified) {
		return ErrIdentity
	}
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if err := verifyProcessLock(lock, cfg, parent); err != nil {
			_ = conn.Close()
			return err
		}
		current, err := verifySocketEndpoint(cfg)
		if err != nil || !os.SameFile(created, current) {
			_ = conn.Close()
			return ErrIdentity
		}
		if err := checkPeer(conn, cfg.ControllerUID); err != nil {
			_ = conn.Close()
			continue
		}
		select {
		case slots <- struct{}{}:
			mu.Lock()
			active[conn] = struct{}{}
			mu.Unlock()
			wg.Add(1)
			go func(c *net.UnixConn) {
				defer wg.Done()
				defer func() { <-slots; mu.Lock(); delete(active, c); mu.Unlock(); _ = c.Close() }()
				stopConn := context.AfterFunc(ctx, func() { _ = c.Close() })
				defer stopConn()
				if err := checkPeer(c, cfg.ControllerUID); err != nil {
					return
				}
				if err := verifyProcessLock(lock, cfg, parent); err != nil {
					return
				}
				endpoint, err := verifySocketEndpoint(cfg)
				if err != nil || !os.SameFile(created, endpoint) {
					return
				}
				_ = handler(ctx, c)
			}(conn)
		default:
			_ = conn.Close()
		}
	}
}

func setProcessPasscredForListener(listener *net.UnixListener) error {
	raw, err := listener.SyscallConn()
	if err != nil {
		return err
	}
	var sockErr error
	if err := raw.Control(func(fd uintptr) { sockErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1) }); err != nil {
		return err
	}
	return sockErr
}

func ServeWorkerProcessEndpoint(ctx context.Context, cfg Config, handler func(context.Context, *net.UnixConn) error) error {
	if ctx == nil || handler == nil {
		return ErrIdentity
	}
	derived, err := processEndpointConfig(cfg, true)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return serveWorkerProcessEndpointAuthorized(ctx, derived, handler)
}

func DialWorkerProcessEndpoint(ctx context.Context, cfg Config) (*net.UnixConn, func() error, error) {
	if ctx == nil {
		return nil, nil, ErrIdentity
	}
	derived, err := processEndpointConfig(cfg, false)
	if err != nil {
		return nil, nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	parent, err := processEndpointParent(derived)
	if err != nil {
		return nil, nil, err
	}
	endpoint, err := verifySocketEndpoint(derived)
	if err != nil {
		return nil, nil, err
	}
	raw, err := (&net.Dialer{Timeout: IOTimeout}).DialContext(ctx, "unixpacket", derived.SocketPath)
	if err != nil {
		return nil, nil, err
	}
	conn, ok := raw.(*net.UnixConn)
	if !ok {
		_ = raw.Close()
		return nil, nil, ErrProtocol
	}
	verify := func() error {
		if err := verifyProcessParent(derived, parent); err != nil {
			return err
		}
		now, err := verifySocketEndpoint(derived)
		if err != nil || !os.SameFile(endpoint, now) {
			return ErrIdentity
		}
		return checkPeer(conn, derived.BrokerUID)
	}
	if err := verify(); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if err := setProcessPasscred(conn); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if err := verify(); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	return conn, verify, nil
}
