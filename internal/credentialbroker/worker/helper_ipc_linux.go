//go:build linux

package worker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"
	"unicode"

	"golang.org/x/sys/unix"
)

const helperWireVersion = 2
const helperMaxFrame = 32 * 1024
const helperDeadline = 5 * time.Second

type HelperProbeRequest struct {
	Version int               `json:"version"`
	Lease   RootLease         `json:"lease"`
	Grant   SignedWorkerGrant `json:"grant"`
}

type HelperProbeResponse struct {
	Version       int           `json:"version"`
	Verified      bool          `json:"verified"`
	Nonce         string        `json:"nonce"`
	RequestDigest string        `json:"request_digest"`
	AccessReport  *AccessReport `json:"access_report,omitempty"`
}

func helperRequestDigest(body []byte) string {
	sum := sha256.Sum256(append([]byte("codemcp/helper-probe/v2\x00"), body...))
	return fmt.Sprintf("%x", sum[:])
}

type LinuxHelperServer struct {
	config    Config
	authority *LinuxPrivilegedAuthority
	grants    *HMACGrantAuthority
}

func NewLinuxHelperServer(cfg Config, authority *LinuxPrivilegedAuthority, grants *HMACGrantAuthority) (*LinuxHelperServer, error) {
	if authority == nil || grants == nil || grants.brokerUID != cfg.BrokerUID || grants.controllerUID != cfg.ControllerUID || authority.config.BrokerUID != cfg.BrokerUID || leaseConfigID(authority.config) != leaseConfigID(cfg) {
		return nil, ErrUnprovisioned
	}
	// The privileged helper must never reuse the broker-owned durable nonce
	// store: it enforces the broker's OS UID, and cannot attest root-side replay.
	store, ok := grants.nonces.(*RootHelperNonceStore)
	if !ok || store == nil {
		return nil, ErrUnprovisioned
	}
	if err := linuxHelperPrivileges(); err != nil {
		return nil, err
	}
	fd, err := store.open()
	if err != nil {
		return nil, err
	}
	_ = unix.Close(fd)
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if cfg.BrokerUID == 0 || cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerUID == uint32(unix.Geteuid()) {
		return nil, ErrIdentity
	}
	copyCfg := cfg
	copyCfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	return &LinuxHelperServer{config: copyCfg, authority: authority, grants: grants}, nil
}

func helperPeerAllowed(peer *unix.Ucred, brokerUID, brokerGID uint32) bool {
	return peer != nil && brokerUID != 0 && brokerGID != 0 && peer.Uid == brokerUID && peer.Gid == brokerGID && peer.Pid > 0
}

