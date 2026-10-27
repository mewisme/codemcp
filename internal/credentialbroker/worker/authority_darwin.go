//go:build darwin

package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

type DarwinPrivilegedAuthority struct {
	config Config
	mu     sync.Mutex
}

func darwinHelperPrivileges() error {
	if os.Getuid() != 0 || os.Geteuid() != 0 || os.Getgid() != 0 || os.Getegid() != 0 {
		return ErrUnprovisioned
	}
	return nil
}

func rootHelperPrivileges() error { return darwinHelperPrivileges() }

func NewDarwinPrivilegedAuthority(cfg Config) (*DarwinPrivilegedAuthority, error) {
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if err := darwinHelperPrivileges(); err != nil {
		return nil, err
	}
	if cfg.LeaseDir == "" || cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerGID == cfg.ControllerGID ||
		!knownUnixPrincipal(cfg.BrokerUID, cfg.BrokerGID) || !knownUnixPrincipal(cfg.ControllerUID, cfg.ControllerGID) {
		return nil, ErrIdentity
	}
	cfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	return &DarwinPrivilegedAuthority{config: cfg}, nil
}

func withBrokerLeaseFileIdentity(cfg Config, fn func() error) error {
	if fn == nil || cfg.BrokerUID == 0 || cfg.BrokerGID == 0 {
		return ErrIdentity
	}
	if darwinHelperPrivileges() == nil || os.Getuid() == int(cfg.BrokerUID) && os.Geteuid() == int(cfg.BrokerUID) &&
		os.Getgid() == int(cfg.BrokerGID) && os.Getegid() == int(cfg.BrokerGID) {
		return fn()
	}
	return ErrIdentity
}

