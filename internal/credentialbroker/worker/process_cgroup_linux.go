//go:build linux

package worker

import (
	"context"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

type linuxProcessGroup struct {
	parent int
	fd     int
	name   string
	file   FileIdentity
}

func openProcessCgroupRoot(path string) (int, error) {
	const base = "/sys/fs/cgroup"
	if !canonicalPath(path) || !strings.HasPrefix(path, base+"/") {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Open(base, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, ErrUnprovisioned
	}
	if _, err := processCgroupIdentity(fd); err != nil {
		unix.Close(fd)
		return -1, err
	}
	for _, part := range strings.Split(strings.TrimPrefix(path, base+"/"), "/") {
		next, err := linuxOpenChild(fd, part)
		unix.Close(fd)
		if err != nil {
			return -1, err
		}
		fd = next
		if _, err := processCgroupIdentity(fd); err != nil {
			unix.Close(fd)
			return -1, err
		}
	}
	kind, err := readProcessCgroupFile(fd, "cgroup.type")
	if err != nil || string(kind) != "domain\n" {
		unix.Close(fd)
		return -1, ErrUnsupported
	}
	procs, err := readProcessCgroupFile(fd, "cgroup.procs")
	if err != nil || len(procs) != 0 {
		unix.Close(fd)
		return -1, ErrAccess
	}
	controls, err := readProcessCgroupFile(fd, "cgroup.subtree_control")
	if err != nil || !cgroupWorkerControllers(controls) {
		unix.Close(fd)
		return -1, ErrUnsupported
	}
	kill, err := openProcessCgroupControl(fd, "cgroup.kill")
	if err != nil {
		unix.Close(fd)
		return -1, err
	}
	unix.Close(kill)
	return fd, nil
}

func cgroupWorkerControllers(data []byte) bool {
	seen := make(map[string]bool)
	for _, controller := range strings.Fields(string(data)) {
		if seen[controller] {
			return false
		}
		seen[controller] = true
	}
	return seen["memory"] && seen["pids"]
}

func processCgroupIdentity(fd int) (FileIdentity, error) {
	var st unix.Stat_t
	var fs unix.Statfs_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Uid != 0 ||
		st.Gid != 0 || st.Mode&0022 != 0 || unix.Fstatfs(fd, &fs) != nil || fs.Type != unix.CGROUP2_SUPER_MAGIC {
		return FileIdentity{}, ErrIdentity
	}
	return FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}, nil
}

func openProcessGroup(parent int, name string, expected FileIdentity) (*linuxProcessGroup, error) {
	if len(name) != len("worker-")+32 || !strings.HasPrefix(name, "worker-") || !lowerHex(name[len("worker-"):], 32) {
		return nil, ErrGrant
	}
	fd, err := linuxOpenChild(parent, name)
	if err != nil {
		return nil, err
	}
	file, err := processCgroupIdentity(fd)
	if err != nil || expected != (FileIdentity{}) && file != expected {
		unix.Close(fd)
		return nil, ErrIdentity
	}
	g := &linuxProcessGroup{parent: parent, fd: fd, name: name, file: file}
	if err := g.verify(); err != nil {
		unix.Close(fd)
		return nil, err
	}
	return g, nil
}

func (g *linuxProcessGroup) verify() error {
	if g == nil || g.fd < 0 || g.parent < 0 {
		return ErrIdentity
	}
	file, err := processCgroupIdentity(g.fd)
	var linked unix.Stat_t
	if err != nil || file != g.file || unix.Fstatat(g.parent, g.name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		linked.Mode&unix.S_IFMT != unix.S_IFDIR || linked.Uid != 0 || linked.Gid != 0 || linked.Mode&0022 != 0 ||
		g.file != (FileIdentity{Device: uint64(linked.Dev), Inode: linked.Ino}) {
		return ErrIdentity
	}
	return nil
}

func readProcessCgroupFile(dir int, name string) ([]byte, error) {
	if name != "cgroup.events" && name != "cgroup.procs" && name != "cgroup.type" && name != "cgroup.subtree_control" {
		return nil, ErrUnsafePath
	}
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, ErrUnsupported
	}
	file := os.NewFile(uintptr(fd), "worker-process-control")
	defer file.Close()
	var st unix.Stat_t
	var fs unix.Statfs_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Uid != 0 ||
		st.Mode&0022 != 0 || unix.Fstatfs(fd, &fs) != nil || fs.Type != unix.CGROUP2_SUPER_MAGIC {
		return nil, ErrIdentity
	}
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	if err != nil || len(data) > 4096 {
		return nil, ErrAccess
	}
	return data, nil
}

func cgroupPopulated(data []byte) (bool, error) {
	if len(data) == 0 || len(data) > 4096 || data[len(data)-1] != '\n' || strings.ContainsRune(string(data), 0) {
		return false, ErrAccess
	}
	seen := make(map[string]bool)
	populated := false
	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || seen[fields[0]] {
			return false, ErrAccess
		}
		seen[fields[0]] = true
		if _, err := strconv.ParseUint(fields[1], 10, 64); err != nil {
			return false, ErrAccess
		}
		if fields[0] == "populated" || fields[0] == "frozen" {
			if fields[1] != "0" && fields[1] != "1" {
				return false, ErrAccess
			}
			if fields[0] == "populated" {
				populated = fields[1] == "1"
			}
		}
	}
	if !seen["populated"] {
		return false, ErrAccess
	}
	return populated, nil
}

