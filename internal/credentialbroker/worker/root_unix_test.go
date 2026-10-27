//go:build linux || darwin

package worker

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestUnixStagingRootIsPinnedToPrivateDirectoryInode(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		t.Skip("dedicated non-root principals are required")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(base, "staging")
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(parent, "agent")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	uid, gid := uint32(os.Geteuid()), uint32(os.Getegid())
	cfg := Config{BrokerUID: uid, ControllerUID: uid + 1, StagingParent: parent}
	initial, err := inspectRoot(root, cfg, uid, gid)
	if err != nil || initial.Inode == 0 {
		t.Fatalf("private synthetic root inspection failed: %v", err)
	}
	previous := filepath.Join(parent, "previous-agent")
	if err := os.Rename(root, previous); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	replaced, err := inspectRoot(root, cfg, uid, gid)
	if err != nil {
		t.Fatal(err)
	}
	if err := matchLeaseFile(RootLease{File: initial}, replaced); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("replacement root inode accepted as pinned lease: %v", err)
	}
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(previous, root); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0750); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectRoot(root, cfg, uid, gid); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("group-readable root accepted: %v", err)
	}
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, filepath.Join(parent, "moved")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(parent, "moved"), root); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectRoot(root, cfg, uid, gid); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlinked root accepted: %v", err)
	}
	if err := requireRootAbsent(root, cfg); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlink considered absent: %v", err)
	}
}

func TestUnixStagingAncestorRequiresTrustedOwnerAndMode(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := Config{BrokerUID: 1001, ControllerUID: 1002}
	ancestor := unix.Stat_t{Mode: unix.S_IFDIR | 0755, Uid: 1001}
	if !safeAncestor(&ancestor, cfg) {
		t.Fatal("private broker ancestor rejected")
	}
	ancestor.Mode = unix.S_IFDIR | 0777
	if safeAncestor(&ancestor, cfg) {
		t.Fatal("group/world-writable broker ancestor accepted")
	}
	ancestor.Uid = 0
	ancestor.Mode |= unix.S_ISVTX
	if !safeAncestor(&ancestor, cfg) {
		t.Fatal("root-owned sticky ancestor rejected")
	}
	ancestor.Uid = 777
	if safeAncestor(&ancestor, cfg) {
		t.Fatal("foreign writable ancestor accepted")
	}
	staging := unix.Stat_t{Mode: unix.S_IFDIR | 0755, Uid: 1001}
	if !safeStagingParent(&staging, cfg) {
		t.Fatal("broker-owned staging parent rejected")
	}
	staging.Uid = 0
	if !safeStagingParent(&staging, cfg) {
		t.Fatal("root-owned nonwritable staging parent rejected")
	}
	staging.Mode = unix.S_IFDIR | unix.S_ISVTX | 0777
	if safeStagingParent(&staging, cfg) {
		t.Fatal("root-owned shared staging parent accepted")
	}
	staging.Uid = 1002
	staging.Mode = unix.S_IFDIR | 0775
	if safeStagingParent(&staging, cfg) {
		t.Fatal("controller-owned group-writable staging parent accepted")
	}
	staging.Uid = 3333
	staging.Mode = unix.S_IFDIR | 0700
	if safeStagingParent(&staging, cfg) {
		t.Fatal("foreign-owned staging parent accepted")
	}
	private := unix.Stat_t{Mode: unix.S_IFDIR | 0700, Uid: 1003, Gid: 1004, Nlink: 2}
	if !privateWorkerDirectory(&private, 1003, 1004) {
		t.Fatal("private worker directory rejected")
	}
	private.Gid++
	if privateWorkerDirectory(&private, 1003, 1004) {
		t.Fatal("foreign group accepted")
	}
}

func TestUnixStagingParentRejectsSharedWritableDirectory(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		t.Skip("dedicated non-root principals are required")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(base, "staging")
	if err := os.Chmod(filepath.Dir(parent), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	cfg := Config{BrokerUID: uint32(os.Geteuid()), ControllerUID: uint32(os.Geteuid()) + 1, StagingParent: parent}
	if err := verifyStagingBoundary(cfg); err != nil {
		t.Fatalf("private staging parent rejected: %v", err)
	}
	if err := os.Chmod(parent, 0777); err != nil {
		t.Fatal(err)
	}
	if err := verifyStagingBoundary(cfg); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("writable staging parent accepted: %v", err)
	}
}

func TestUnixWorkerServiceRequiresProvisionedAuthority(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getuid() == 0 || os.Getgid() == 0 {
		t.Skip("independent non-root broker is required")
	}
	cfg, _ := syntheticWorkerConfig()
	cfg.BrokerUID, cfg.BrokerGID = uint32(os.Getuid()), uint32(os.Getgid())
	cfg.ControllerUID, cfg.ControllerGID = cfg.BrokerUID+1, cfg.BrokerGID+1
	if _, err := NewService(cfg, nil, nil); !errors.Is(err, ErrUnprovisioned) && !errors.Is(err, ErrIdentity) {
		t.Fatalf("unprovisioned or unverified authority was accepted: %v", err)
	}
	cfg.BrokerUID = cfg.ControllerUID
	if _, err := NewService(cfg, nil, nil); !errors.Is(err, ErrIdentity) {
		t.Fatalf("same-user broker was accepted: %v", err)
	}
}
