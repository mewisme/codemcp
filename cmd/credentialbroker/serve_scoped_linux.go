//go:build linux

package main

import (
	"context"
	"errors"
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
	key, err := credentialbroker.ReadProtectedOperationKey(path, ownerUID)
	if err != nil {
		return nil, errScopedServiceUntrusted
	}
	return key, nil
}
