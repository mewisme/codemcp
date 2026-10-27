//go:build linux

package worker

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/unix"
)

// LinuxPrivilegedAuthority is the OS-side implementation for a separately
// provisioned, privileged helper. It must not run in the unprivileged broker.
// An authenticated controller-to-helper transport is deliberately not implied.
type LinuxPrivilegedAuthority struct {
	config    Config
	processes atomic.Pointer[LinuxProcessSupervisor]
}

func NewLinuxPrivilegedAuthority(cfg Config) (*LinuxPrivilegedAuthority, error) {
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if err := linuxHelperPrivileges(); err != nil {
		return nil, err
	}
	if cfg.BrokerUID == 0 || cfg.BrokerGID == 0 ||
		cfg.ControllerUID == 0 || cfg.ControllerGID == 0 ||
		cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerGID == cfg.ControllerGID ||
		!knownUnixPrincipal(cfg.BrokerUID, cfg.BrokerGID) ||
		!knownUnixPrincipal(cfg.ControllerUID, cfg.ControllerGID) {
		return nil, ErrIdentity
	}
	copyCfg := cfg
	copyCfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	return &LinuxPrivilegedAuthority{config: copyCfg}, nil
}

func linuxHelperPrivileges() error {
	if os.Getuid() != 0 || os.Geteuid() != 0 || !linuxInitialNamespaceRoot() {
		return ErrUnprovisioned
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&header, &data[0]); err != nil {
		return errors.Join(ErrUnprovisioned, err)
	}
	if uint64(data[0].Effective)&LinuxHelperCapabilityMask != LinuxHelperCapabilityMask {
		return ErrUnprovisioned
	}
	return nil
}

// Root inside a nested unprivileged user namespace is not an OS-level
// privileged helper: CAP_SETUID and filesystem ownership are scoped to that
// namespace. Never promote a rootless fixture's capabilities into authority
// over the host's independently provisioned broker/worker identities.
func linuxInitialNamespaceRoot() bool {
	self, err := os.Readlink("/proc/self/ns/user")
	if err != nil {
		return false
	}
	init, err := os.Readlink("/proc/1/ns/user")
	if err != nil || init != self {
		return false
	}
	for _, path := range []string{"/proc/self/uid_map", "/proc/self/gid_map", "/proc/1/uid_map", "/proc/1/gid_map"} {
		mapped, err := os.ReadFile(path)
		if err != nil || !linuxFullIdentityMap(string(mapped)) {
			return false
		}
	}
	return true
}

func linuxFullIdentityMap(value string) bool {
	parts := strings.Fields(value)
	if len(parts) != 3 {
		return false
	}
	for i, expected := range []uint64{0, 0, 4294967295} {
		n, err := strconv.ParseUint(parts[i], 10, 64)
		if err != nil || n != expected {
			return false
		}
	}
	return true
}

func (a *LinuxPrivilegedAuthority) validateLease(lease RootLease) error {
	if a == nil {
		return ErrUnprovisioned
	}
	if err := linuxHelperPrivileges(); err != nil {
		return err
	}
	if err := validateRequest(a.config, lease.Request); err != nil {
		return err
	}
	if !knownUnixPrincipal(lease.Request.WorkerUID, lease.Request.WorkerGID) ||
		!knownUnixPrincipal(a.config.ControllerUID, a.config.ControllerGID) ||
		lease.File.Device == 0 || lease.File.Inode == 0 {
		return ErrIdentity
	}
	return nil
}