func helperKernelPeer(conn *net.UnixConn) (*unix.Ucred, error) {
	if conn == nil {
		return nil, ErrIdentity
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return nil, errors.Join(ErrIdentity, err)
	}
	var peer *unix.Ucred
	var socketErr error
	if err := raw.Control(func(fd uintptr) {
		peer, socketErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil || socketErr != nil || peer == nil || peer.Pid <= 0 {
		return nil, ErrIdentity
	}
	return peer, nil
}

func (s *LinuxHelperServer) ServeConnection(ctx context.Context, conn *net.UnixConn) error {
	if conn == nil {
		return ErrAccess
	}
	defer conn.Close()
	if ctx == nil || ctx.Err() != nil {
		return ErrGrant
	}
	closed := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			conn.Close()
		case <-closed:
		}
	}()
	defer close(closed)
	if s == nil || s.authority == nil || s.grants == nil {
		return ErrUnprovisioned
	}
	if err := linuxHelperPrivileges(); err != nil {
		return err
	}
	peer, err := helperKernelPeer(conn)
	if err != nil || !helperPeerAllowed(peer, s.config.BrokerUID, s.config.BrokerGID) {
		return ErrIdentity
	}
	if err = conn.SetDeadline(time.Now().Add(helperDeadline)); err != nil {
		return err
	}
	body, files, err := readProcessPacket(conn, peer)
	if err != nil {
		return err
	}
	defer closeProcessStreamFiles(files)
	if len(files) == 3 {
		return serveProcessSession(ctx, conn, peer, body, files, func(session context.Context, envelope processLaunchEnvelope, streams ProcessStreams) (ProcessHandle, error) {
			scope, err := LaunchGrantScope(s.config, envelope.Request)
			if err != nil || envelope.Grant.Scope != scope {
				return nil, ErrGrant
			}
			supervisor := s.authority.processes.Load()
			if supervisor == nil {
				return nil, ErrUnprovisioned
			}
			return supervisor.Launch(WithSignedWorkerGrant(session, envelope.Grant), envelope.Request, streams)
		})
	}
	if len(files) != 0 || len(body) > helperMaxFrame {
		return ErrGrant
	}
	var req HelperProbeRequest
	if err = decodeHelperRequest(body, &req); err != nil {
		return ErrGrant
	}
	operation := req.Grant.Scope.Operation
	if req.Version != helperWireVersion || req.Grant.Version != signedWorkerGrantVersion || req.Lease.File.Device == 0 || req.Lease.File.Inode == 0 {
		return ErrGrant
	}
	switch operation {
	case OperationProvision, OperationVerify, OperationRelease:
	default:
		return ErrGrant
	}
	scope := GrantScope{Operation: operation, BrokerUID: s.config.BrokerUID, ControllerUID: s.config.ControllerUID, WorkspaceID: req.Lease.Request.WorkspaceID, AttemptID: req.Lease.Request.AttemptID, WorkspaceRoot: req.Lease.Request.WorkspaceRoot, Root: req.Lease.Request.Root, WorkerUID: req.Lease.Request.WorkerUID, WorkerGID: req.Lease.Request.WorkerGID}
	if err = validateRequest(s.config, req.Lease.Request); err != nil {
		return err
	}
	if req.Grant.Scope != scope {
		return ErrGrant
	}
	if err = s.grants.AuthorizeWorkerGrant(WithSignedWorkerGrant(ctx, req.Grant), scope); err != nil {
		return errors.Join(ErrGrant, err)
	}
	return withLinuxOperationLease(ctx, s.config, req.Lease, operation, func() error {
		if err := verifyStagingBoundary(s.config); err != nil {
			return err
		}
		var accessReport *AccessReport
		switch operation {
		case OperationProvision:
			if err := helperMatchRoot(s.config, req.Lease, s.config.ControllerUID, s.config.ControllerGID); err != nil {
				return err
			}
			if err := s.authority.ProvisionRoot(ctx, req.Lease); err != nil {
				return err
			}
			if err := helperMatchRoot(s.config, req.Lease, req.Lease.Request.WorkerUID, req.Lease.Request.WorkerGID); err != nil {
				return err
			}
		case OperationVerify:
			if err := helperMatchRoot(s.config, req.Lease, req.Lease.Request.WorkerUID, req.Lease.Request.WorkerGID); err != nil {
				return err
			}
			report, err := s.authority.InspectWorkerAccess(ctx, req.Lease, append([]string(nil), s.config.OperatorConfigRoots...))
			if err != nil {
				return errors.Join(ErrAccess, err)
			}
			if err := validateAccessReport(s.config, req.Lease, report); err != nil {
				return err
			}
			accessReport = &report
			if err := helperMatchRoot(s.config, req.Lease, req.Lease.Request.WorkerUID, req.Lease.Request.WorkerGID); err != nil {
				return err
			}
		case OperationRelease:
			file, err := inspectRootForRelease(req.Lease.Request.Root, s.config, req.Lease.Request)
			if err != nil || matchLeaseFile(req.Lease, file) != nil {
				return errors.Join(ErrLease, err)
			}
			if err := s.authority.ReleaseRoot(ctx, req.Lease); err != nil {
				return err
			}
			if err := requireRootAbsent(req.Lease.Request.Root, s.config); err != nil {
				return err
			}
		default:
			return ErrGrant
		}
		if ctx.Err() != nil {
			return ErrGrant
		}
		response, err := json.Marshal(HelperProbeResponse{Version: helperWireVersion, Verified: true, Nonce: req.Grant.Nonce, RequestDigest: helperRequestDigest(body), AccessReport: accessReport})
		if err != nil {
			return ErrGrant
		}
		return writeHelperPacket(conn, response)
	})
}

