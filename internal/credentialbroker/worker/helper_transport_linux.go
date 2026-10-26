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
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, errors.Join(ErrAccess, err)
	}
	cleanup := func() {
		_ = listener.Close()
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
	for {
		conn, err := listener.AcceptUnix()
		if ctx.Err() != nil {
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
		_ = s.ServeConnection(ctx, conn)
	}
}

func VerifyViaLinuxHelper(ctx context.Context, path string, brokerGID uint32, req HelperProbeRequest) error {
	if ctx == nil || ctx.Err() != nil {
		return ErrGrant
	}
	if req.Version != helperWireVersion || req.Grant.Version != signedWorkerGrantVersion || req.Grant.Scope.Operation != OperationVerify || req.Grant.Nonce == "" || req.Grant.Scope.BrokerUID == 0 || req.Grant.Scope.ControllerUID == 0 || req.Grant.Scope.BrokerUID == req.Grant.Scope.ControllerUID || !knownUnixPrincipal(req.Grant.Scope.BrokerUID, brokerGID) {
		return ErrGrant
	}
	before, err := helperSocketIdentity(path, brokerGID, true)
	if err != nil {
		return err
	}
	body, err := json.Marshal(req)
	if err != nil || len(body) == 0 || len(body) > helperMaxFrame {
		return ErrGrant
	}
	deadline := time.Now().Add(helperDeadline)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	dialCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	connAny, err := (&net.Dialer{}).DialContext(dialCtx, "unix", path)
	if err != nil {
		return errors.Join(ErrAccess, err)
	}
	conn, ok := connAny.(*net.UnixConn)
	if !ok {
		connAny.Close()
		return ErrIdentity
	}
	defer conn.Close()
	after, err := helperSocketIdentity(path, brokerGID, true)
	if err != nil || !sameHelperEndpoint(before, after) {
		return ErrIdentity
	}
	peer, err := helperKernelPeer(conn)
	if err != nil || peer.Uid != 0 {
		return ErrIdentity
	}
	if err = conn.SetDeadline(deadline); err != nil {
		return err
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
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(body)))
	if _, err = conn.Write(header[:]); err != nil {
		return errors.Join(ErrAccess, err)
	}
	if _, err = io.Copy(conn, bytes.NewReader(body)); err != nil {
		return errors.Join(ErrAccess, err)
	}
	if _, err = io.ReadFull(conn, header[:]); err != nil {
		return errors.Join(ErrAccess, err)
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || n > helperMaxFrame {
		return ErrGrant
	}
	response := make([]byte, n)
	if _, err = io.ReadFull(conn, response); err != nil {
		return errors.Join(ErrAccess, err)
	}
	var result HelperProbeResponse
	if err = decodeHelperResponse(response, &result); err != nil {
		return err
	}
	if !validHelperResponse(result, req, body) || ctx.Err() != nil {
		return ErrGrant
	}
	final, e := helperSocketIdentity(path, brokerGID, true)
	if e != nil || !sameHelperEndpoint(before, final) {
		return ErrIdentity
	}
	return nil
}

func validHelperResponse(result HelperProbeResponse, req HelperProbeRequest, body []byte) bool {
	return result.Version == helperWireVersion && result.Verified && result.Nonce == req.Grant.Nonce && result.RequestDigest == helperRequestDigest(body)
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
