package worker

import (
	"context"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type acceptingScopeNonces struct{}

func (acceptingScopeNonces) ConsumeOperationNonce(context.Context, credentialbroker.OperationIdentity, [16]byte) error {
	return nil
}

func TestResourceGrantScopeAndAccessRemainBoundToLease(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	lease, report := syntheticAccessReport(cfg, req)
	scope, err := ResourceGrantScope(cfg, lease, OperationVerify)
	if err != nil || scope.WorkspaceID != req.WorkspaceID || scope.AttemptID != req.AttemptID || scope.Root != req.Root || scope.WorkerGID != req.WorkerGID {
		t.Fatalf("resource scope drift: %+v %v", scope, err)
	}
	if ValidateResourceAccess(cfg, lease, report) != nil {
		t.Fatal("exact access evidence refused")
	}
	report.OperatorRoots[0].DeniedRead = false
	if ValidateResourceAccess(cfg, lease, report) == nil {
		t.Fatal("incomplete operator denial accepted")
	}
	if _, err := ResourceGrantScope(cfg, lease, OperationLaunch); err == nil {
		t.Fatal("resource API granted process launch")
	}
	lease.File.Inode = 0
	if _, err := ResourceGrantScope(cfg, lease, OperationProvision); err == nil {
		t.Fatal("unpinned resource granted")
	}
}

func TestGrantAuthorityCloseClearsKeyAndSerializesVerification(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	lease, _ := syntheticAccessReport(cfg, req)
	scope, err := ResourceGrantScope(cfg, lease, OperationVerify)
	if err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	key[0] = 7
	grant, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		t.Fatal(err)
	}
	a := newHMACGrantAuthority(key, cfg.BrokerUID, cfg.ControllerUID, acceptingScopeNonces{})
	ctx := WithSignedWorkerGrant(t.Context(), grant)
	var group sync.WaitGroup
	for i := 0; i < 8; i++ {
		group.Add(1)
		go func() { defer group.Done(); _ = a.AuthorizeWorkerGrant(ctx, scope) }()
	}
	a.Close()
	group.Wait()
	if a.AuthorizeWorkerGrant(ctx, scope) == nil {
		t.Fatal("closed verifier authorized a grant")
	}
	for _, b := range a.key {
		if b != 0 {
			t.Fatal("closed verifier retained key bytes")
		}
	}
}
