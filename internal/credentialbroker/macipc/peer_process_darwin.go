//go:build darwin

package macipc

import (
	"net"

	"golang.org/x/sys/unix"
)

func verifiedPeerProcess(conn *net.UnixConn, expectedUID, socketGID uint32) (peerProcessSnapshot, error) {
	cred, err := peerCredentials(conn)
	if err != nil {
		return peerProcessSnapshot{}, ErrIdentity
	}
	pid, err := peerPID(conn)
	if err != nil {
		return peerProcessSnapshot{}, ErrIdentity
	}
	proc, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || proc == nil || proc.Proc.P_pid != int32(pid) ||
		proc.Eproc.Ucred.Uid != cred.Uid || proc.Eproc.Ucred.Ngroups != cred.Ngroups ||
		cred.Ngroups < 1 || int(cred.Ngroups) > len(cred.Groups) ||
		int(proc.Eproc.Ucred.Ngroups) > len(proc.Eproc.Ucred.Groups) {
		return peerProcessSnapshot{}, ErrIdentity
	}
	var groups [16]uint32
	for i := 0; i < int(cred.Ngroups); i++ {
		if cred.Groups[i] != proc.Eproc.Ucred.Groups[i] {
			return peerProcessSnapshot{}, ErrIdentity
		}
		groups[i] = cred.Groups[i]
	}
	peer := peerProcessSnapshot{
		PID: pid, StartedSec: proc.Proc.P_starttime.Sec, StartedUsec: proc.Proc.P_starttime.Usec,
		RealUID: proc.Eproc.Pcred.P_ruid, SavedUID: proc.Eproc.Pcred.P_svuid,
		EffectiveUID: cred.Uid, RealGID: proc.Eproc.Pcred.P_rgid,
		SavedGID: proc.Eproc.Pcred.P_svgid, Groups: groups, GroupCount: cred.Ngroups,
	}
	if !trustedPeerProcess(peer, expectedUID, socketGID) {
		return peerProcessSnapshot{}, ErrIdentity
	}
	return peer, nil
}
