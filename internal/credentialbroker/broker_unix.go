//go:build linux || darwin

package credentialbroker

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const brokerSocketMode = 0660

func validateConfig(cfg Config, server bool) error {
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.BrokerUID == cfg.ControllerUID || cfg.SocketGID <= 0 {
		return ErrIdentity
	}
	uid := cfg.ControllerUID
	if server {
		uid = cfg.BrokerUID
	}
	if os.Getuid() != uid || os.Geteuid() != uid {
		return ErrIdentity
	}
	if !filepath.IsAbs(cfg.SocketPath) || filepath.Clean(cfg.SocketPath) != cfg.SocketPath ||
		strings.ContainsRune(cfg.SocketPath, 0) || len(cfg.SocketPath) > 100 ||
		filepath.Base(cfg.SocketPath) == "." || filepath.Base(cfg.SocketPath) == "/" {
		return fmt.Errorf("%w: canonical absolute Unix socket path required", ErrProtocol)
	}
	return nil
}

func verifySocketDirectory(cfg Config) error {
	dir := filepath.Dir(cfg.SocketPath)
	parts := strings.Split(strings.TrimPrefix(dir, "/"), "/")
	current := "/"
	for index, part := range parts {
		if part == "" || part == "." || part == ".." {
			return ErrIdentity
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return ErrIdentity
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			return ErrIdentity
		}
		if index == len(parts)-1 {
			mode := info.Mode()
			if int(st.Uid) != cfg.BrokerUID || int(st.Gid) != cfg.SocketGID ||
				mode&os.ModeSetgid == 0 || mode.Perm()&0700 != 0700 ||
				mode.Perm()&0010 == 0 || mode.Perm()&0027 != 0 {
				return ErrIdentity
			}
			continue
		}
		if st.Uid != 0 && int(st.Uid) != cfg.BrokerUID {
			return ErrIdentity
		}
		if info.Mode().Perm()&0022 != 0 && !(st.Uid == 0 && info.Mode()&os.ModeSticky != 0) {
			return ErrIdentity
		}
		if info.Mode().Perm()&0001 == 0 &&
			(int(st.Gid) != cfg.SocketGID || info.Mode().Perm()&0010 == 0) {
			return ErrIdentity
		}
	}
	return nil
}

func verifySocketEndpoint(cfg Config) (os.FileInfo, error) {
	info, err := os.Lstat(cfg.SocketPath)
	if err != nil {
		return nil, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || info.Mode()&os.ModeSocket == 0 || info.Mode()&os.ModeSymlink != 0 ||
		info.Mode().Perm() != brokerSocketMode || int(st.Uid) != cfg.BrokerUID ||
		int(st.Gid) != cfg.SocketGID || st.Nlink != 1 {
		return nil, ErrIdentity
	}
	return info, nil
}

func requireVacantSocket(path string) error {
	_, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("%w: endpoint already exists; offline operator cleanup required", ErrIdentity)
}

func QueryStatus(ctx context.Context, cfg Config) (Status, error) {
	if err := validateConfig(cfg, false); err != nil {
		return Status{}, err
	}
	if err := verifySocketDirectory(cfg); err != nil {
		return Status{}, err
	}
	before, err := verifySocketEndpoint(cfg)
	if err != nil {
		return Status{}, err
	}
	dialer := net.Dialer{Timeout: IOTimeout}
	conn, err := dialer.DialContext(ctx, "unix", cfg.SocketPath)
	if err != nil {
		return Status{}, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return Status{}, ErrProtocol
	}
	if err := checkPeer(unixConn, cfg.BrokerUID); err != nil {
		return Status{}, err
	}
	after, err := verifySocketEndpoint(cfg)
	if err != nil || !os.SameFile(before, after) {
		return Status{}, ErrIdentity
	}
	deadline := time.Now().Add(IOTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return Status{}, err
	}
	if err := writeFrame(conn, request{Version: ProtocolVersion, Operation: "status"}); err != nil {
		return Status{}, err
	}
	var reply response
	if err := readFrame(conn, &reply); err != nil {
		return Status{}, err
	}
	if err := checkPeer(unixConn, cfg.BrokerUID); err != nil {
		return Status{}, err
	}
	after, err = verifySocketEndpoint(cfg)
	if err != nil || !os.SameFile(before, after) {
		return Status{}, ErrIdentity
	}
	if reply.Version != ProtocolVersion || reply.State != StatusNotReady {
		return Status{}, ErrProtocol
	}
	return Status(reply), nil
}

// ServeStatus never offers a secret or worker-grant operation.
func ServeStatus(ctx context.Context, cfg Config) error {
	return serveBroker(ctx, cfg, nil)
}

func serveBroker(ctx context.Context, cfg Config, policy *scopedBrokerPolicy) (runErr error) {
	if err := validateConfig(cfg, true); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := verifySocketDirectory(cfg); err != nil {
		return err
	}
	if err := requireVacantSocket(cfg.SocketPath); err != nil {
		return err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		return err
	}
	listener.SetUnlinkOnClose(false)
	created, err := os.Lstat(cfg.SocketPath)
	if err != nil {
		_ = listener.Close()
		return err
	}
	var workers sync.WaitGroup
	defer func() {
		_ = listener.Close()
		workers.Wait()
		if err := removeOwnedSocket(cfg.SocketPath, created); err != nil {
			runErr = errors.Join(runErr, err)
		}
	}()
	if err := chmodOwnedSocket(cfg.SocketPath, created); err != nil {
		return err
	}
	if err := verifySocketDirectory(cfg); err != nil {
		return err
	}
	verified, err := verifySocketEndpoint(cfg)
	if err != nil || !os.SameFile(created, verified) {
		return ErrIdentity
	}
	stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
	defer stop()
	slots := make(chan struct{}, 16)
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			workers.Add(1)
			go func() {
				defer workers.Done()
				defer func() { <-slots }()
				serveConnScoped(ctx, conn, cfg.ControllerUID, policy)
			}()
		default:
			_ = conn.Close()
		}
	}
}

