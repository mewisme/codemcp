//go:build linux

package worker

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"path/filepath"
	"sync"

	"golang.org/x/sys/unix"
)

type LinuxRootAllocator struct {
	controller *LinuxController
	config     Config
}

type LinuxRootReservation struct {
	mu        sync.Mutex
	allocator *LinuxRootAllocator
	lease     RootLease
	parent    FileIdentity
	handedOff bool
	discarded bool
}

func NewLinuxRootAllocator(controller *LinuxController, cfg Config) (*LinuxRootAllocator, error) {
	if err := controller.validate(); err != nil {
		return nil, err
	}
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if cfg.LeaseDir == "" || cfg.BrokerUID != uint32(controller.config.BrokerUID) || cfg.ControllerUID != uint32(controller.config.ControllerUID) ||
		cfg.ControllerGID != controller.group || cfg.BrokerGID == 0 || cfg.BrokerGID == ^uint32(0) || cfg.BrokerGID == cfg.ControllerGID {
		return nil, ErrIdentity
	}
	for _, path := range []string{controller.keyPath, filepath.Dir(controller.config.SocketPath)} {
		if pathsOverlap(cfg.StagingParent, path) {
			return nil, ErrUnsafePath
		}
	}
	cfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	return &LinuxRootAllocator{controller: controller, config: cfg}, nil
}

