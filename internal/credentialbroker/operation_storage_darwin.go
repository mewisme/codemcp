//go:build darwin

package credentialbroker

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"time"

	"golang.org/x/sys/unix"
)

type operationMetadataWriter struct{ bytes.Buffer }

func (w *operationMetadataWriter) Write(data []byte) (int, error) {
	if len(data) > 8192-w.Len() {
		return 0, fmt.Errorf("operation metadata exceeds limit")
	}
	return w.Buffer.Write(data)
}

func operationStorageTrusted(fd int) bool {
	var fs unix.Statfs_t
	var before, after unix.Stat_t
	if unix.Fstatfs(fd, &fs) != nil || fs.Flags&unix.MNT_LOCAL == 0 || unix.Fstat(fd, &before) != nil {
		return false
	}
	copy, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return false
	}
	file := os.NewFile(uintptr(copy), "operation-permission-metadata")
	defer file.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/ls", "-Lde", "/dev/fd/3")
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C", "LC_ALL=C"}
	cmd.ExtraFiles = []*os.File{file}
	cmd.WaitDelay = time.Second
	var out operationMetadataWriter
	cmd.Stdout = &out
	if cmd.Run() != nil || ctx.Err() != nil || unix.Fstat(fd, &after) != nil ||
		before.Dev != after.Dev || before.Ino != after.Ino || before.Mode != after.Mode ||
		before.Uid != after.Uid || before.Gid != after.Gid || before.Ctim != after.Ctim {
		return false
	}
	return denyOnlyOperationMetadata(out.String())
}

func validNonceDirectoryLinks(n uint64) bool { return n >= 1 }

func operationKeyTimesEqual(a, b unix.Stat_t) bool { return a.Mtim == b.Mtim && a.Ctim == b.Ctim }
