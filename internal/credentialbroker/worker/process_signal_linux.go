//go:build linux

package worker

import (
	"context"
	"os"
	"runtime"
	"slices"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

type processSignalIdentity struct {
	uids   [3]uint32
	gids   [3]uint32
	fsuid  uint32
	fsgid  uint32
	groups []int
	caps   [2]unix.CapUserData
}

func readProcessSignalIdentity() (id processSignalIdentity, err error) {
	for _, item := range []struct {
		trap uintptr
		ids  *[3]uint32
	}{{processGetresuidTrap, &id.uids}, {processGetresgidTrap, &id.gids}} {
		if _, _, errno := syscall.RawSyscall(item.trap, uintptr(unsafe.Pointer(&item.ids[0])),
			uintptr(unsafe.Pointer(&item.ids[1])), uintptr(unsafe.Pointer(&item.ids[2]))); errno != 0 {
			return id, ErrIdentity
		}
	}
	if id.fsuid, err = currentLinuxFilesystemID(processSetfsuidTrap); err != nil {
		return id, ErrIdentity
	}
	if id.fsgid, err = currentLinuxFilesystemID(processSetfsgidTrap); err != nil {
		return id, ErrIdentity
	}
	id.groups, err = os.Getgroups()
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	if err != nil || unix.Capget(&header, &id.caps[0]) != nil {
		return id, ErrIdentity
	}
	return id, nil
}

func setProcessSignalIDs(trap uintptr, real, effective, saved uint32) error {
	if _, _, errno := syscall.RawSyscall(trap, uintptr(real), uintptr(effective), uintptr(saved)); errno != 0 {
		return ErrIdentity
	}
	return nil
}

func setProcessSignalGroups(groups []int) error {
	ids := make([]uint32, len(groups))
	for i, group := range groups {
		ids[i] = uint32(group)
	}
	var errno syscall.Errno
	if len(ids) == 0 {
		_, _, errno = syscall.RawSyscall(processSetgroupsTrap, 0, 0, 0)
	} else {
		_, _, errno = syscall.RawSyscall(processSetgroupsTrap, uintptr(len(ids)), uintptr(unsafe.Pointer(&ids[0])), 0)
	}
	runtime.KeepAlive(ids)
	if errno != 0 {
		return ErrIdentity
	}
	return nil
}

func signalWorkerProcess(ctx context.Context, child *os.Process, uid, gid uint32) error {
	if ctx == nil || child == nil || uid == 0 || uid == ^uint32(0) || gid == 0 || gid == ^uint32(0) {
		return ErrIdentity
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if verifyProcessLaunchRuntime() != nil {
		return ErrIdentity
	}
	original, err := readProcessSignalIdentity()
	if err != nil || original.uids != [3]uint32{} || original.gids != [3]uint32{} || original.fsuid != 0 || original.fsgid != 0 {
		return ErrIdentity
	}
	// Raw credential changes stay on this thread. Never return an altered thread
	// to Go, even when signalling or a partial transition fails.
	defer func() {
		uidErr := setProcessSignalIDs(processSetresuidTrap, 0, 0, 0)
		gidErr := setProcessSignalIDs(processSetresgidTrap, 0, 0, 0)
		groupsErr := setProcessSignalGroups(original.groups)
		restored, err := readProcessSignalIdentity()
		if uidErr != nil || gidErr != nil || groupsErr != nil || err != nil ||
			restored.uids != original.uids || restored.gids != original.gids || restored.fsuid != original.fsuid ||
			restored.fsgid != original.fsgid || restored.caps != original.caps || !slices.Equal(restored.groups, original.groups) {
			os.Exit(1)
		}
	}()
	if setProcessSignalGroups(nil) != nil || setProcessSignalIDs(processSetresgidTrap, gid, gid, 0) != nil ||
		setProcessSignalIDs(processSetresuidTrap, uid, uid, 0) != nil {
		return ErrIdentity
	}
	worker, err := readProcessSignalIdentity()
	expectedCaps := original.caps
	expectedCaps[0].Effective, expectedCaps[1].Effective = 0, 0
	if err != nil || worker.uids != [3]uint32{uid, uid, 0} || worker.gids != [3]uint32{gid, gid, 0} ||
		worker.fsuid != uid || worker.fsgid != gid || len(worker.groups) != 0 || worker.caps != expectedCaps {
		return ErrIdentity
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return terminateProcessChild(child)
}

func terminateProcessChild(child *os.Process) error {
	if child == nil {
		return ErrIdentity
	}
	// Use only the exec.Cmd child handle: Go pins a pidfd, or serializes the
	// unreaped child PID against Wait. Reopening a numeric PID is unsafe here.
	return child.Signal(syscall.SIGTERM)
}