// Reserve returns a non-nil reservation on cleanup failure so its ownership is retained.
func (a *LinuxRootAllocator) Reserve(ctx context.Context, req Request) (*LinuxRootReservation, error) {
	if a == nil || a.controller == nil || req.Root != "" {
		return nil, ErrUnprovisioned
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	req.Root = filepath.Join(a.config.StagingParent, "worker-"+hex.EncodeToString(nonce[:]))
	if err := a.controller.authorizeRequest(ctx, OperationProvision, req); err != nil {
		return nil, err
	}
	if err := validateRequest(a.config, req); err != nil {
		return nil, err
	}
	parent, err := openStagingParent(a.config)
	if err != nil {
		return nil, err
	}
	defer unix.Close(parent)
	var parentStat unix.Stat_t
	if unix.Fstat(parent, &parentStat) != nil || parentStat.Dev == 0 || parentStat.Ino == 0 {
		return nil, ErrUnsafePath
	}
	var filesystem unix.Statfs_t
	if unix.Fstatfs(parent, &filesystem) != nil || !leaseFilesystemAllowed(int64(filesystem.Type)) {
		return nil, ErrUnsafePath
	}
	check, err := unix.Openat2(parent, ".", &unix.OpenHow{Flags: uint64(unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC), Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
	if err != nil {
		if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) {
			return nil, errors.Join(ErrUnsupported, err)
		}
		return nil, errors.Join(ErrUnsafePath, err)
	}
	defer unix.Close(check)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	name := filepath.Base(req.Root)
	if err := unix.Mkdirat(parent, name, 0700); err != nil {
		return nil, err
	}
	r := &LinuxRootReservation{allocator: a, lease: RootLease{Request: req}, parent: FileIdentity{Device: uint64(parentStat.Dev), Inode: parentStat.Ino}}
	var created unix.Stat_t
	if unix.Fstatat(parent, name, &created, unix.AT_SYMLINK_NOFOLLOW) != nil || created.Mode&unix.S_IFMT != unix.S_IFDIR || created.Uid != a.config.ControllerUID ||
		created.Dev != parentStat.Dev || created.Ino == 0 {
		return r, ErrUnsafePath
	}
	r.lease.File = FileIdentity{Device: uint64(created.Dev), Inode: created.Ino}
	finish := func(cause error) (*LinuxRootReservation, error) {
		_, cleanup := r.Discard(context.WithoutCancel(ctx))
		if cleanup != nil {
			return r, errors.Join(cause, cleanup)
		}
		return nil, cause
	}
	root, err := linuxOpenChild(parent, name)
	if err != nil {
		return finish(err)
	}
	defer unix.Close(root)
	var opened unix.Stat_t
	if unix.Fstat(root, &opened) != nil || r.lease.File != (FileIdentity{Device: uint64(opened.Dev), Inode: opened.Ino}) || opened.Uid != a.config.ControllerUID {
		return r, ErrUnsafePath
	}
	if err := unix.Fchown(root, int(a.config.ControllerUID), int(a.config.ControllerGID)); err != nil {
		return finish(err)
	}
	if err := unix.Fchmod(root, 0700); err != nil {
		return finish(err)
	}
	if err := unix.Fsync(root); err != nil {
		return finish(err)
	}
	if err := unix.Fsync(check); err != nil {
		return finish(err)
	}
	if err := r.Validate(ctx); err != nil {
		return finish(err)
	}
	return r, nil
}

func (r *LinuxRootReservation) Root() string {
	if r == nil {
		return ""
	}
	return r.lease.Request.Root
}

func (r *LinuxRootReservation) LaunchLease(ctx context.Context) (RootLease, error) {
	if r == nil || ctx == nil {
		return RootLease{}, ErrLease
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.allocator == nil || !r.handedOff || r.discarded || r.lease.File.Device == 0 || r.lease.File.Inode == 0 {
		return RootLease{}, ErrLease
	}
	if err := r.allocator.controller.authorizeRequest(ctx, OperationVerify, r.lease.Request); err != nil {
		return RootLease{}, err
	}
	return r.lease, nil
}

func (r *LinuxRootReservation) open(ctx context.Context) (int, int, error) {
	if r == nil || r.allocator == nil || r.allocator.controller == nil || ctx == nil {
		return -1, -1, ErrLease
	}
	a := r.allocator
	if err := a.controller.authorizeRequest(ctx, OperationProvision, r.lease.Request); err != nil {
		return -1, -1, err
	}
	if err := validateRequest(a.config, r.lease.Request); err != nil {
		return -1, -1, err
	}
	parent, err := openStagingParent(a.config)
	if err != nil {
		return -1, -1, err
	}
	var p unix.Stat_t
	if unix.Fstat(parent, &p) != nil || r.parent != (FileIdentity{Device: uint64(p.Dev), Inode: p.Ino}) {
		unix.Close(parent)
		return -1, -1, ErrLease
	}
	root, err := linuxOpenChild(parent, filepath.Base(r.Root()))
	if err != nil {
		unix.Close(parent)
		return -1, -1, err
	}
	var opened, linked unix.Stat_t
	if unix.Fstat(root, &opened) != nil || !privateWorkerDirectory(&opened, a.config.ControllerUID, a.config.ControllerGID) ||
		r.lease.File.Device == 0 || r.lease.File.Inode == 0 || r.lease.File != (FileIdentity{Device: uint64(opened.Dev), Inode: opened.Ino}) ||
		unix.Fstatat(parent, filepath.Base(r.Root()), &linked, unix.AT_SYMLINK_NOFOLLOW) != nil || !sameRootState(&opened, &linked) {
		unix.Close(root)
		unix.Close(parent)
		return -1, -1, ErrLease
	}
	return parent, root, nil
}

func (r *LinuxRootReservation) validate(ctx context.Context) error {
	parent, root, err := r.open(ctx)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	defer unix.Close(root)
	names, err := linuxDirectoryNames(root)
	if err != nil || len(names) != 0 {
		return ErrUnsafePath
	}
	return ctx.Err()
}

func (r *LinuxRootReservation) Validate(ctx context.Context) error {
	if r == nil || ctx == nil {
		return ErrLease
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.handedOff || r.discarded {
		return ErrLease
	}
	return r.validate(ctx)
}

func (r *LinuxRootReservation) Handoff(ctx context.Context) error {
	if r == nil || ctx == nil {
		return ErrLease
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.discarded {
		return ErrLease
	}
	if r.handedOff {
		return nil
	}
	if err := r.validate(ctx); err != nil {
		return err
	}
	r.handedOff = true
	return nil
}

// Discard refuses local removal once a broker operation may have observed this root.
func (r *LinuxRootReservation) Discard(ctx context.Context) (bool, error) {
	if r == nil || ctx == nil {
		return false, ErrLease
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.handedOff {
		return false, nil
	}
	if r.discarded {
		return true, nil
	}
	parent, root, err := r.open(ctx)
	if err != nil {
		return false, err
	}
	defer unix.Close(parent)
	defer unix.Close(root)
	names, err := linuxDirectoryNames(root)
	if err != nil || len(names) != 0 {
		return false, ErrUnsafePath
	}
	var st unix.Stat_t
	if unix.Fstatat(parent, filepath.Base(r.Root()), &st, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		r.lease.File != (FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}) || !privateWorkerDirectory(&st, r.allocator.config.ControllerUID, r.allocator.config.ControllerGID) {
		return false, ErrLease
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	readable, err := unix.Openat(parent, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return false, err
	}
	defer unix.Close(readable)
	if err := unix.Unlinkat(parent, filepath.Base(r.Root()), unix.AT_REMOVEDIR); err != nil {
		return false, err
	}
	r.discarded = true
	return true, unix.Fsync(readable)
}