func (a *DarwinPrivilegedAuthority) withLease(ctx context.Context, lease RootLease, op Operation, fn func() error) error {
	if a == nil {
		return ErrUnprovisioned
	}
	if err := darwinHelperPrivileges(); err != nil {
		return err
	}
	if validateRequest(a.config, lease.Request) != nil || !knownUnixPrincipal(lease.Request.WorkerUID, lease.Request.WorkerGID) ||
		lease.File.Device == 0 || lease.File.Inode == 0 {
		return ErrIdentity
	}
	if ctx == nil || ctx.Err() != nil || fn == nil {
		return ErrGrant
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return withUnixOperationLease(ctx, a.config, lease, op, func(record leaseRecord) error {
		if op == OperationRelease && record.SupervisorID != "" {
			return ErrUnprovisioned
		}
		return fn()
	})
}

func darwinOpenChild(parent int, name string) (int, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, errors.Join(ErrUnsafePath, err)
	}
	var dir, child unix.Stat_t
	if unix.Fstat(parent, &dir) != nil || unix.Fstat(fd, &child) != nil || child.Dev != dir.Dev ||
		child.Mode&unix.S_IFMT != unix.S_IFDIR || workerStorageTrusted(fd) != nil {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	return fd, nil
}

func (a *DarwinPrivilegedAuthority) openRoot(lease RootLease, uid, gid uint32) (int, int, error) {
	parent, err := openStagingParent(a.config)
	if err != nil {
		return -1, -1, err
	}
	root, err := darwinOpenChild(parent, filepath.Base(lease.Request.Root))
	if err != nil {
		unix.Close(parent)
		return -1, -1, err
	}
	var st, linked unix.Stat_t
	if unix.Fstat(root, &st) != nil || !privateWorkerDirectory(&st, uid, gid) ||
		uint64(st.Dev) != lease.File.Device || st.Ino != lease.File.Inode ||
		unix.Fstatat(parent, filepath.Base(lease.Request.Root), &linked, unix.AT_SYMLINK_NOFOLLOW) != nil || !sameRootState(&st, &linked) {
		unix.Close(root)
		unix.Close(parent)
		return -1, -1, ErrUnsafePath
	}
	return parent, root, nil
}

func (a *DarwinPrivilegedAuthority) ProvisionRoot(ctx context.Context, lease RootLease) error {
	return a.withLease(ctx, lease, OperationProvision, func() error {
		parent, root, err := a.openRoot(lease, a.config.ControllerUID, a.config.ControllerGID)
		if err != nil {
			return err
		}
		defer unix.Close(parent)
		defer unix.Close(root)
		names, err := unixDirectoryNames(root)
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
			fd, ok := dirs[filepath.Dir(path)]
			if !ok {
				return ErrUnsafePath
			}
			if err := unix.Mkdirat(fd, filepath.Base(path), 0700); err != nil {
				return err
			}
			child, err := darwinOpenChild(fd, filepath.Base(path))
			if err != nil {
				return err
			}
			dirs[path] = child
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
	})
}

func (a *DarwinPrivilegedAuthority) ReleaseRoot(ctx context.Context, lease RootLease) error {
	return a.withLease(ctx, lease, OperationRelease, func() error {
		parent, root, err := a.openRoot(lease, lease.Request.WorkerUID, lease.Request.WorkerGID)
		if err != nil {
			parent, root, err = a.openRoot(lease, a.config.ControllerUID, a.config.ControllerGID)
		}
		if err != nil {
			return err
		}
		defer unix.Close(parent)
		defer unix.Close(root)
		cleaner := unixRootCleaner{controllerUID: a.config.ControllerUID, controllerGID: a.config.ControllerGID,
			workerUID: lease.Request.WorkerUID, device: lease.File.Device, openChild: darwinOpenChild}
		remaining := 100000
		if err := cleaner.removeContents(ctx, root, 0, &remaining); err != nil {
			return err
		}
		var linked unix.Stat_t
		name := filepath.Base(lease.Request.Root)
		if unix.Fstatat(parent, name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
			uint64(linked.Dev) != lease.File.Device || linked.Ino != lease.File.Inode || ctx.Err() != nil {
			return ErrUnsafePath
		}
		return unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
	})
}

func (a *DarwinPrivilegedAuthority) InspectWorkerAccess(ctx context.Context, lease RootLease, roots []string) (AccessReport, error) {
	var report AccessReport
	err := a.withLease(ctx, lease, OperationVerify, func() error {
		if !sameStrings(a.config.OperatorConfigRoots, roots) {
			return ErrUnsafePath
		}
		parent, root, err := a.openRoot(lease, lease.Request.WorkerUID, lease.Request.WorkerGID)
		if err != nil {
			return err
		}
		defer unix.Close(parent)
		defer unix.Close(root)
		report = AccessReport{WorkerUID: lease.Request.WorkerUID, WorkerGID: lease.Request.WorkerGID,
			File: lease.File, WorkspaceRoot: lease.Request.WorkspaceRoot}
		for _, path := range expectedDirectories(lease.Request.Root) {
			if err := ctx.Err(); err != nil {
				return err
			}
			item, err := darwinAttestDirectory(root, lease, path)
			if err != nil {
				return err
			}
			report.Directories = append(report.Directories, item)
		}
		for _, path := range append(append([]string(nil), roots...), lease.Request.WorkspaceRoot) {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := darwinAttestProtectedPath(a.config, path); err != nil {
				return err
			}
		}
		paths := append(expectedDirectories(lease.Request.Root), lease.Request.WorkspaceRoot)
		paths = append(paths, roots...)
		checks, err := unixWorkerProbes(ctx, lease.Request.WorkerUID, lease.Request.WorkerGID, paths)
		if err != nil {
			return err
		}
		for i := range report.Directories {
			if checks[i] != "111" {
				return ErrAccess
			}
		}
		report.WorkspaceAccessible = checks[len(report.Directories)][2] == '1'
		for i, path := range roots {
			check := checks[len(report.Directories)+1+i]
			report.OperatorRoots = append(report.OperatorRoots, DeniedPathEvidence{
				Path: path, DeniedRead: check[0] == '0', DeniedWrite: check[1] == '0', DeniedTraverse: check[2] == '0'})
		}
		for _, path := range expectedDirectories(lease.Request.Root) {
			if err := ctx.Err(); err != nil {
				return err
			}
			if _, err := darwinAttestDirectory(root, lease, path); err != nil {
				return err
			}
		}
		return validateAccessReport(a.config, lease, report)
	})
	if err != nil {
		return AccessReport{}, err
	}
	return report, nil
}

func darwinAttestDirectory(root int, lease RootLease, path string) (DirectoryEvidence, error) {
	rel, err := filepath.Rel(lease.Request.Root, path)
	if err != nil || rel == ".." || strings.HasPrefix(rel, "../") {
		return DirectoryEvidence{}, ErrUnsafePath
	}
	fd := root
	if rel != "." {
		for _, name := range strings.Split(rel, "/") {
			child, err := darwinOpenChild(fd, name)
			if fd != root {
				unix.Close(fd)
			}
			if err != nil {
				return DirectoryEvidence{}, err
			}
			fd = child
		}
		defer unix.Close(fd)
	}
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || uint64(st.Dev) != lease.File.Device ||
		!privateWorkerDirectory(&st, lease.Request.WorkerUID, lease.Request.WorkerGID) || workerStorageTrusted(fd) != nil {
		return DirectoryEvidence{}, ErrAccess
	}
	return DirectoryEvidence{Path: path, UID: st.Uid, GID: st.Gid, Mode: uint32(st.Mode & 07777), Directory: true}, nil
}

func darwinAttestProtectedPath(cfg Config, path string) error {
	if !canonicalPath(path) || path == "/" {
		return ErrUnsafePath
	}
	fd, err := unix.Open("/", workerDirectoryOpenFlags(), 0)
	if err != nil {
		return err
	}
	defer func() { unix.Close(fd) }()
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || !safeAncestor(&st, cfg) || workerStorageTrusted(fd) != nil {
		return ErrUnsafePath
	}
	for _, name := range strings.Split(strings.TrimPrefix(path, "/"), "/") {
		child, err := unix.Openat(fd, name, workerDirectoryOpenFlags(), 0)
		if err != nil {
			return err
		}
		unix.Close(fd)
		fd = child
		if unix.Fstat(fd, &st) != nil || !safeAncestor(&st, cfg) || workerStorageTrusted(fd) != nil {
			return ErrUnsafePath
		}
	}
	if st.Mode&0022 != 0 {
		return ErrUnsafePath
	}
	return nil
}

var _ OSAuthority = (*DarwinPrivilegedAuthority)(nil)
