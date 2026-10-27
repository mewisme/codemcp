//go:build linux

package credentialbroker

import "golang.org/x/sys/unix"

func trustedNonceFilesystem(kind int64) bool {
	switch uint32(kind) {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}

func operationStorageTrusted(fd int) bool {
	var fs unix.Statfs_t
	return unix.Fstatfs(fd, &fs) == nil && trustedNonceFilesystem(int64(fs.Type))
}

func validNonceDirectoryLinks(n uint64) bool { return n >= 2 }

func operationKeyTimesEqual(a, b unix.Stat_t) bool { return a.Mtim == b.Mtim && a.Ctim == b.Ctim }