func (a *LinuxPrivilegedAuthority) openLeasedRoot(lease RootLease, uid, gid uint32) (int, int, error) {
	if err := a.validateLease(lease); err != nil {
		return -1, -1, err
	}
	parent, err := openStagingParent(a.config)
	if err != nil {
		return -1, -1, err
	}
	root, err := linuxOpenChild(parent, filepath.Base(lease.Request.Root))
	if err != nil {
		unix.Close(parent)
		return -1, -1, err
	}
	var st, linked unix.Stat_t
	err = unix.Fstat(root, &st)
	if err == nil && !privateWorkerDirectory(&st, uid, gid) {
		err = ErrUnsafePath
	}
	if err == nil && (uint64(st.Dev) != lease.File.Device || st.Ino != lease.File.Inode) {
		err = ErrUnsafePath
	}
	if err == nil {
		err = unix.Fstatat(parent, filepath.Base(lease.Request.Root), &linked, unix.AT_SYMLINK_NOFOLLOW)
		if err == nil && !sameRootState(&st, &linked) {
			err = ErrUnsafePath
		}
	}
	if err != nil {
		unix.Close(root)
		unix.Close(parent)
		return -1, -1, errors.Join(ErrUnsafePath, err)
	}
	return parent, root, nil
}

func linuxOpenChild(parent int, name string) (int, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Openat2(parent, name, &unix.OpenHow{
		Flags:   uint64(unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	})
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) {
		return -1, errors.Join(ErrUnsupported, err)
	}
	if err != nil {
		return -1, errors.Join(ErrUnsafePath, err)
	}
	return fd, nil
}

