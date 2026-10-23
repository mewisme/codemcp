//go:build windows

package worker

import (
	"errors"
	"testing"
)

func TestWindowsWorkerServiceCannotClaimIndependentSIDACLGuarantees(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := syntheticWorkerConfig()
	if _, err := NewService(cfg, nil, nil); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("Windows service must be explicitly unsupported until SID/ACL authority exists: %v", err)
	}
}
