//go:build linux || darwin

package credentialbroker

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"runtime"
	"time"
)

type scopedBrokerPolicy struct {
	authority     OperationAuthority
	store         OperationNonceConsumer
	workerHandler WorkerOperationHandler
}

func unixIdentity(uid int) string {
	return fmt.Sprintf("uid:%d", uid)
}

// ServeScopedOperations only acknowledges authenticated scope inspection.
// It never returns credentials, worker admission, or a READY state.
func ServeScopedOperations(ctx context.Context, cfg Config, authority OperationAuthority, store *DurableOperationNonceStore) error {
	if ctx == nil {
		return ErrOperationDenied
	}
	if runtime.GOOS != "linux" {
		return ErrUnsupported
	}
	if err := validateConfig(cfg, true); err != nil {
		return err
	}
	if store == nil || len(authority.Key) < 32 ||
		authority.Identity != (OperationIdentity{Controller: unixIdentity(cfg.ControllerUID), Broker: unixIdentity(cfg.BrokerUID)}) ||
		len(authority.AuthorizedOperations) != 1 || !authority.AuthorizedOperations[OperationInspectScope] ||
		!validOperationToken(authority.Scope.Domain, 128) ||
		!validOperationToken(authority.Scope.Account, 128) ||
		!validOperationToken(authority.Scope.Name, 128) {
		return ErrOperationDenied
	}
	if err := store.validateForBroker(cfg.BrokerUID); err != nil {
		return err
	}
	policy := &scopedBrokerPolicy{
		authority: OperationAuthority{
			Identity:             authority.Identity,
			Scope:                authority.Scope,
			Key:                  append([]byte(nil), authority.Key...),
			AuthorizedOperations: map[string]bool{OperationInspectScope: true},
		},
		store: store,
	}
	return serveBroker(ctx, cfg, policy)
}

func ServeWorkerOperations(ctx context.Context, cfg Config, handler WorkerOperationHandler) error {
	if ctx == nil || handler == nil {
		return ErrOperationDenied
	}
	if runtime.GOOS != "linux" {
		return ErrUnsupported
	}
	if err := validateConfig(cfg, true); err != nil {
		return err
	}
	return serveBroker(ctx, cfg, &scopedBrokerPolicy{workerHandler: handler})
}

// InspectScope authenticates the Unix broker endpoint and returns only NOT_READY.
func InspectScope(ctx context.Context, cfg Config, envelope OperationEnvelope) (Status, error) {
	if ctx == nil || ctx.Err() != nil {
		return Status{}, ErrOperationDenied
	}
	if err := validateConfig(cfg, false); err != nil {
		return Status{}, err
	}
	if !validOperationFields(envelope) || envelope.Operation != OperationInspectScope ||
		envelope.Identity != (OperationIdentity{Controller: unixIdentity(cfg.ControllerUID), Broker: unixIdentity(cfg.BrokerUID)}) {
		return Status{}, ErrOperationDenied
	}
	if err := verifySocketDirectory(cfg); err != nil {
		return Status{}, err
	}
	before, err := verifySocketEndpoint(cfg)
	if err != nil {
		return Status{}, err
	}
	conn, err := (&net.Dialer{Timeout: IOTimeout}).DialContext(ctx, "unix", cfg.SocketPath)
	if err != nil {
		return Status{}, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	peer, ok := conn.(*net.UnixConn)
	if !ok {
		return Status{}, ErrProtocol
	}
	verify := func() error {
		if err := checkPeer(peer, cfg.BrokerUID); err != nil {
			return err
		}
		after, err := verifySocketEndpoint(cfg)
		if err != nil || !os.SameFile(before, after) {
			return ErrIdentity
		}
		return nil
	}
	if err := verify(); err != nil {
		return Status{}, err
	}
	deadline := time.Now().Add(IOTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return Status{}, err
	}
	if err := writeFrame(conn, envelope); err != nil {
		return Status{}, err
	}
	var reply scopeInspectionResponse
	if err := readFrame(conn, &reply); err != nil {
		return Status{}, err
	}
	if err := verify(); err != nil {
		return Status{}, err
	}
	if reply.Version != ProtocolVersion || reply.State != StatusNotReady ||
		reply.Operation != OperationInspectScope || reply.Nonce != envelope.Nonce {
		return Status{}, ErrProtocol
	}
	return Status{Version: reply.Version, State: reply.State}, nil
}

func CallWorkerOperation(ctx context.Context, cfg Config, operation string, payload []byte) error {
	if ctx == nil || ctx.Err() != nil || !validWorkerOperation(operation) || len(payload) == 0 ||
		len(payload) > MaxWorkerFrameBytes-256 || !json.Valid(payload) || payload[0] != '{' || payload[len(payload)-1] != '}' {
		return ErrOperationDenied
	}
	if runtime.GOOS != "linux" {
		return ErrUnsupported
	}
	if err := validateConfig(cfg, false); err != nil {
		return err
	}
	if err := verifySocketDirectory(cfg); err != nil {
		return err
	}
	before, err := verifySocketEndpoint(cfg)
	if err != nil {
		return err
	}
	conn, err := (&net.Dialer{Timeout: IOTimeout}).DialContext(ctx, "unix", cfg.SocketPath)
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	peer, ok := conn.(*net.UnixConn)
	if !ok {
		return ErrProtocol
	}
	verify := func() error {
		if err := checkPeer(peer, cfg.BrokerUID); err != nil {
			return err
		}
		after, err := verifySocketEndpoint(cfg)
		if err != nil || !os.SameFile(before, after) {
			return ErrIdentity
		}
		return nil
	}
	if err := verify(); err != nil {
		return err
	}
	deadline := time.Now().Add(IOTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	var requestID [16]byte
	if _, err := rand.Read(requestID[:]); err != nil {
		return ErrOperationDenied
	}
	if err := writeFrameLimit(conn, workerOperationRequest{
		Version: ProtocolVersion, Operation: operation, RequestID: hex.EncodeToString(requestID[:]), Payload: payload,
	}, MaxWorkerFrameBytes); err != nil {
		return err
	}
	var reply workerOperationResponse
	if err := readFrameLimit(conn, &reply, MaxFrameBytes); err != nil {
		return err
	}
	if err := verify(); err != nil {
		return err
	}
	if reply.Version != ProtocolVersion || reply.Operation != operation || reply.RequestID != hex.EncodeToString(requestID[:]) ||
		(reply.State != "OK" && reply.State != "DENIED") {
		return ErrProtocol
	}
	if reply.State != "OK" {
		return ErrOperationDenied
	}
	return nil
}
