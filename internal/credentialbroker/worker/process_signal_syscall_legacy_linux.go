//go:build linux && (386 || arm)

package worker

import "golang.org/x/sys/unix"

const (
	processGetresuidTrap = unix.SYS_GETRESUID32
	processGetresgidTrap = unix.SYS_GETRESGID32
	processSetresuidTrap = unix.SYS_SETRESUID32
	processSetresgidTrap = unix.SYS_SETRESGID32
	processSetfsuidTrap  = unix.SYS_SETFSUID32
	processSetfsgidTrap  = unix.SYS_SETFSGID32
	processSetgroupsTrap = unix.SYS_SETGROUPS32
)
