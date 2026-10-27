//go:build linux

package worker

import (
	"context"
	"net"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type LinuxWorkerProcessProxy struct {
	service      *Service
	helper       *LinuxHelperOSAuthority
	endpoint     credentialbroker.Config
	supervisorID string
}

func NewLinuxWorkerProcessProxy(service *Service, endpoint credentialbroker.Config, supervisorID string) (*LinuxWorkerProcessProxy, error) {
	if service == nil || !lowerHex(supervisorID, 64) {
		return nil, ErrUnprovisioned
	}
	helper, ok := service.authority.(*LinuxHelperOSAuthority)
	if !ok || helper == nil || leaseConfigID(helper.config) != leaseConfigID(service.config) {
		return nil, ErrUnprovisioned
	}
	grants, ok := service.grants.(*HMACGrantAuthority)
	if !ok || grants == nil {
		return nil, ErrUnprovisioned
	}
	if _, ok := grants.nonces.(*credentialbroker.DurableOperationNonceStore); !ok {
		return nil, ErrUnprovisioned
	}
	if endpoint.BrokerUID != int(service.config.BrokerUID) || endpoint.ControllerUID != int(service.config.ControllerUID) ||
		grants.brokerUID != service.config.BrokerUID || grants.controllerUID != service.config.ControllerUID {
		return nil, ErrIdentity
	}
	if err := verifyServiceIdentity(service.config); err != nil {
		return nil, err
	}
	return &LinuxWorkerProcessProxy{service: service, helper: helper, endpoint: endpoint, supervisorID: supervisorID}, nil
}

func (p *LinuxWorkerProcessProxy) Serve(ctx context.Context) error {
	if p == nil || p.service == nil || p.helper == nil || ctx == nil || ctx.Err() != nil {
		return ErrUnprovisioned
	}
	return credentialbroker.ServeWorkerProcessEndpoint(ctx, p.endpoint, p.serveConnection)
}

func (p *LinuxWorkerProcessProxy) serveConnection(ctx context.Context, conn *net.UnixConn) error {
	defer conn.Close()
	if err := verifyServiceIdentity(p.service.config); err != nil {
		return err
	}
	peer, err := helperKernelPeer(conn)
	if err != nil || !sameProcessPeer(peer, p.service.config.ControllerUID, p.service.config.ControllerGID) {
		return ErrIdentity
	}
	if err := conn.SetDeadline(time.Now().Add(helperDeadline)); err != nil {
		return err
	}
	body, files, err := readProcessPacket(conn, peer)
	if err != nil {
		return err
	}
	return serveProcessSession(ctx, conn, peer, body, files, func(session context.Context, envelope processLaunchEnvelope, streams ProcessStreams) (ProcessHandle, error) {
		if envelope.Request.SupervisorID != p.supervisorID {
			return nil, ErrGrant
		}
		if err := p.service.PrepareWorkerLaunch(WithSignedWorkerGrant(session, envelope.Grant), envelope.Request); err != nil {
			return nil, err
		}
		return p.helper.launchProcess(session, envelope, streams)
	})
}
