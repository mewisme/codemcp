//go:build linux

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func runServicePolicy(ctx context.Context, path string) error {
	if ctx == nil || ctx.Err() != nil || path != worker.LinuxBrokerPolicyPath {
		return worker.ErrBrokerPolicy
	}
	policy, err := worker.ReadLinuxBrokerPolicy()
	if err != nil {
		return err
	}
	if policy.Worker == nil {
		return credentialbroker.ServeStatus(ctx, policy.Endpoint())
	}
	opts, err := serviceOptionsFromPolicy(policy)
	if err != nil {
		return err
	}
	return serveWorkerOperations(ctx, policy.Endpoint(), opts)
}

func serviceOptionsFromPolicy(p worker.LinuxBrokerPolicy) (workerServiceOptions, error) {
	if p.Validate() != nil || p.Worker == nil {
		return workerServiceOptions{}, worker.ErrBrokerPolicy
	}
	w := p.Worker
	return workerServiceOptions{
		BrokerGID: w.Config.BrokerGID, ControllerGID: w.Config.ControllerGID,
		GrantKeyPath: w.GrantKeyFile, GrantNonceDir: w.NonceDir,
		LeaseDir: w.Config.LeaseDir, StagingParent: w.Config.StagingParent,
		HelperPath: w.HelperSocket, SupervisorID: w.SupervisorID,
		OperatorConfigRoots: append([]string(nil), w.Config.OperatorConfigRoots...),
	}, nil
}
