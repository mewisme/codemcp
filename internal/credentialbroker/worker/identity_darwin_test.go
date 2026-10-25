//go:build darwin

package worker

import (
	"errors"
	"testing"
)

func TestDarwinWorkerRootRemainsUnprovisioned(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	if err := verifyServiceIdentity(cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("synthetic broker identity accepted: %v", err)
	}
	if err := verifyStagingBoundary(cfg); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unsupported macOS root isolation was accepted: %v", err)
	}
	if _, err := inspectRoot(req.Root, cfg, req.WorkerUID, req.WorkerGID); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unsupported macOS worker root was accepted: %v", err)
	}
}
