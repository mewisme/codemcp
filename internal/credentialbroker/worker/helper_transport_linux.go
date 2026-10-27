//go:build linux

package worker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type helperEndpoint struct {
	path   string
	parent FileIdentity
	socket FileIdentity
}

func helperSocketIdentity(path string, brokerGID uint32, requireSocket bool) (helperEndpoint, error) {
	fd, parent, err := helperSocketParentFD(path, brokerGID)
	if err != nil {
		return helperEndpoint{}, err
	}
	defer unix.Close(fd)
	result := helperEndpoint{path: path, parent: parent}
	var sock unix.Stat_t
	err = unix.Fstatat(fd, filepath.Base(path), &sock, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) && !requireSocket {
		return result, nil
	}
	if err != nil || sock.Mode&unix.S_IFMT != unix.S_IFSOCK || sock.Uid != 0 || sock.Gid != brokerGID || sock.Mode&07777 != 0660 || sock.Nlink != 1 {
		return helperEndpoint{}, ErrIdentity
	}
	result.socket = FileIdentity{Device: uint64(sock.Dev), Inode: sock.Ino}
	return result, nil
}

func helperSocketParentFD(path string, brokerGID uint32) (int, FileIdentity, error) {
	if !canonicalPath(path) || path == "/" || len(path) > 100 || brokerGID == 0 {
		return -1, FileIdentity{}, ErrUnsafePath
	}
	dir := filepath.Dir(path)
	fd, err := unix.Open("/", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, FileIdentity{}, ErrUnsafePath
	}
	for _, component := range splitHelperPath(dir) {
		next, e := unix.Openat2(fd, component, &unix.OpenHow{Flags: uint64(unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC), Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
		if e != nil {
			unix.Close(fd)
			return -1, FileIdentity{}, errors.Join(ErrUnsafePath, e)
		}
		unix.Close(fd)
		fd = next
		var stat unix.Stat_t
		if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFDIR || stat.Uid != 0 || stat.Mode&0022 != 0 {
			unix.Close(fd)
			return -1, FileIdentity{}, ErrUnsafePath
		}
	}
	var parent unix.Stat_t
	if unix.Fstat(fd, &parent) != nil || parent.Uid != 0 || parent.Gid != brokerGID || parent.Mode&07777 != 0710 {
		unix.Close(fd)
		return -1, FileIdentity{}, ErrIdentity
	}
	return fd, FileIdentity{Device: uint64(parent.Dev), Inode: parent.Ino}, nil
}

func splitHelperPath(path string) []string {
	if path == "/" {
		return nil
	}
	return bytesToComponents(path[1:])
}

func bytesToComponents(path string) []string {
	var parts []string
	for _, p := range bytes.Split([]byte(path), []byte("/")) {
		if len(p) == 0 || string(p) == "." || string(p) == ".." {
			return []string{""}
		}
		parts = append(parts, string(p))
	}
	return parts
}

func sameHelperEndpoint(a, b helperEndpoint) bool {
	return a.path == b.path && a.parent == b.parent && a.socket == b.socket
}

func unlinkPinnedHelperSocket(parentFD int, pinned helperEndpoint, brokerGID uint32) error {
	var parent, sock unix.Stat_t
	current, err := helperSocketIdentity(pinned.path, brokerGID, true)
	if err != nil || !sameHelperEndpoint(pinned, current) ||
		unix.Fstat(parentFD, &parent) != nil ||
		pinned.parent != (FileIdentity{Device: uint64(parent.Dev), Inode: parent.Ino}) ||
		parent.Uid != 0 || parent.Gid != brokerGID || parent.Mode&07777 != 0710 ||
		pinned.socket == (FileIdentity{}) ||
		unix.Fstatat(parentFD, filepath.Base(pinned.path), &sock, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		sock.Mode&unix.S_IFMT != unix.S_IFSOCK || sock.Uid != 0 || sock.Gid != brokerGID ||
		sock.Mode&07777 != 0660 || sock.Nlink != 1 ||
		pinned.socket != (FileIdentity{Device: uint64(sock.Dev), Inode: sock.Ino}) {
		return ErrIdentity
	}
	return unix.Unlinkat(parentFD, filepath.Base(pinned.path), 0)
}

func NewLinuxHelperListener(path string, brokerGID uint32) (*net.UnixListener, error) {
	if err := linuxHelperPrivileges(); err != nil {
		return nil, err
	}
	before, err := helperSocketIdentity(path, brokerGID, false)
	if err != nil {
		return nil, err
	}
	if before.socket != (FileIdentity{}) {
		return nil, ErrIdentity
	}
	listener, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: path, Net: "unixpacket"})
	if err != nil {
		return nil, errors.Join(ErrAccess, err)
	}
	cleanup := func() {
		_ = listener.Close()
	}
	raw, err := listener.SyscallConn()
	if err != nil {
		cleanup()
		return nil, ErrIdentity
	}
	var optionErr error
	if err := raw.Control(func(fd uintptr) {
		optionErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1)
	}); err != nil || optionErr != nil {
		cleanup()
		return nil, ErrIdentity
	}
	if err = os.Chown(path, 0, int(brokerGID)); err != nil {
		cleanup()
		return nil, err
	}
	if err = os.Chmod(path, 0660); err != nil {
		cleanup()
		return nil, err
	}
	after, err := helperSocketIdentity(path, brokerGID, true)
	if err != nil || after.parent != before.parent {
		cleanup()
		return nil, ErrIdentity
	}
	// Once the pinned endpoint is verified, its lifecycle is managed by
	// ServeListener; failures above use the net.Listener default unlink.
	listener.SetUnlinkOnClose(false)
	return listener, nil
}

