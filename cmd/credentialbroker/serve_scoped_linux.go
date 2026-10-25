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
	"syscall"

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
	current := "/"
	for i, part := range parts[:len(parts)-1] {
		if part == "" || part == "." || part == ".." {
			return nil, errScopedServiceUntrusted
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0022 != 0 {
			return nil, errScopedServiceUntrusted
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || (st.Uid != 0 && int(st.Uid) != ownerUID) ||
			(i == len(parts)-2 && (int(st.Uid) != ownerUID || info.Mode().Perm() != 0700)) {
			return nil, errScopedServiceUntrusted
		}
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, errScopedServiceUntrusted
	}
	f := os.NewFile(uintptr(fd), "broker-scope-key")
	defer f.Close()
	var before, after syscall.Stat_t
	if err := syscall.Fstat(fd, &before); err != nil ||
		before.Mode&syscall.S_IFMT != syscall.S_IFREG || before.Mode&07777 != 0400 ||
		before.Nlink != 1 || int(before.Uid) != ownerUID || before.Size != 32 {
		return nil, errScopedServiceUntrusted
	}
	var fs syscall.Statfs_t
	if syscall.Fstatfs(fd, &fs) != nil || !trustedScopedKeyFilesystem(uint32(fs.Type)) {
		return nil, errScopedServiceUntrusted
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(f, key); err != nil {
		clear(key)
		return nil, errScopedServiceUntrusted
	}
	if err := syscall.Fstat(fd, &after); err != nil || before.Dev != after.Dev || before.Ino != after.Ino ||
		before.Size != after.Size || before.Mtim != after.Mtim {
		clear(key)
		return nil, errScopedServiceUntrusted
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		clear(key)
		return nil, errScopedServiceUntrusted
	}
	fileStat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || fileStat.Dev != before.Dev || fileStat.Ino != before.Ino || fileStat.Mtim != before.Mtim {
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
