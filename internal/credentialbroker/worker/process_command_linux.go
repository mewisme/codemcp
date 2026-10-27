//go:build linux

package worker

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

func pinWorkerProcessCommand(req LaunchRequest) (int, int, *os.File, error) {
	executable, directory := -1, -1
	var script *os.File
	err := withWorkerFilesystemIdentity(req.Lease.Request.WorkerUID, req.Lease.Request.WorkerGID, func() error {
		var err error
		executable, directory, err = pinProcessCommand(req)
		if err == nil {
			script, err = openPinnedProcessScript(executable)
			if err != nil {
				unix.Close(executable)
				unix.Close(directory)
				executable, directory = -1, -1
			}
		}
		return err
	})
	return executable, directory, script, err
}

func openPinnedProcessScript(executable int) (*os.File, error) {
	fd, err := unix.Open("/proc/self/fd/"+strconv.Itoa(executable), unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.EACCES) {
		return nil, nil
	}
	if err != nil {
		return nil, ErrAccess
	}
	file := os.NewFile(uintptr(fd), "worker-executable")
	var header [2]byte
	n, err := file.ReadAt(header[:], 0)
	if err != nil && !errors.Is(err, io.EOF) {
		file.Close()
		return nil, ErrAccess
	}
	if n == 2 && string(header[:]) == "#!" {
		return file, nil
	}
	file.Close()
	return nil, nil
}

func withWorkerFilesystemIdentity(uid, gid uint32, fn func() error) error {
	if fn == nil || uid == 0 || uid == ^uint32(0) || gid == 0 || gid == ^uint32(0) || linuxHelperPrivileges() != nil {
		return ErrIdentity
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if verifyProcessLaunchRuntime() != nil {
		return ErrIdentity
	}
	originalUID, uidErr := currentLinuxFilesystemID(unix.SYS_SETFSUID)
	originalGID, gidErr := currentLinuxFilesystemID(unix.SYS_SETFSGID)
	groups, err := os.Getgroups()
	if uidErr != nil || gidErr != nil || err != nil || originalUID != 0 || originalGID != 0 {
		return ErrIdentity
	}
	originalGroups := make([]uint32, len(groups))
	for i, group := range groups {
		if group != 0 {
			return ErrIdentity
		}
		originalGroups[i] = uint32(group)
	}
	// These raw credential syscalls affect only the locked thread, unlike Go's process-wide Setgroups.
	defer func() {
		_ = unix.Setfsuid(0)
		_ = unix.Setfsgid(0)
		var groupErr syscall.Errno
		if len(originalGroups) == 0 {
			_, _, groupErr = syscall.RawSyscall(unix.SYS_SETGROUPS, 0, 0, 0)
		} else {
			_, _, groupErr = syscall.RawSyscall(unix.SYS_SETGROUPS, uintptr(len(originalGroups)), uintptr(unsafe.Pointer(&originalGroups[0])), 0)
		}
		runtime.KeepAlive(originalGroups)
		u, ue := currentLinuxFilesystemID(unix.SYS_SETFSUID)
		g, ge := currentLinuxFilesystemID(unix.SYS_SETFSGID)
		restored, groupsErr := os.Getgroups()
		if groupErr != 0 || ue != nil || ge != nil || u != 0 || g != 0 || groupsErr != nil || len(restored) != len(originalGroups) {
			os.Exit(1)
		}
		for _, group := range restored {
			if group != 0 {
				os.Exit(1)
			}
		}
	}()
	if _, _, err := syscall.RawSyscall(unix.SYS_SETGROUPS, 0, 0, 0); err != 0 {
		return ErrIdentity
	}
	if unix.Setfsgid(int(gid)) != nil || unix.Setfsuid(int(uid)) != nil {
		return ErrIdentity
	}
	u, ue := currentLinuxFilesystemID(unix.SYS_SETFSUID)
	g, ge := currentLinuxFilesystemID(unix.SYS_SETFSGID)
	actualGroups, groupsErr := os.Getgroups()
	if ue != nil || ge != nil || groupsErr != nil || u != uid || g != gid || len(actualGroups) != 0 {
		return ErrIdentity
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if unix.Capget(&header, &caps[0]) != nil || caps[0].Effective != 1<<unix.CAP_SETUID|1<<unix.CAP_SETGID || caps[1].Effective != 0 {
		return ErrIdentity
	}
	return fn()
}

func pinProcessCommand(req LaunchRequest) (int, int, error) {
	if _, err := LaunchRequestDigest(req); err != nil {
		return -1, -1, err
	}
	root, err := unix.Open("/", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, -1, ErrAccess
	}
	defer unix.Close(root)
	workspace, err := unix.Openat2(root, strings.TrimPrefix(req.Lease.Request.WorkspaceRoot, "/"), &unix.OpenHow{
		Flags: uint64(unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC), Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return -1, -1, ErrUnsafePath
	}
	defer unix.Close(workspace)
	var fs unix.Statfs_t
	if unix.Fstatfs(workspace, &fs) != nil || !leaseFilesystemAllowed(int64(fs.Type)) {
		return -1, -1, ErrUnsafePath
	}
	rel, err := filepath.Rel(req.Lease.Request.WorkspaceRoot, req.Directory)
	if err != nil {
		return -1, -1, ErrUnsafePath
	}
	directory, err := unix.Openat2(workspace, rel, &unix.OpenHow{
		Flags: uint64(unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC), Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	})
	if err != nil {
		return -1, -1, ErrUnsafePath
	}
	executable, err := unix.Open(req.Executable, unix.O_PATH|unix.O_CLOEXEC, 0)
	if err != nil {
		unix.Close(directory)
		return -1, -1, ErrAccess
	}
	var st unix.Stat_t
	if unix.Fstat(executable, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Mode&0111 == 0 ||
		unix.Fstatfs(executable, &fs) != nil || !leaseFilesystemAllowed(int64(fs.Type)) {
		unix.Close(directory)
		unix.Close(executable)
		return -1, -1, ErrAccess
	}
	// Stdio relocation must not replace a pinned executable descriptor before exec.
	pinned, err := unix.FcntlInt(uintptr(executable), unix.F_DUPFD_CLOEXEC, 3)
	unix.Close(executable)
	if err != nil {
		unix.Close(directory)
		return -1, -1, ErrAccess
	}
	return pinned, directory, nil
}
