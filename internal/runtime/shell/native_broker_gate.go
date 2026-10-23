package shell

import (
	"context"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

var ErrProtectedBrokerNotReady = errors.New("protected credential broker is not ready for native worker execution")

type NativeBrokerGate struct {
	config credentialbroker.Config
	probe  func(context.Context, credentialbroker.Config) (credentialbroker.Status, error)
}

func NewNativeBrokerGate(config credentialbroker.Config) *NativeBrokerGate {
	return &NativeBrokerGate{config: config, probe: credentialbroker.QueryStatus}
}

func NewBrokerBackedNativeAgentLauncher(config credentialbroker.Config, principal NativeWorkerPrincipal) (NativeAgentLauncher, error) {
	if err := validateBrokerWorkerSeparation(config, principal); err != nil {
		return nil, errors.Join(ErrProtectedBrokerNotReady, err)
	}
	return NewOSNativeWorkerLauncher(principal, NewNativeBrokerGate(config))
}

func (gate *NativeBrokerGate) Check(ctx context.Context) error {
	if gate == nil || gate.probe == nil {
		return errors.Join(ErrProtectedBrokerNotReady, errors.New("broker readiness probe is unavailable"))
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	status, err := gate.probe(ctx, gate.config)
	if err != nil {
		return errors.Join(ErrProtectedBrokerNotReady, err)
	}
	if status.Version != credentialbroker.ProtocolVersion {
		return fmt.Errorf("%w: incompatible broker protocol version %d", ErrProtectedBrokerNotReady, status.Version)
	}
	return fmt.Errorf("%w: broker state %q is not an authorized worker grant", ErrProtectedBrokerNotReady, status.State)
}

func (gate *NativeBrokerGate) AuthorizeNativeWorker(ctx context.Context, _ AgentProcessRequest, principal NativeWorkerPrincipal) error {
	if gate == nil {
		return ErrProtectedBrokerNotReady
	}
	if err := validateBrokerWorkerSeparation(gate.config, principal); err != nil {
		return errors.Join(ErrProtectedBrokerNotReady, err)
	}
	return gate.Check(ctx)
}

func (gate *NativeBrokerGate) VerifyNativeWorkerAccess(ctx context.Context, _ AgentProcessRequest, _ NativeWorkerPrincipal) error {
	return gate.Check(ctx)
}

func (gate *NativeBrokerGate) ReleaseNativeWorkerResources(ctx context.Context, _ AgentIdentity, _ string, _ NativeWorkerPrincipal) error {
	return errors.Join(ErrProtectedBrokerNotReady, errors.New("readiness-only broker does not own worker provisioning or cleanup"))
}

func (gate *NativeBrokerGate) ProvisionNativeWorkerRoot(ctx context.Context, _ AgentProcessRequest, _ NativeWorkerPrincipal) error {
	return errors.Join(ErrProtectedBrokerNotReady, errors.New("readiness-only broker cannot provision a restricted worker root"))
}
