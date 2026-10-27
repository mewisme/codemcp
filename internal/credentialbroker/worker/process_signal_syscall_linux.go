//go:build linux && !386 && !arm

package worker

import "golang.org/x/sys/unix"

const (
	processGetresuidTrap = unix.SYS_GETRESUID
	processGetresgidTrap = unix.SYS_GETRESGID
	processSetresuidTrap = unix.SYS_SETRESUID
	processSetresgidTrap = unix.SYS_SETRESGID
	processSetfsuidTrap  = unix.SYS_SETFSUID
	processSetfsgidTrap  = unix.SYS_SETFSGID
	processSetgroupsTrap = unix.SYS_SETGROUPS
)
