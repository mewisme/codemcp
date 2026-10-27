//go:build linux

package main

import (
	"bytes"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

// The helper requires bounded capabilities for worker-owned resource mutation and kernel probes.
func verifyRootHelperRuntime() error {
	if os.Getuid() != 0 || os.Geteuid() != 0 || os.Getgid() != 0 || os.Getegid() != 0 {
		return errHelperPolicy
	}
	groups, err := os.Getgroups()
	if err != nil {
		return errHelperPolicy
	}
	for _, group := range groups {
		if group != 0 {
			return errHelperPolicy
		}
	}
	var header unix.CapUserHeader
	header.Version = unix.LINUX_CAPABILITY_VERSION_3
	var capabilities [2]unix.CapUserData
	if unix.Capget(&header, &capabilities[0]) != nil {
		return errHelperPolicy
	}
	allowed := uint32(worker.LinuxHelperCapabilityMask)
	if capabilities[0].Effective != allowed || capabilities[0].Permitted != allowed ||
		capabilities[0].Inheritable != 0 || capabilities[1].Effective != 0 ||
		capabilities[1].Permitted != 0 || capabilities[1].Inheritable != 0 {
		return errHelperPolicy
	}
	status, err := os.ReadFile("/proc/self/status")
	if err != nil || !verifyRootHelperStatus(status, uint64(allowed)) {
		return errHelperPolicy
	}
	return nil
}

func verifyRootHelperStatus(status []byte, allowed uint64) bool {
	if len(status) == 0 || len(status) > 1<<20 || bytes.IndexByte(status, 0) >= 0 {
		return false
	}
	fields := map[string]string{}
	for _, line := range strings.Split(string(status), "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		switch key {
		case "Uid", "Gid", "Groups", "CapEff", "CapPrm", "CapBnd", "CapAmb", "CapInh", "NoNewPrivs":
			if _, exists := fields[key]; exists {
				return false
			}
			fields[key] = strings.TrimSpace(value)
		}
	}
	if len(fields) != 9 || fields["Uid"] != "0\t0\t0\t0" || fields["Gid"] != "0\t0\t0\t0" ||
		(fields["Groups"] != "" && fields["Groups"] != "0") || fields["NoNewPrivs"] != "1" {
		return false
	}
	for _, key := range []string{"CapEff", "CapPrm", "CapBnd", "CapAmb", "CapInh"} {
		value, err := strconv.ParseUint(fields[key], 16, 64)
		if err != nil {
			return false
		}
		expected := allowed
		if key == "CapAmb" || key == "CapInh" {
			expected = 0
		}
		if value != expected {
			return false
		}
	}
	return true
}
