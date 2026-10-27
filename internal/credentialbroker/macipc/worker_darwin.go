//go:build darwin

package macipc

import (
	"context"
	"crypto/hmac"
	"net"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const workerExchangeTimeout = 30 * time.Second

type workerRuntime struct {
	grants    *worker.HMACGrantAuthority
	authority *worker.DarwinPrivilegedAuthority
}

func newWorkerRuntime(cfg Config, transportKey []byte) (*workerRuntime, error) {
	if cfg.Worker == nil || !validConfig(cfg) {
		return nil, ErrPolicy
	}
	key, err := keyFor(cfg.Worker.GrantKeyPath, 0)
	if err != nil {
		return nil, err
	}
	defer clear(key)
	if hmac.Equal(key, transportKey) {
		return nil, ErrAuth
	}
	nonces, err := worker.NewRootHelperNonceStore(cfg.Worker.GrantNonceDir)
	if err != nil {
		return nil, err
	}
	grants, err := worker.NewRootHelperGrantAuthority(key, cfg.Worker.Config.BrokerUID, cfg.Worker.Config.ControllerUID, nonces)
	if err != nil {
		return nil, err
	}
	authority, err := worker.NewDarwinPrivilegedAuthority(cfg.Worker.Config)
	if err != nil {
		grants.Close()
		return nil, err
	}
	if err := authority.BindCleanupNonceStore(nonces); err != nil {
		grants.Close()
		return nil, err
	}
	return &workerRuntime{grants: grants, authority: authority}, nil
}

func (s *Server) closeWorker() {
	if s != nil && s.worker != nil {
		s.worker.grants.Close()
	}
}

func CallWorker(ctx context.Context, cfg Config, lease worker.RootLease, grant worker.SignedWorkerGrant) (WorkerResponse, error) {
	var response WorkerResponse
	if cfg.Worker == nil {
		return response, ErrPolicy
	}
	err := withHelperConnection(ctx, cfg, workerExchangeTimeout, func(conn *net.UnixConn, key []byte) error {
		req, err := newWorkerRequest(cfg, lease, grant, key)
		if err != nil {
			return err
		}
		if err := writeFrameLimit(conn, req, MaxWorkerFrameBytes); err != nil {
			return err
		}
		if err := readFrameLimit(conn, &response, MaxWorkerFrameBytes); err != nil {
			return err
		}
		if !validWorkerResponse(cfg, response, req, key) {
			return ErrAuth
		}
		return nil
	})
	if err != nil {
		return WorkerResponse{}, err
	}
	return response, nil
}

type helperWorkerAuthority struct{ config Config }

func (a *helperWorkerAuthority) call(ctx context.Context, lease worker.RootLease, operation worker.Operation) (WorkerResponse, error) {
	scope, err := workerScope(a.config, lease, operation)
	if err != nil {
		return WorkerResponse{}, err
	}
	grant, err := worker.WorkerGrantForScope(ctx, scope)
	if err != nil {
		return WorkerResponse{}, err
	}
	return CallWorker(ctx, a.config, lease, grant)
}

func (a *helperWorkerAuthority) ProvisionRoot(ctx context.Context, lease worker.RootLease) error {
	_, err := a.call(ctx, lease, worker.OperationProvision)
	return err
}
func (a *helperWorkerAuthority) ReleaseRoot(ctx context.Context, lease worker.RootLease) error {
	_, err := a.call(ctx, lease, worker.OperationRelease)
	return err
}
func (a *helperWorkerAuthority) InspectWorkerAccess(ctx context.Context, lease worker.RootLease, roots []string) (worker.AccessReport, error) {
	w := a.config.Worker
	if w == nil || len(roots) != len(w.Config.OperatorConfigRoots) {
		return worker.AccessReport{}, ErrPolicy
	}
	for i, path := range roots {
		if path != w.Config.OperatorConfigRoots[i] {
			return worker.AccessReport{}, ErrPolicy
		}
	}
	reply, err := a.call(ctx, lease, worker.OperationVerify)
	if err != nil || reply.AccessReport == nil {
		return worker.AccessReport{}, ErrAuth
	}
	return *reply.AccessReport, nil
}

func serveBrokerWorkers(ctx context.Context, p BrokerPolicy) error {
	helper, digest, err := readHelperPolicyDigest()
	if err != nil || digest != p.HelperPolicySHA256 || !BrokerPolicyMatchesHelper(p, helper) || p.Worker == nil {
		return ErrPolicy
	}
	helper = cloneConfig(helper)
	key, err := credentialbroker.ReadProtectedOperationKey(p.Worker.GrantKeyPath, int(p.BrokerUID))
	if err != nil {
		return err
	}
	defer clear(key)
	transport, err := keyFor(helper.ControllerKeyPath, p.BrokerUID)
	if err != nil {
		return err
	}
	shared := hmac.Equal(key, transport)
	clear(transport)
	if shared {
		return ErrAuth
	}
	nonces, err := credentialbroker.NewDurableOperationNonceStore(p.Worker.NonceDir, int(p.BrokerUID))
	if err != nil {
		return err
	}
	grants, err := worker.NewHMACGrantAuthority(key, p.BrokerUID, p.ControllerUID, nonces)
	if err != nil {
		return err
	}
	defer grants.Close()
	service, err := worker.NewService(helper.Worker.Config, grants, &helperWorkerAuthority{config: helper})
	if err != nil {
		return err
	}
	return credentialbroker.ServeWorkerOperations(ctx, p.Endpoint(), worker.NewWorkerOperationHandler(service))
}

var _ worker.OSAuthority = (*helperWorkerAuthority)(nil)