func linuxDirectoryNames(fd int) ([]string, error) {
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

func (a *LinuxPrivilegedAuthority) ProvisionRoot(ctx context.Context, lease RootLease) error {
	if a == nil {
		return ErrUnprovisioned
	}
	if ctx == nil {
		return ErrGrant
	}
	parent, root, err := a.openLeasedRoot(lease, a.config.ControllerUID, a.config.ControllerGID)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	defer unix.Close(root)
	names, err := linuxDirectoryNames(root)
	if err != nil || len(names) != 0 {
		return ErrUnsafePath
	}
	dirs := map[string]int{lease.Request.Root: root}
	defer func() {
		for path, fd := range dirs {
			if path != lease.Request.Root {
				unix.Close(fd)
			}
		}
	}()
	for _, path := range expectedDirectories(lease.Request.Root)[1:] {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := filepath.Base(path)
		fd, ok := dirs[filepath.Dir(path)]
		if !ok {
			return ErrUnsafePath
		}
		if err := unix.Mkdirat(fd, name, 0700); err != nil {
			return errors.Join(ErrUnsafePath, err)
		}
		child, err := linuxOpenChild(fd, name)
		if err != nil {
			return err
		}
		dirs[path] = child
		var st unix.Stat_t
		if err := unix.Fstat(child, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR ||
			st.Nlink < 2 || uint64(st.Dev) != lease.File.Device {
			return ErrUnsafePath
		}
		if err := unix.Fchown(child, int(lease.Request.WorkerUID), int(lease.Request.WorkerGID)); err != nil {
			return err
		}
		if err := unix.Fchmod(child, 0700); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := unix.Fchown(root, int(lease.Request.WorkerUID), int(lease.Request.WorkerGID)); err != nil {
		return err
	}
	return unix.Fchmod(root, 0700)
}

func (a *LinuxPrivilegedAuthority) ReleaseRoot(ctx context.Context, lease RootLease) error {
	if a == nil {
		return ErrUnprovisioned
	}
	if ctx == nil {
		return ErrGrant
	}
	if supervisor := a.processes.Load(); supervisor != nil {
		if err := supervisor.RequireLeaseStopped(ctx, lease); err != nil {
			return err
		}
	} else if a.config.LeaseDir != "" {
		id, err := processLeaseSupervisor(ctx, a.config, lease)
		if err != nil {
			return err
		}
		if id != "" {
			return ErrUnprovisioned
		}
	}
	parent, root, err := a.openLeasedRoot(lease, lease.Request.WorkerUID, lease.Request.WorkerGID)
	if err != nil {
		parent, root, err = a.openLeasedRoot(lease, a.config.ControllerUID, a.config.ControllerGID)
		if err != nil {
			return err
		}
	}
	defer unix.Close(parent)
	defer unix.Close(root)
	remaining := 100000
	if err := linuxRemoveContents(ctx, root, lease.Request.WorkerUID, lease.File.Device, 0, &remaining); err != nil {
		return err
	}
	var st unix.Stat_t
	name := filepath.Base(lease.Request.Root)
	if err := unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil ||
		uint64(st.Dev) != lease.File.Device || st.Ino != lease.File.Inode {
		return ErrUnsafePath
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := unix.Unlinkat(parent, name, unix.AT_REMOVEDIR); err != nil {
		return errors.Join(ErrUnsafePath, err)
	}
	return nil
}

func linuxRemoveContents(ctx context.Context, dir int, uid uint32, device uint64, depth int, remaining *int) error {
	if depth > 32 {
		return ErrUnsafePath
	}
	names, err := linuxDirectoryNames(dir)
	if err != nil {
		return err
	}
	for _, name := range names {
		if err := ctx.Err(); err != nil {
			return err
		}
		*remaining = *remaining - 1
		if *remaining < 0 || name == "." || name == ".." {
			return ErrUnsafePath
		}
		var st unix.Stat_t
		if err := unix.Fstatat(dir, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil ||
			uint64(st.Dev) != device || st.Uid != uid {
			return ErrUnsafePath
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			child, err := linuxOpenChild(dir, name)
			if err != nil {
				return err
			}
			var opened unix.Stat_t
			err = unix.Fstat(child, &opened)
			if err == nil && !sameRootState(&st, &opened) {
				err = ErrUnsafePath
			}
			if err == nil {
				err = linuxRemoveContents(ctx, child, uid, device, depth+1, remaining)
			}
			unix.Close(child)
			if err != nil {
				return err
			}
			if err := unix.Unlinkat(dir, name, unix.AT_REMOVEDIR); err != nil {
				return errors.Join(ErrUnsafePath, err)
			}
		case unix.S_IFREG:
			if st.Nlink != 1 {
				return ErrUnsafePath
			}
			fallthrough
		case unix.S_IFLNK:
			if err := unix.Unlinkat(dir, name, 0); err != nil {
				return errors.Join(ErrUnsafePath, err)
			}
		default:
			return ErrUnsafePath
		}
	}
	return nil
}

// InspectWorkerAccess executes real directory opens, writable-access checks
// and chdir probes in a separate process with kernel-switched UID/GID.
func (a *LinuxPrivilegedAuthority) InspectWorkerAccess(ctx context.Context, lease RootLease, operatorRoots []string) (AccessReport, error) {
	if ctx == nil {
		return AccessReport{}, ErrGrant
	}
	if err := a.validateLease(lease); err != nil {
		return AccessReport{}, err
	}
	if len(operatorRoots) != len(a.config.OperatorConfigRoots) {
		return AccessReport{}, ErrUnsafePath
	}
	for i, path := range operatorRoots {
		if path != a.config.OperatorConfigRoots[i] {
			return AccessReport{}, ErrUnsafePath
		}
	}
	parent, root, err := a.openLeasedRoot(lease, lease.Request.WorkerUID, lease.Request.WorkerGID)
	if err != nil {
		return AccessReport{}, err
	}
	defer unix.Close(parent)
	defer unix.Close(root)
	report := AccessReport{WorkerUID: lease.Request.WorkerUID, WorkerGID: lease.Request.WorkerGID,
		File: lease.File, WorkspaceRoot: lease.Request.WorkspaceRoot}
	paths := append(expectedDirectories(lease.Request.Root), lease.Request.WorkspaceRoot)
	paths = append(paths, operatorRoots...)
	for _, path := range expectedDirectories(lease.Request.Root) {
		ev, err := linuxAttestDirectory(root, lease.Request.Root, path, lease.Request.WorkerUID, lease.Request.WorkerGID)
		if err != nil {
			return AccessReport{}, err
		}
		report.Directories = append(report.Directories, ev)
	}
	for _, path := range operatorRoots {
		if err := linuxAttestOperatorRoot(a.config, path); err != nil {
			return AccessReport{}, err
		}
	}
	probes, err := linuxWorkerProbes(ctx, lease.Request.WorkerUID, lease.Request.WorkerGID, paths)
	if err != nil {
		return AccessReport{}, err
	}
	for i := range report.Directories {
		if probes[i] != "111" {
			return AccessReport{}, ErrAccess
		}
	}
	if probes[len(report.Directories)][2] != '1' {
		return AccessReport{}, ErrAccess
	}
	report.WorkspaceAccessible = true
	for i, path := range operatorRoots {
		result := probes[len(report.Directories)+1+i]
		report.OperatorRoots = append(report.OperatorRoots, DeniedPathEvidence{
			Path: path, DeniedRead: result[0] == '0', DeniedWrite: result[1] == '0', DeniedTraverse: result[2] == '0',
		})
		if result != "000" {
			return AccessReport{}, ErrAccess
		}
	}
	for _, path := range expectedDirectories(lease.Request.Root) {
		if _, err := linuxAttestDirectory(root, lease.Request.Root, path, lease.Request.WorkerUID, lease.Request.WorkerGID); err != nil {
			return AccessReport{}, err
		}
	}
	return report, nil
}

func linuxAttestDirectory(root int, rootPath, path string, uid, gid uint32) (DirectoryEvidence, error) {
	fd := root
	if path != rootPath {
		rel, err := filepath.Rel(rootPath, path)
		if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
			return DirectoryEvidence{}, ErrUnsafePath
		}
		fd, err = unix.Openat2(root, rel, &unix.OpenHow{
			Flags:   uint64(unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC),
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
		})
		if err != nil {
			return DirectoryEvidence{}, errors.Join(ErrAccess, err)
		}
		defer unix.Close(fd)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || !privateWorkerDirectory(&st, uid, gid) {
		return DirectoryEvidence{}, ErrAccess
	}
	return DirectoryEvidence{Path: path, UID: st.Uid, GID: st.Gid, Mode: st.Mode & 07777, Directory: true}, nil
}

func linuxAttestOperatorRoot(cfg Config, path string) error {
	if !canonicalPath(path) || path == "/" {
		return ErrUnsafePath
	}
	fd, err := unix.Open("/", unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return errors.Join(ErrAccess, err)
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || !safeAncestor(&st, cfg) {
		return ErrUnsafePath
	}
	for _, part := range strings.Split(strings.TrimPrefix(path, "/"), "/") {
		child, err := unix.Openat2(fd, part, &unix.OpenHow{
			Flags:   uint64(unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC),
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
		})
		if err != nil {
			return errors.Join(ErrAccess, err)
		}
		if err := unix.Fstat(child, &st); err != nil || !safeAncestor(&st, cfg) {
			unix.Close(child)
			return ErrUnsafePath
		}
		unix.Close(fd)
		fd = child
	}
	if st.Mode&0022 != 0 || st.Nlink < 2 {
		return ErrUnsafePath
	}
	return nil
}

const workerProbeScript = `for p do
  if (exec 3< "$p") 2>/dev/null; then r=1; else r=0; fi
  if test -w "$p" 2>/dev/null; then w=1; else w=0; fi
  if (cd -P "$p") 2>/dev/null; then x=1; else x=0; fi
  printf '%s%s%s\n' "$r" "$w" "$x"
done`

func linuxWorkerProbes(ctx context.Context, uid, gid uint32, paths []string) ([]string, error) {
	if err := linuxHelperPrivileges(); err != nil {
		return nil, err
	}
	if len(paths) == 0 || len(paths) > 128 {
		return nil, ErrAccess
	}
	args := append([]string{"-c", workerProbeScript, "worker-probe"}, paths...)
	cmd := exec.CommandContext(ctx, "/bin/sh", args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.Dir = "/"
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
	results := make([]string, len(paths))
	for i := range results {
		line := string(data[i*4 : i*4+4])
		if line[3] != '\n' || strings.Trim(line[:3], "01") != "" {
			return nil, ErrAccess
		}
		results[i] = line[:3]
	}
	return results, nil
}

var _ OSAuthority = (*LinuxPrivilegedAuthority)(nil)
