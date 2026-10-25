//go:build !linux

package provision

import (
	"errors"
	"testing"
)

func TestLinuxProvisioningPlanUnsupportedOnOtherHosts(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	for _, platform := range []OperatorPlatform{PlatformLinux, PlatformWSL, PlatformWindows, PlatformDarwin} {
		req.Platform = platform
		if _, err := BuildLinuxOperatorProvisioningPlan(req); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("unsupported host platform %q accepted: %v", platform, err)
		}
	}
}