// chmodOwnedSocket is limited to the broker-owned, non-group-writable socket
// directory verified by ServeStatus. A listener fd refers to a sockfs inode on
// Linux, so fchmod(listener fd) would NOT chmod the bound pathname.
func chmodOwnedSocket(path string, created os.FileInfo) error {
	before, err := os.Lstat(path)
	if err != nil || created == nil || !os.SameFile(created, before) ||
		before.Mode()&os.ModeSocket == 0 || before.Mode()&os.ModeSymlink != 0 {
		return ErrIdentity
	}
	if err := os.Chmod(path, brokerSocketMode); err != nil {
		return err
	}
	after, err := os.Lstat(path)
	if err != nil || !os.SameFile(created, after) ||
		after.Mode()&os.ModeSocket == 0 || after.Mode()&os.ModeSymlink != 0 ||
		after.Mode().Perm() != brokerSocketMode {
		return ErrIdentity
	}
	return nil
}

func removeOwnedSocket(path string, created os.FileInfo) error {
	current, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !os.SameFile(created, current) || current.Mode()&os.ModeSocket == 0 {
		return ErrIdentity
	}
	return os.Remove(path)
}

func serveConn(ctx context.Context, conn *net.UnixConn, controllerUID int) {
	serveConnScoped(ctx, conn, controllerUID, nil)
}

func serveConnScoped(ctx context.Context, conn *net.UnixConn, controllerUID int, policy *scopedBrokerPolicy) {
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if err := conn.SetDeadline(time.Now().Add(IOTimeout)); err != nil {
		return
	}
	if err := checkPeer(conn, controllerUID); err != nil {
		return
	}
	req, envelope, workerRequest, err := readBrokerRequest(conn)
	if err != nil {
		return
	}
	if err := checkPeer(conn, controllerUID); err != nil {
		return
	}
	if envelope != nil {
		if policy == nil || envelope.Operation != OperationInspectScope ||
			policy.authority.Identity.Controller != unixIdentity(controllerUID) ||
			VerifySingleUseOperationEnvelope(ctx, *envelope, policy.authority, policy.store) != nil {
			return
		}
		_ = writeFrame(conn, scopeInspectionResponse{
			Version: ProtocolVersion, State: StatusNotReady,
			Operation: OperationInspectScope, Nonce: envelope.Nonce,
		})
		return
	}
	if workerRequest != nil {
		if policy == nil || policy.workerHandler == nil || workerRequest.Version != ProtocolVersion ||
			!validWorkerOperation(workerRequest.Operation) || !validWorkerOperationRequest(*workerRequest) {
			return
		}
		opCtx, cancel := context.WithTimeout(ctx, WorkerOperationTimeout)
		defer cancel()
		deadline, _ := opCtx.Deadline()
		if conn.SetDeadline(deadline) != nil {
			return
		}
		drained := make(chan struct{})
		go func() { defer close(drained); var extra [1]byte; _, _ = conn.Read(extra[:]); cancel() }()
		defer func() { conn.Close(); <-drained }()
		state := "DENIED"
		if opCtx.Err() == nil && policy.workerHandler(opCtx, workerRequest.Operation, append([]byte(nil), workerRequest.Payload...)) == nil &&
			checkPeer(conn, controllerUID) == nil && opCtx.Err() == nil {
			state = "OK"
		}
		_ = writeFrame(conn, workerOperationResponse{
			Version: ProtocolVersion, Operation: workerRequest.Operation,
			RequestID: workerRequest.RequestID, State: state,
		})
		return
	}
	if req.Version != ProtocolVersion || req.Operation != "status" {
		return
	}
	_ = writeFrame(conn, response{Version: ProtocolVersion, State: StatusNotReady})
}
