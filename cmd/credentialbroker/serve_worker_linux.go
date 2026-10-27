//go:build linux

package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sync/errgroup"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type workerServiceOptions struct {
	BrokerGID           uint32
	ControllerGID       uint32
	GrantKeyPath        string
	GrantNonceDir       string
	LeaseDir            string
	StagingParent       string
	HelperPath          string
	SupervisorID        string
	OperatorConfigRoots []string
}

func serveWorkerOperations(ctx context.Context, cfg credentialbroker.Config, opts workerServiceOptions) error {
	if ctx == nil || ctx.Err() != nil || cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 ||
		uint64(cfg.BrokerUID) > uint64(^uint32(0)) || uint64(cfg.ControllerUID) > uint64(^uint32(0)) ||
		cfg.BrokerUID == cfg.ControllerUID || opts.BrokerGID == 0 || opts.ControllerGID == 0 ||
		opts.BrokerGID == opts.ControllerGID || cfg.SocketGID <= 0 ||
		!canonicalWorkerServicePath(cfg.SocketPath) ||
		verifyScopedBrokerPrincipal(cfg) != nil || os.Getgid() != int(opts.BrokerGID) ||
		os.Getegid() != int(opts.BrokerGID) || !canonicalWorkerServicePath(opts.GrantKeyPath) ||
		!canonicalWorkerServicePath(opts.GrantNonceDir) || !canonicalWorkerServicePath(opts.LeaseDir) ||
		!canonicalWorkerServicePath(opts.StagingParent) || !canonicalWorkerServicePath(opts.HelperPath) ||
		(opts.SupervisorID != "" && (len(opts.SupervisorID) != 64 || strings.Trim(opts.SupervisorID, "0123456789abcdef") != "")) ||
		len(opts.OperatorConfigRoots) == 0 {
		return errScopedServiceUntrusted
	}
	for _, root := range opts.OperatorConfigRoots {
		if !canonicalWorkerServicePath(root) || root == "/" {
			return errScopedServiceUntrusted
		}
	}
	paths := []string{
		opts.GrantKeyPath, opts.GrantNonceDir, opts.LeaseDir, opts.StagingParent,
		opts.HelperPath, filepath.Dir(cfg.SocketPath),
	}
	paths = append(paths, opts.OperatorConfigRoots...)
	for i, path := range paths {
		if path == "/" {
			return errScopedServiceUntrusted
		}
		for _, other := range paths[i+1:] {
			if workerServicePathsOverlap(path, other) {
				return errScopedServiceUntrusted
			}
		}
	}
	key, err := readProtectedScopeKey(opts.GrantKeyPath, cfg.BrokerUID)
	if err != nil {
		return err
	}
	defer clear(key)
	serviceConfig := worker.Config{
		BrokerUID: uint32(cfg.BrokerUID), BrokerGID: opts.BrokerGID,
		ControllerUID: uint32(cfg.ControllerUID), ControllerGID: opts.ControllerGID,
		StagingParent: opts.StagingParent, LeaseDir: opts.LeaseDir,
		OperatorConfigRoots: append([]string(nil), opts.OperatorConfigRoots...),
	}
	service, err := worker.NewLinuxHelperWorkerService(serviceConfig, key, opts.GrantNonceDir, opts.HelperPath)
	if err != nil {
		return err
	}
	if opts.SupervisorID == "" {
		return credentialbroker.ServeWorkerOperations(ctx, cfg, worker.NewWorkerOperationHandler(service))
	}
	proxy, err := worker.NewLinuxWorkerProcessProxy(service, cfg, opts.SupervisorID)
	if err != nil {
		return err
	}
	group, groupCtx := errgroup.WithContext(ctx)
	group.Go(func() error {
		return credentialbroker.ServeWorkerOperations(groupCtx, cfg, worker.NewWorkerOperationHandler(service))
	})
	group.Go(func() error { return proxy.Serve(groupCtx) })
	return group.Wait()
}

func canonicalWorkerServicePath(path string) bool {
	return path != "" && filepath.IsAbs(path) && filepath.Clean(path) == path && !strings.ContainsRune(path, 0)
}

func workerServicePathsOverlap(a, b string) bool {
	rel, err := filepath.Rel(a, b)
	if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return true
	}
	rel, err = filepath.Rel(b, a)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
