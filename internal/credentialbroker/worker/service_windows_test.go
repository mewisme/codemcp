//go:build windows

package worker

import (
	"errors"
	"testing"
)

func TestWindowsWorkerServiceRejectsUnixIdentityFixtures(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := syntheticWorkerConfig()
	if _, err := NewService(cfg, nil, nil); !errors.Is(err, ErrIdentity) {
		t.Fatalf("Windows service accepted numeric Unix identities: %v", err)
	}
}