func (s *LinuxHelperServer) ServeListener(ctx context.Context, listener *net.UnixListener, path string) error {
	if ctx == nil || listener == nil || s == nil || listener.Addr().String() != path {
		return ErrUnprovisioned
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if err := linuxHelperPrivileges(); err != nil {
		return err
	}
	pinned, err := helperSocketIdentity(path, s.config.BrokerGID, true)
	if err != nil {
		return err
	}
	parentFD, parent, err := helperSocketParentFD(path, s.config.BrokerGID)
	if err != nil {
		return err
	}
	defer unix.Close(parentFD)
	if parent != pinned.parent {
		return ErrIdentity
	}
	defer func() {
		_ = unlinkPinnedHelperSocket(parentFD, pinned, s.config.BrokerGID)
	}()
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			listener.Close()
		case <-done:
		}
	}()
	defer close(done)
	var workers sync.WaitGroup
	slots := make(chan struct{}, 128)
	defer func() {
		cancel()
		_ = listener.Close()
		workers.Wait()
	}()
	for {
		conn, err := listener.AcceptUnix()
		if ctx.Err() != nil {
			if conn != nil {
				_ = conn.Close()
			}
			return ctx.Err()
		}
		if err != nil {
			return errors.Join(ErrAccess, err)
		}
		current, e := helperSocketIdentity(path, s.config.BrokerGID, true)
		if e != nil || !sameHelperEndpoint(pinned, current) {
			conn.Close()
			return ErrIdentity
		}
		select {
		case slots <- struct{}{}:
			workers.Add(1)
			go func() {
				defer workers.Done()
				defer func() { <-slots }()
				_ = s.ServeConnection(ctx, conn)
			}()
		default:
			_ = conn.Close()
		}
	}
}

