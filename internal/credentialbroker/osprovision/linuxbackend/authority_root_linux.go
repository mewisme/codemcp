//go:build linux

package linuxbackend

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

func initialNamespaceRoot() bool {
	if os.Geteuid() != 0 || os.Getuid() != 0 {
		return false
	}
	self, err := os.Readlink("/proc/self/ns/user")
	if err != nil || self != "user:[4026531837]" {
		return false
	}
	init, err := os.Readlink("/proc/1/ns/user")
	if err != nil || init != self {
		return false
	}
	selfPID, err := os.Readlink("/proc/self/ns/pid")
	if err != nil || selfPID != "pid:[4026531836]" {
		return false
	}
	initPID, err := os.Readlink("/proc/1/ns/pid")
	if err != nil || initPID != selfPID {
		return false
	}
	selfMount, err := os.Readlink("/proc/self/ns/mnt")
	if err != nil {
		return false
	}
	initMount, err := os.Readlink("/proc/1/ns/mnt")
	if err != nil || initMount != selfMount {
		return false
	}
	var root, initRoot unix.Stat_t
	if unix.Stat("/", &root) != nil || unix.Stat("/proc/1/root", &initRoot) != nil ||
		root.Dev != initRoot.Dev || root.Ino != initRoot.Ino {
		return false
	}
	for _, name := range []string{"/proc/self/uid_map", "/proc/self/gid_map", "/proc/1/uid_map", "/proc/1/gid_map"} {
		data, err := os.ReadFile(name)
		if err != nil || !initialIDMap(string(data)) {
			return false
		}
	}
	var caps [2]unix.CapUserData
	if err := unix.Capget(&unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}, &caps[0]); err != nil {
		return false
	}
	return caps[0].Effective&(1<<unix.CAP_SETUID) != 0 && caps[0].Effective&(1<<unix.CAP_SETGID) != 0 && caps[0].Effective&(1<<unix.CAP_DAC_OVERRIDE) != 0
}

func initialIDMap(data string) bool {
	fields := strings.Fields(data)
	if len(fields) != 3 {
		return false
	}
	first, err := strconv.ParseUint(fields[0], 10, 32)
	if err != nil || first != 0 {
		return false
	}
	second, err := strconv.ParseUint(fields[1], 10, 32)
	if err != nil || second != 0 {
		return false
	}
	length, err := strconv.ParseUint(fields[2], 10, 64)
	return err == nil && length == 4294967295
}
