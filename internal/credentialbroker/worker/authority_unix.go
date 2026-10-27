//go:build linux || darwin

package worker

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func unixDirectoryNames(fd int) ([]string, error) {
	dup, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(dup), "pinned-directory")
	defer file.Close()
	names, err := file.Readdirnames(100001)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	if err != nil || len(names) > 100000 {
		return nil, ErrUnsafePath
	}
	return names, nil
}

const workerProbeScript = `for p do
  if test -n probe 2>/dev/null 3< "$p"; then r=1; else r=0; fi
  if test -w "$p" 2>/dev/null; then w=1; else w=0; fi
  if cd -P "$p" 2>/dev/null; then x=1; else x=0; fi
  printf '%s%s%s\n' "$r" "$w" "$x"
done`

func unixWorkerProbes(ctx context.Context, uid, gid uint32, paths []string) ([]string, error) {
	if ctx == nil || ctx.Err() != nil || uid == 0 || gid == 0 {
		return nil, ErrAccess
	}
	if len(paths) == 0 || len(paths) > 128 {
		return nil, ErrAccess
	}
	for _, path := range paths {
		if !canonicalPath(path) || path == "/" || len(path) > 4096 {
			return nil, ErrUnsafePath
		}
	}
	args := append([]string{"-c", workerProbeScript, "worker-probe"}, paths...)
	cmd := exec.CommandContext(ctx, "/bin/sh", args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.Dir = "/"
	cmd.WaitDelay = time.Second
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
		Uid: uid, Gid: gid, Groups: []uint32{}, NoSetGroups: false,
	}}
	data, err := cmd.Output()
	if err != nil {
		return nil, errors.Join(ErrAccess, err)
	}
	if len(data) != len(paths)*4 {
		return nil, ErrAccess
	}
	return decodeWorkerProbes(data, len(paths))
}

func decodeWorkerProbes(data []byte, count int) ([]string, error) {
	if count < 1 || count > 128 || len(data) != count*4 {
		return nil, ErrAccess
	}
	results := make([]string, count)
	for i := range results {
		line := string(data[i*4 : i*4+4])
		if line[3] != '\n' || strings.Trim(line[:3], "01") != "" {
			return nil, ErrAccess
		}
		results[i] = line[:3]
	}
	return results, nil
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
