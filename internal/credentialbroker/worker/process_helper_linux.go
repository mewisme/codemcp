//go:build linux

package worker

import (
	"context"
	"net"

	"golang.org/x/sys/unix"
)

func (a *LinuxHelperOSAuthority) launchProcess(ctx context.Context, envelope processLaunchEnvelope, streams ProcessStreams) (ProcessHandle, error) {
	if a == nil || ctx == nil || ctx.Err() != nil {
		return nil, ErrUnprovisioned
	}
	if err := verifyServiceIdentity(a.config); err != nil {
		return nil, err
	}
	scope, err := LaunchGrantScope(a.config, envelope.Request)
	if err != nil || envelope.Grant.Scope != scope {
		return nil, ErrGrant
	}
	before, err := helperSocketIdentity(a.path, a.config.BrokerGID, true)
	if err != nil {
		return nil, err
	}
	connection, err := (&net.Dialer{Timeout: helperDeadline}).DialContext(ctx, "unixpacket", a.path)
	if err != nil {
		return nil, ErrAccess
	}
	conn, ok := connection.(*net.UnixConn)
	if !ok {
		connection.Close()
		return nil, ErrIdentity
	}
	peer, err := helperKernelPeer(conn)
	if err != nil || peer.Uid != 0 || peer.Gid != 0 {
		conn.Close()
		return nil, ErrIdentity
	}
	verify := func() error {
		current, err := helperSocketIdentity(a.path, a.config.BrokerGID, true)
		if err != nil || !sameHelperEndpoint(before, current) {
			return ErrIdentity
		}
		actual, err := helperKernelPeer(conn)
		if err != nil || *actual != *peer {
			return ErrIdentity
		}
		return nil
	}
	return startRemoteProcess(ctx, conn, verify, envelope, streams)
}

func sameProcessPeer(peer *unix.Ucred, uid, gid uint32) bool {
	return peer != nil && peer.Pid > 0 && peer.Uid == uid && peer.Gid == gid
}
