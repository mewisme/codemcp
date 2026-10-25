//go:build linux

package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

var errScopedServiceUntrusted = errors.New("broker scoped inspection requires a preprovisioned protected principal, key and replay store")

func serveScopedInspection(ctx context.Context, cfg credentialbroker.Config, opts scopedServerOptions) error {
	if ctx == nil || ctx.Err() != nil || verifyScopedBrokerPrincipal(cfg) != nil ||
		opts.KeyPath == opts.NonceDir ||
		pathContains(opts.KeyPath, filepath.Dir(cfg.SocketPath)) ||
		pathContains(opts.NonceDir, filepath.Dir(cfg.SocketPath)) {
		return errScopedServiceUntrusted
	}
	key, err := readBrokerScopeKey(opts.KeyPath, cfg.BrokerUID)
	if err != nil {
		return err
	}
	defer clear(key)
	store, err := credentialbroker.NewDurableOperationNonceStore(opts.NonceDir, cfg.BrokerUID)
	if err != nil {
		return errScopedServiceUntrusted
	}
	return credentialbroker.ServeScopedOperations(ctx, cfg, credentialbroker.OperationAuthority{
		Identity: credentialbroker.OperationIdentity{
			Controller: "uid:" + decimalUID(cfg.ControllerUID), Broker: "uid:" + decimalUID(cfg.BrokerUID),
		},
		Scope:                opts.Scope,
		Key:                  key,
		AuthorizedOperations: map[string]bool{credentialbroker.OperationInspectScope: true},
	}, store)
}

func queryScopedInspection(ctx context.Context, cfg credentialbroker.Config, opts scopedServerOptions) (credentialbroker.Status, error) {
	if ctx == nil || ctx.Err() != nil || opts.NonceDir != "" ||
		cfg.ControllerUID <= 0 || cfg.BrokerUID <= 0 || cfg.ControllerUID == cfg.BrokerUID ||
		pathContains(opts.KeyPath, filepath.Dir(cfg.SocketPath)) {
		return credentialbroker.Status{}, errScopedServiceUntrusted
	}
	key, err := readProtectedScopeKey(opts.KeyPath, cfg.ControllerUID)
	if err != nil {
		return credentialbroker.Status{}, err
	}
	defer clear(key)
	authority := credentialbroker.OperationAuthority{
		Identity: credentialbroker.OperationIdentity{
			Controller: "uid:" + decimalUID(cfg.ControllerUID), Broker: "uid:" + decimalUID(cfg.BrokerUID),
		},
		Scope: opts.Scope, Key: key,
		AuthorizedOperations: map[string]bool{credentialbroker.OperationInspectScope: true},
	}
	envelope, err := credentialbroker.NewScopeInspectionEnvelope(authority)
	if err != nil {
		return credentialbroker.Status{}, err
	}
	return credentialbroker.InspectScope(ctx, cfg, envelope)
}

func verifyScopedBrokerPrincipal(cfg credentialbroker.Config) error {
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.BrokerUID == cfg.ControllerUID ||
		os.Getuid() != cfg.BrokerUID || os.Geteuid() != cfg.BrokerUID ||
		os.Getgid() <= 0 || os.Getegid() != os.Getgid() {
		return errScopedServiceUntrusted
	}
	groups, err := os.Getgroups()
	if err != nil {
		return errScopedServiceUntrusted
	}
	for _, gid := range groups {
		if gid != os.Getgid() {
			return errScopedServiceUntrusted
		}
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if unix.Capget(&header, &caps[0]) != nil {
		return errScopedServiceUntrusted
	}
	for _, item := range caps {
		if item.Effective != 0 || item.Permitted != 0 || item.Inheritable != 0 {
			return errScopedServiceUntrusted
		}
	}
	return nil
}

func decimalUID(uid int) string { return strconv.Itoa(uid) }

func pathContains(path, parent string) bool {
	return path != "" && parent != "" && (path == parent || strings.HasPrefix(path, parent+"/"))
}

func readBrokerScopeKey(path string, brokerUID int) ([]byte, error) {
	return readProtectedScopeKey(path, brokerUID)
}

func readProtectedScopeKey(path string, ownerUID int) ([]byte, error) {
	if ownerUID <= 0 || os.Getuid() != ownerUID || os.Geteuid() != ownerUID ||
		!filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" || strings.ContainsRune(path, 0) {
		return nil, errScopedServiceUntrusted
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if len(parts) < 2 {
		return nil, errScopedServiceUntrusted
	}
	// Pin every directory, including ancestors: Lstat(path) followed by
	// Open(path) would allow an ancestor-symlink swap between the two checks.
	parent, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, errScopedServiceUntrusted
	}
	defer func() { _ = unix.Close(parent) }()
	for i, part := range parts[:len(parts)-1] {
		if part == "" || part == "." || part == ".." {
			return nil, errScopedServiceUntrusted
		}
		var ancestor unix.Stat_t
		if unix.Fstat(parent, &ancestor) != nil || ancestor.Mode&unix.S_IFMT != unix.S_IFDIR ||
			ancestor.Mode&0022 != 0 || (ancestor.Uid != 0 && int(ancestor.Uid) != ownerUID) {
			return nil, errScopedServiceUntrusted
		}
		next, openErr := unix.Openat(parent, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if openErr != nil {
			return nil, errScopedServiceUntrusted
		}
		var st unix.Stat_t
		if unix.Fstat(next, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR ||
			st.Mode&0022 != 0 || (st.Uid != 0 && int(st.Uid) != ownerUID) ||
			(i == len(parts)-2 && (int(st.Uid) != ownerUID || st.Mode&07777 != 0700)) {
			_ = unix.Close(next)
			return nil, errScopedServiceUntrusted
		}
		_ = unix.Close(parent)
		parent = next
	}
	fd, err := unix.Openat(parent, parts[len(parts)-1], unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, errScopedServiceUntrusted
	}
	f := os.NewFile(uintptr(fd), "broker-scope-key")
	defer f.Close()
	var before, after unix.Stat_t
	if err := unix.Fstat(fd, &before); err != nil ||
		before.Mode&unix.S_IFMT != unix.S_IFREG || before.Mode&07777 != 0400 ||
		before.Nlink != 1 || int(before.Uid) != ownerUID || before.Size != 32 {
		return nil, errScopedServiceUntrusted
	}
	var fs unix.Statfs_t
	if unix.Fstatfs(fd, &fs) != nil || !trustedScopedKeyFilesystem(uint32(fs.Type)) {
		return nil, errScopedServiceUntrusted
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(f, key); err != nil {
		clear(key)
		return nil, errScopedServiceUntrusted
	}
	if err := unix.Fstat(fd, &after); err != nil || before.Dev != after.Dev || before.Ino != after.Ino ||
		before.Size != after.Size || before.Mtim != after.Mtim {
		clear(key)
		return nil, errScopedServiceUntrusted
	}
	var linked unix.Stat_t
	if unix.Fstatat(parent, parts[len(parts)-1], &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		linked.Mode&unix.S_IFMT != unix.S_IFREG || linked.Dev != before.Dev ||
		linked.Ino != before.Ino || linked.Mtim != before.Mtim || linked.Nlink != before.Nlink ||
		linked.Mode != before.Mode || linked.Uid != before.Uid || linked.Gid != before.Gid {
		clear(key)
		return nil, errScopedServiceUntrusted
	}
	return key, nil
}

func trustedScopedKeyFilesystem(fs uint32) bool {
	switch fs {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}
