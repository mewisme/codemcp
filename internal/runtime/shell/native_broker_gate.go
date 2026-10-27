package shell

import (
	"context"
	"errors"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

var ErrProtectedBrokerNotReady = errors.New("protected credential broker is not ready for native worker execution")

var (
	ErrBrokerStatusUnavailable      = errors.New("protected broker status unavailable")
	ErrBrokerProtocolIncompatible   = errors.New("protected broker protocol incompatible")
	ErrBrokerWorkerGrantUnavailable = errors.New("protected broker worker grant unavailable")
)

type NativeBrokerGate struct {
	config    credentialbroker.Config
	probe     func(context.Context, credentialbroker.Config) (credentialbroker.Status, error)
	resources nativeBrokerWorkerResources
}

type nativeBrokerWorkerResources interface {
	Provision(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
	Verify(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
	Release(context.Context, NativeWorkerRootScope, NativeWorkerPrincipal) error
}

func NewNativeBrokerGate(config credentialbroker.Config) *NativeBrokerGate {
	return &NativeBrokerGate{config: config, probe: credentialbroker.QueryStatus}
}

func (gate *NativeBrokerGate) ReserveNativeWorkerRoot(ctx context.Context, scope NativeWorkerRootScope, principal NativeWorkerPrincipal) (NativeWorkerRootReservation, error) {
	if gate == nil || gate.resources == nil {
		return nil, ErrProtectedBrokerNotReady
	}
	reserver, ok := gate.resources.(interface {
		Reserve(context.Context, NativeWorkerRootScope, NativeWorkerPrincipal) (NativeWorkerRootReservation, error)
	})
	if !ok {
		return nil, ErrProtectedBrokerNotReady
	}
	return reserver.Reserve(ctx, scope, principal)
}

func NewBrokerBackedNativeAgentLauncher(config credentialbroker.Config, principal NativeWorkerPrincipal) (NativeAgentLauncher, error) {
	if err := validateBrokerWorkerSeparation(config, principal); err != nil {
		return nil, errors.Join(ErrProtectedBrokerNotReady, err)
	}
	return NewOSNativeWorkerLauncher(principal, NewNativeBrokerGate(config))
}

func (gate *NativeBrokerGate) Check(ctx context.Context) error {
	if gate == nil || gate.probe == nil || ctx == nil {
		return errors.Join(ErrProtectedBrokerNotReady, ErrBrokerStatusUnavailable)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	status, err := gate.probe(ctx, gate.config)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return errors.Join(ErrProtectedBrokerNotReady, ErrBrokerStatusUnavailable, ctxErr)
	}
	if err != nil {
		return errors.Join(ErrProtectedBrokerNotReady, ErrBrokerStatusUnavailable)
	}
	if status.Version != credentialbroker.ProtocolVersion {
		return errors.Join(ErrProtectedBrokerNotReady, ErrBrokerProtocolIncompatible)
	}
	return errors.Join(ErrProtectedBrokerNotReady, ErrBrokerWorkerGrantUnavailable)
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

func (gate *NativeBrokerGate) VerifyNativeWorkerAccess(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	if gate != nil && gate.resources != nil {
		return gate.resources.Verify(ctx, request, principal)
	}
	return gate.Check(ctx)
}

func (gate *NativeBrokerGate) ReleaseNativeWorkerScope(ctx context.Context, scope NativeWorkerRootScope, principal NativeWorkerPrincipal) error {
	if gate == nil || gate.resources == nil {
		return errors.Join(ErrProtectedBrokerNotReady, errors.New("readiness-only broker cannot release a worker scope"))
	}
	return gate.resources.Release(ctx, scope, principal)
}

func (gate *NativeBrokerGate) ReleaseNativeWorkerResources(ctx context.Context, _ AgentIdentity, _ string, _ NativeWorkerPrincipal) error {
	return errors.Join(ErrProtectedBrokerNotReady, errors.New("readiness-only broker does not own worker provisioning or cleanup"))
}

func (gate *NativeBrokerGate) ProvisionNativeWorkerRoot(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	if gate != nil && gate.resources != nil {
		return gate.resources.Provision(ctx, request, principal)
	}
	return errors.Join(ErrProtectedBrokerNotReady, errors.New("readiness-only broker cannot provision a restricted worker root"))
}