func readAuthenticatedHelperPacket(conn *net.UnixConn, peer *unix.Ucred) ([]byte, error) {
	if conn == nil || peer == nil || peer.Pid <= 0 {
		return nil, ErrIdentity
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return nil, ErrIdentity
	}
	var optionErr error
	if err := raw.Control(func(fd uintptr) {
		optionErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1)
	}); err != nil || optionErr != nil {
		return nil, ErrIdentity
	}
	packet := make([]byte, helperMaxFrame+5)
	credentials := make([]byte, unix.CmsgSpace(unix.SizeofUcred))
	n, oobn, flags, _, err := conn.ReadMsgUnix(packet, credentials)
	if err != nil || flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 || n < 5 || n > helperMaxFrame+4 {
		return nil, ErrGrant
	}
	if binary.BigEndian.Uint32(packet[:4]) != uint32(n-4) {
		return nil, ErrGrant
	}
	messages, err := unix.ParseSocketControlMessage(credentials[:oobn])
	if err != nil || len(messages) != 1 {
		return nil, ErrIdentity
	}
	sender, err := unix.ParseUnixCredentials(&messages[0])
	if err != nil || sender.Pid != peer.Pid || sender.Uid != peer.Uid || sender.Gid != peer.Gid {
		return nil, ErrIdentity
	}
	return packet[4:n], nil
}

func writeHelperPacket(conn *net.UnixConn, body []byte) error {
	if conn == nil || len(body) == 0 || len(body) > helperMaxFrame {
		return ErrGrant
	}
	packet := make([]byte, 4+len(body))
	binary.BigEndian.PutUint32(packet[:4], uint32(len(body)))
	copy(packet[4:], body)
	n, _, err := conn.WriteMsgUnix(packet, nil, nil)
	if err != nil {
		return err
	}
	if n != len(packet) {
		return io.ErrShortWrite
	}
	return nil
}

func helperMatchRoot(cfg Config, lease RootLease, uid, gid uint32) error {
	file, err := inspectRoot(lease.Request.Root, cfg, uid, gid)
	if err != nil || file != lease.File {
		return ErrLease
	}
	return nil
}

// decodeHelperRequest refuses unknown members and duplicate keys at every
// nesting level. The root helper must not silently accept ambiguous JSON.
func decodeHelperRequest(body []byte, req *HelperProbeRequest) error {
	if req == nil || len(body) == 0 || len(body) > helperMaxFrame {
		return ErrGrant
	}
	check := json.NewDecoder(bytes.NewReader(body))
	if err := rejectDuplicateHelperKeys(check, 0); err != nil {
		return ErrGrant
	}
	var extra any
	if err := check.Decode(&extra); !errors.Is(err, io.EOF) {
		return ErrGrant
	}
	decode := json.NewDecoder(bytes.NewReader(body))
	decode.DisallowUnknownFields()
	if err := decode.Decode(req); err != nil {
		return ErrGrant
	}
	return nil
}

func rejectDuplicateHelperKeys(decoder *json.Decoder, depth int) error {
	if depth > 32 {
		return ErrGrant
	}
	token, err := decoder.Token()
	if err != nil {
		return ErrGrant
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := map[string]bool{}
		for decoder.More() {
			name, err := decoder.Token()
			if err != nil {
				return ErrGrant
			}
			key, ok := name.(string)
			key = foldHelperJSONKey(key)
			if !ok || seen[key] {
				return ErrGrant
			}
			seen[key] = true
			if err := rejectDuplicateHelperKeys(decoder, depth+1); err != nil {
				return err
			}
		}
	case '[':
		for decoder.More() {
			if err := rejectDuplicateHelperKeys(decoder, depth+1); err != nil {
				return err
			}
		}
	default:
		return ErrGrant
	}
	closing, err := decoder.Token()
	if err != nil || (delim == '{' && closing != json.Delim('}')) ||
		(delim == '[' && closing != json.Delim(']')) {
		return ErrGrant
	}
	return nil
}

func foldHelperJSONKey(key string) string {
	return strings.Map(func(r rune) rune {
		smallest := r
		for next := unicode.SimpleFold(r); next != r; next = unicode.SimpleFold(next) {
			if next < smallest {
				smallest = next
			}
		}
		return smallest
	}, key)
}
