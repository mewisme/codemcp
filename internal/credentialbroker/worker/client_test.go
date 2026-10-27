package worker

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestWorkerGrantSigningRejectsReservedAndTruncatedIdentities(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	endpoint := credentialbroker.Config{BrokerUID: int(cfg.BrokerUID), ControllerUID: int(cfg.ControllerUID)}
	key := make([]byte, 32)
	for _, field := range []string{"broker", "controller"} {
		for _, value := range []int64{-1, 0, 1<<32 - 1, 1 << 32, 1<<32 + 1001} {
			if strconv.IntSize == 32 && value > 1<<31-1 {
				continue
			}
			t.Run(field+"/"+strconv.FormatInt(value, 10), func(t *testing.T) {
				bad := endpoint
				if field == "broker" {
					bad.BrokerUID = int(value)
				} else {
					bad.ControllerUID = int(value)
				}
				if _, err := SignOperationGrants(OperationVerify, bad, req, key); !errors.Is(err, ErrGrant) {
					t.Fatalf("unsafe principal signed: %v", err)
				}
			})
		}
	}
	for _, edit := range []func(*GrantScope){
		func(s *GrantScope) { s.BrokerUID = ^uint32(0) },
		func(s *GrantScope) { s.ControllerUID = ^uint32(0) },
		func(s *GrantScope) { s.WorkerUID = ^uint32(0) },
		func(s *GrantScope) { s.WorkerGID = ^uint32(0) },
	} {
		scope := GrantScope{Operation: OperationVerify, BrokerUID: cfg.BrokerUID, ControllerUID: cfg.ControllerUID,
			WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID, WorkspaceRoot: req.WorkspaceRoot, Root: req.Root,
			WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID}
		edit(&scope)
		if _, err := NewSignedWorkerGrant(scope, key); !errors.Is(err, ErrGrant) {
			t.Fatalf("reserved principal signed: %v", err)
		}
	}
}

func TestWorkerOperationClientBindsSeparateProvisionAndVerifyGrants(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	key := make([]byte, 32)
	proof := func(op Operation) SignedWorkerGrant {
		t.Helper()
		grant, err := NewSignedWorkerGrant(GrantScope{
			Operation: op, BrokerUID: cfg.BrokerUID, ControllerUID: cfg.ControllerUID,
			WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID, WorkspaceRoot: req.WorkspaceRoot,
			Root: req.Root, WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID,
		}, key)
		if err != nil {
			t.Fatal(err)
		}
		return grant
	}
	provision, verify, release := proof(OperationProvision), proof(OperationVerify), proof(OperationRelease)
	for _, tc := range []struct {
		operation Operation
		grants    []SignedWorkerGrant
	}{
		{OperationProvision, []SignedWorkerGrant{provision, verify}},
		{OperationVerify, []SignedWorkerGrant{verify}},
		{OperationRelease, []SignedWorkerGrant{release}},
	} {
		payload, err := MarshalWorkerOperation(tc.operation, req, tc.grants...)
		if err != nil {
			t.Fatalf("valid %s refused: %v", tc.operation, err)
		}
		var decoded workerOperationPayload
		if err := json.Unmarshal(payload, &decoded); err != nil || decoded.Request.WorkspaceID != req.WorkspaceID ||
			decoded.Request.Root != req.Root || len(decoded.Grants) != len(tc.grants) {
			t.Fatalf("worker operation payload lost its bound scope: %v", err)
		}
	}
	badScope := verify
	badScope.Scope.WorkspaceID = "different-workspace"
	badRoot := verify
	badRoot.Scope.Root += "-other"
	badID := verify
	badID.Scope.WorkerUID++
	badMAC := verify
	badMAC.MAC = ""
	for _, tc := range []struct {
		operation Operation
		grants    []SignedWorkerGrant
	}{
		{OperationProvision, []SignedWorkerGrant{provision}},
		{OperationProvision, []SignedWorkerGrant{verify, provision}},
		{OperationProvision, []SignedWorkerGrant{provision, provision}},
		{OperationVerify, []SignedWorkerGrant{provision}},
		{OperationVerify, []SignedWorkerGrant{verify, release}},
		{OperationVerify, []SignedWorkerGrant{badScope}},
		{OperationVerify, []SignedWorkerGrant{badRoot}},
		{OperationVerify, []SignedWorkerGrant{badID}},
		{OperationVerify, []SignedWorkerGrant{badMAC}},
		{Operation("worker.unknown"), []SignedWorkerGrant{verify}},
	} {
		if _, err := MarshalWorkerOperation(tc.operation, req, tc.grants...); !errors.Is(err, ErrGrant) {
			t.Fatalf("ambiguous operation %s accepted: %v", tc.operation, err)
		}
	}
	endpoint := credentialbroker.Config{BrokerUID: int(cfg.BrokerUID), ControllerUID: int(cfg.ControllerUID)}
	if err := CallWorkerOperation(context.Background(), endpoint, OperationVerify, req, badScope); !errors.Is(err, ErrGrant) {
		t.Fatalf("transport attempted with mismatched grant: %v", err)
	}
	endpoint.BrokerUID++
	if err := CallWorkerOperation(context.Background(), endpoint, OperationVerify, req, verify); !errors.Is(err, ErrGrant) {
		t.Fatalf("transport attempted with wrong broker principal: %v", err)
	}
	//lint:ignore SA1012 Verify rejection of a missing operation context.
	if err := CallWorkerOperation(nil, endpoint, OperationVerify, req, verify); !errors.Is(err, ErrGrant) {
		t.Fatalf("nil context accepted: %v", err)
	}
}
