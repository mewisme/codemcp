//go:build linux

package provision

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func inspectLinuxSocketAccess(req OperatorPreviewRequest, probe linuxProvisionProbe, present []bool, memberships [][]int) (LinuxSocketInspection, error) {
	access := req.SocketAccess
	proof := LinuxSocketInspection{VerificationBlocker: "socket_access_group_unprovisioned"}
	byName, nameErr := probe.groupByName(access.Group)
	byID, idErr := probe.groupByID(strconv.Itoa(access.GID))
	for _, err := range []error{nameErr, idErr} {
		if err != nil && !linuxLookupAbsent(err) {
			return LinuxSocketInspection{}, errors.Join(ErrIdentity, err)
		}
	}
	switch {
	case nameErr == nil && idErr == nil:
		if byName == nil || byID == nil || byName.Name != access.Group ||
			byID.Name != access.Group || byName.Gid != strconv.Itoa(access.GID) ||
			byID.Gid != byName.Gid {
			return LinuxSocketInspection{}, ErrIdentity
		}
		proof.GroupPresent = true
	case !linuxLookupAbsent(nameErr) || !linuxLookupAbsent(idErr):
		return LinuxSocketInspection{}, ErrIdentity
	}
	member := func(index int) bool {
		for _, gid := range memberships[index] {
			if gid == access.GID {
				return true
			}
		}
		return false
	}
	if present[2] && member(2) {
		return LinuxSocketInspection{}, fmt.Errorf("%w: worker belongs to broker socket-access group", ErrIdentity)
	}
	if present[1] && member(1) && !proof.GroupPresent {
		return LinuxSocketInspection{}, ErrIdentity
	}
	if present[1] && proof.GroupPresent && !member(1) {
		return LinuxSocketInspection{}, fmt.Errorf("%w: controller lacks broker socket-access group", ErrIdentity)
	}
	if err := verifyLinuxSocketGroupNSS(*access, req.Principals.Controller.Account, proof.GroupPresent, probe.getent); err != nil {
		return LinuxSocketInspection{}, err
	}
	proof.ControllerMembershipVerified = present[1] && proof.GroupPresent && member(1)
	proof.WorkerExclusionVerified = present[2] && proof.GroupPresent && !member(2)

	directory := filepath.Dir(access.Path)
	directoryPresent, err := inspectLinuxSocketDirectory(directory, req.Principals.Broker.UID, access.GID, probe.lstat)
	if err != nil {
		return LinuxSocketInspection{}, err
	}
	proof.DirectoryPresent, proof.DirectoryVerified = directoryPresent, directoryPresent
	info, err := probe.lstat(access.Path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return LinuxSocketInspection{}, errors.Join(ErrUnsafePath, err)
	}
	if err == nil {
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || info.Mode()&os.ModeSocket == 0 || info.Mode()&os.ModeSymlink != 0 ||
			info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 ||
			info.Mode().Perm() != 0660 || st.Nlink != 1 ||
			st.Uid != uint32(req.Principals.Broker.UID) || st.Gid != uint32(access.GID) ||
			!directoryPresent || !proof.GroupPresent {
			return LinuxSocketInspection{}, fmt.Errorf("%w: Unix broker socket metadata not protected", ErrUnsafePath)
		}
		proof.EndpointPresent, proof.EndpointVerified = true, true
	}
	switch {
	case !proof.GroupPresent:
		proof.VerificationBlocker = "socket_access_group_unprovisioned"
	case !proof.ControllerMembershipVerified || !proof.WorkerExclusionVerified:
		proof.VerificationBlocker = "principal_membership_not_verified"
	case !proof.DirectoryVerified:
		proof.VerificationBlocker = "socket_directory_unprovisioned"
	case !proof.EndpointVerified:
		proof.VerificationBlocker = "socket_endpoint_not_present"
	default:
		proof.VerificationBlocker = "effective_service_and_group_exclusivity_unverified"
	}
	return proof, nil
}

func inspectLinuxSocketDirectory(directory string, brokerUID, socketGID int, lstat func(string) (os.FileInfo, error)) (bool, error) {
	parts := strings.Split(strings.TrimPrefix(directory, "/"), "/")
	current := "/"
	for index := -1; index < len(parts); index++ {
		if index >= 0 {
			current = filepath.Join(current, parts[index])
		}
		info, err := lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, errors.Join(ErrUnsafePath, err)
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return false, fmt.Errorf("%w: socket directory ancestor %q is unsafe", ErrUnsafePath, current)
		}
		last := index == len(parts)-1
		if last {
			if st.Uid != uint32(brokerUID) || st.Gid != uint32(socketGID) ||
				info.Mode()&os.ModeSetgid == 0 ||
				info.Mode()&(os.ModeSetuid|os.ModeSticky) != 0 || info.Mode().Perm() != 0710 {
				return false, fmt.Errorf("%w: socket directory must be broker-owned mode 02710", ErrUnsafePath)
			}
			continue
		}
		mode := info.Mode()
		if (st.Uid != 0 && st.Uid != uint32(brokerUID)) ||
			mode.Perm()&0022 != 0 || mode&os.ModeSetuid != 0 ||
			(mode.Perm()&0001 == 0 && (st.Gid != uint32(socketGID) || mode.Perm()&0010 == 0)) ||
			(mode.Perm()&0001 == 0 && (st.Uid != uint32(brokerUID) || mode.Perm()&0100 == 0)) {
			return false, fmt.Errorf("%w: socket ancestor %q blocks trusted traversal", ErrUnsafePath, current)
		}
	}
	return true, nil
}
