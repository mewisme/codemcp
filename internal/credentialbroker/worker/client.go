package worker

import (
	"context"
	"encoding/json"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func SignOperationGrants(operation Operation, cfg credentialbroker.Config, req Request, key []byte) ([]SignedWorkerGrant, error) {
	if req.WorkerSID != "" {
		return nil, ErrIdentity
	}
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.BrokerUID == cfg.ControllerUID ||
		uint64(cfg.BrokerUID) >= uint64(^uint32(0)) || uint64(cfg.ControllerUID) >= uint64(^uint32(0)) {
		return nil, ErrGrant
	}
	operations := []Operation{operation}
	if operation == OperationProvision {
		operations = []Operation{OperationProvision, OperationVerify}
	} else if operation != OperationVerify && operation != OperationRelease {
		return nil, ErrGrant
	}
	grants := make([]SignedWorkerGrant, 0, len(operations))
	for _, op := range operations {
		grant, err := NewSignedWorkerGrant(GrantScope{
			Operation: op, BrokerUID: uint32(cfg.BrokerUID), ControllerUID: uint32(cfg.ControllerUID),
			WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID,
			WorkspaceRoot: req.WorkspaceRoot, Root: req.Root,
			WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID,
		}, key)
		if err != nil {
			return nil, err
		}
		grants = append(grants, grant)
	}
	if _, err := MarshalWorkerOperation(operation, req, grants...); err != nil {
		return nil, err
	}
	return grants, nil
}

func MarshalWorkerOperation(operation Operation, req Request, grants ...SignedWorkerGrant) ([]byte, error) {
	want := []Operation{operation}
	if operation == OperationProvision {
		want = []Operation{OperationProvision, OperationVerify}
	} else if operation != OperationVerify && operation != OperationRelease {
		return nil, ErrGrant
	}
	if len(grants) != len(want) {
		return nil, ErrGrant
	}
	for i, grant := range grants {
		scope := grant.Scope
		if grant.Version != signedWorkerGrantVersion || !validSignedGrantScope(scope) || scope.Operation != want[i] ||
			scope.WorkspaceID != req.WorkspaceID || scope.AttemptID != req.AttemptID ||
			scope.WorkspaceRoot != req.WorkspaceRoot || scope.Root != req.Root ||
			scope.WorkerUID != req.WorkerUID || scope.WorkerGID != req.WorkerGID || scope.WorkerSID != req.WorkerSID ||
			len(grant.Nonce) != 32 || len(grant.MAC) != 64 || grant.ExpiresAt <= grant.IssuedAt {
			return nil, ErrGrant
		}
		if i > 0 && grant.Nonce == grants[i-1].Nonce {
			return nil, ErrGrant
		}
	}
	payload, err := json.Marshal(workerOperationPayload{
		Request: workerOperationRequest(req), Grants: grants,
	})
	if err != nil || len(payload) > credentialbroker.MaxWorkerFrameBytes-256 {
		return nil, ErrGrant
	}
	return payload, nil
}

func CallWorkerOperation(ctx context.Context, cfg credentialbroker.Config, operation Operation, req Request, grants ...SignedWorkerGrant) error {
	if req.WorkerSID != "" {
		return ErrIdentity
	}
	if ctx == nil || ctx.Err() != nil || cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 ||
		uint64(cfg.BrokerUID) > uint64(^uint32(0)) || uint64(cfg.ControllerUID) > uint64(^uint32(0)) ||
		cfg.BrokerUID == cfg.ControllerUID || len(grants) == 0 {
		return ErrGrant
	}
	for _, grant := range grants {
		if grant.Scope.BrokerUID != uint32(cfg.BrokerUID) || grant.Scope.ControllerUID != uint32(cfg.ControllerUID) {
			return ErrGrant
		}
	}
	payload, err := MarshalWorkerOperation(operation, req, grants...)
	if err != nil {
		return err
	}
	return credentialbroker.CallWorkerOperation(ctx, cfg, string(operation), payload)
}
