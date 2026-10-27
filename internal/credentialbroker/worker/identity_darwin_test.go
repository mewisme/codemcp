//go:build darwin

package worker

import (
	"errors"
	"testing"
)

func TestDarwinWorkerRootRequiresProvisionedIdentityAndPaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	cfg.BrokerUID = 0
	if err := verifyServiceIdentity(cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("synthetic broker identity accepted: %v", err)
	}
	if err := verifyStagingBoundary(cfg); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("unprovisioned staging parent was accepted: %v", err)
	}
	if _, err := inspectRoot(req.Root, cfg, req.WorkerUID, req.WorkerGID); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("unprovisioned worker root was accepted: %v", err)
	}
}