func CallLinuxHelper(ctx context.Context, path string, brokerGID uint32, req HelperProbeRequest) (HelperProbeResponse, error) {
	if ctx == nil || ctx.Err() != nil {
		return HelperProbeResponse{}, ErrGrant
	}
	operation := req.Grant.Scope.Operation
	if req.Version != helperWireVersion || req.Grant.Version != signedWorkerGrantVersion || (operation != OperationProvision && operation != OperationVerify && operation != OperationRelease) || req.Grant.Nonce == "" || req.Grant.Scope.BrokerUID == 0 || req.Grant.Scope.ControllerUID == 0 || req.Grant.Scope.BrokerUID == req.Grant.Scope.ControllerUID || !knownUnixPrincipal(req.Grant.Scope.BrokerUID, brokerGID) {
		return HelperProbeResponse{}, ErrGrant
	}
	before, err := helperSocketIdentity(path, brokerGID, true)
	if err != nil {
		return HelperProbeResponse{}, err
	}
	body, err := json.Marshal(req)
	if err != nil || len(body) == 0 || len(body) > helperMaxFrame {
		return HelperProbeResponse{}, ErrGrant
	}
	deadline := time.Now().Add(helperDeadline)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	dialCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	connAny, err := (&net.Dialer{}).DialContext(dialCtx, "unixpacket", path)
	if err != nil {
		return HelperProbeResponse{}, errors.Join(ErrAccess, err)
	}
	conn, ok := connAny.(*net.UnixConn)
	if !ok {
		connAny.Close()
		return HelperProbeResponse{}, ErrIdentity
	}
	defer conn.Close()
	after, err := helperSocketIdentity(path, brokerGID, true)
	if err != nil || !sameHelperEndpoint(before, after) {
		return HelperProbeResponse{}, ErrIdentity
	}
	peer, err := helperKernelPeer(conn)
	if err != nil || peer.Uid != 0 {
		return HelperProbeResponse{}, ErrIdentity
	}
	if err = conn.SetDeadline(deadline); err != nil {
		return HelperProbeResponse{}, err
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			conn.Close()
		case <-done:
		}
	}()
	defer close(done)
	if err = writeHelperPacket(conn, body); err != nil {
		return HelperProbeResponse{}, errors.Join(ErrAccess, err)
	}
	response := make([]byte, helperMaxFrame+5)
	n, _, flags, _, err := conn.ReadMsgUnix(response, nil)
	if err != nil || flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 || n < 5 || n > helperMaxFrame+4 {
		return HelperProbeResponse{}, errors.Join(ErrAccess, err)
	}
	if binary.BigEndian.Uint32(response[:4]) != uint32(n-4) {
		return HelperProbeResponse{}, ErrGrant
	}
	var result HelperProbeResponse
	if err = decodeHelperResponse(response[4:n], &result); err != nil {
		return HelperProbeResponse{}, err
	}
	if !validHelperResponse(result, req, body) || ctx.Err() != nil {
		return HelperProbeResponse{}, ErrGrant
	}
	final, e := helperSocketIdentity(path, brokerGID, true)
	if e != nil || !sameHelperEndpoint(before, final) {
		return HelperProbeResponse{}, ErrIdentity
	}
	return result, nil
}

func VerifyViaLinuxHelper(ctx context.Context, path string, brokerGID uint32, req HelperProbeRequest) error {
	if req.Grant.Scope.Operation != OperationVerify {
		return ErrGrant
	}
	_, err := CallLinuxHelper(ctx, path, brokerGID, req)
	return err
}

func validHelperResponse(result HelperProbeResponse, req HelperProbeRequest, body []byte) bool {
	if result.Version != helperWireVersion || !result.Verified || result.Nonce != req.Grant.Nonce || result.RequestDigest != helperRequestDigest(body) {
		return false
	}
	if req.Grant.Scope.Operation == OperationVerify {
		return result.AccessReport != nil
	}
	return result.AccessReport == nil
}

func decodeHelperResponse(body []byte, result *HelperProbeResponse) error {
	if result == nil || len(body) == 0 || len(body) > helperMaxFrame {
		return ErrGrant
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	if rejectDuplicateHelperKeys(decoder, 0) != nil {
		return ErrGrant
	}
	var extra any
	if !errors.Is(decoder.Decode(&extra), io.EOF) {
		return ErrGrant
	}
	decoder = json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if decoder.Decode(result) != nil {
		return ErrGrant
	}
	return nil
}