func (g *linuxProcessGroup) empty() (bool, error) {
	if err := g.verify(); err != nil {
		return false, err
	}
	data, err := readProcessCgroupFile(g.fd, "cgroup.events")
	if err != nil {
		return false, err
	}
	populated, err := cgroupPopulated(data)
	return !populated, err
}

func (g *linuxProcessGroup) kill() error {
	if err := g.verify(); err != nil {
		return err
	}
	fd, err := openProcessCgroupControl(g.fd, "cgroup.kill")
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	if n, err := unix.Write(fd, []byte("1")); err != nil || n != 1 {
		return ErrAccess
	}
	return nil
}

func openProcessCgroupControl(dir int, name string) (int, error) {
	if name != "cgroup.kill" && name != "pids.max" && name != "memory.max" {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Openat(dir, name, unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, ErrUnsupported
	}
	var st unix.Stat_t
	var fs unix.Statfs_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Uid != 0 ||
		st.Mode&0022 != 0 || unix.Fstatfs(fd, &fs) != nil || fs.Type != unix.CGROUP2_SUPER_MAGIC {
		unix.Close(fd)
		return -1, ErrIdentity
	}
	return fd, nil
}

func (g *linuxProcessGroup) stop(ctx context.Context) error {
	if ctx == nil || ctx.Err() != nil {
		return ErrAccess
	}
	if err := g.kill(); err != nil {
		return err
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		empty, err := g.empty()
		if err != nil || empty {
			return err
		}
		select {
		case <-ctx.Done():
			return errors.Join(ErrAccess, ctx.Err())
		case <-ticker.C:
		}
	}
}

func (g *linuxProcessGroup) remove() error {
	empty, err := g.empty()
	if err != nil || !empty {
		return ErrAccess
	}
	if err := g.verify(); err != nil {
		return err
	}
	if err := unix.Unlinkat(g.parent, g.name, unix.AT_REMOVEDIR); err != nil {
		return errors.Join(ErrAccess, err)
	}
	return nil
}

func lowerHex(value string, size int) bool {
	if len(value) != size {
		return false
	}
	for _, ch := range value {
		if ch < '0' || ch > '9' {
			if ch < 'a' || ch > 'f' {
				return false
			}
		}
	}
	return true
}

func processGroupName(executionID string) string { return "worker-" + executionID }
