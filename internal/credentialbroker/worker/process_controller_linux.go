//go:build linux

package worker

import (
	"context"
	"errors"
	"slices"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func (c *LinuxController) LaunchProcess(ctx context.Context, cfg Config, req LaunchRequest, streams ProcessStreams) (ProcessHandle, error) {
	if err := c.authorizeRequest(ctx, OperationVerify, req.Lease.Request); err != nil {
		return nil, err
	}
	if cfg.BrokerUID != uint32(c.config.BrokerUID) || cfg.ControllerUID != uint32(c.config.ControllerUID) || cfg.ControllerGID != c.group {
		return nil, ErrIdentity
	}
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	req.Arguments, req.Environment = slices.Clone(req.Arguments), slices.Clone(req.Environment)
	if _, err := LaunchGrantScope(cfg, req); err != nil {
		return nil, err
	}
	if err := validateProcessStreams(streams); err != nil {
		return nil, err
	}
	key, err := c.readKey(c.keyPath, c.config.ControllerUID)
	defer clear(key)
	if err != nil {
		return nil, errors.Join(ErrUnprovisioned, err)
	}
	proof, err := NewSignedLaunchGrant(cfg, req, key)
	clear(key)
	if err != nil {
		return nil, err
	}
	if err := c.validate(); err != nil {
		return nil, err
	}
	conn, endpointVerify, err := credentialbroker.DialWorkerProcessEndpoint(ctx, c.config)
	if err != nil {
		return nil, err
	}
	peer, err := helperKernelPeer(conn)
	if err != nil || !sameProcessPeer(peer, cfg.BrokerUID, cfg.BrokerGID) {
		conn.Close()
		return nil, ErrIdentity
	}
	verify := func() error {
		if err := endpointVerify(); err != nil {
			return err
		}
		actual, err := helperKernelPeer(conn)
		if err != nil || *actual != *peer {
			return ErrIdentity
		}
		return nil
	}
	return startRemoteProcess(ctx, conn, verify, processLaunchEnvelope{Version: processWireVersion,
		Operation: OperationLaunch, Request: req, Grant: proof}, streams)
}
