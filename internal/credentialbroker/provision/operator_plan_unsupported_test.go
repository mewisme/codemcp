//go:build !linux

package provision

import (
	"errors"
	"testing"
)

func TestOperatorPreviewUnsupportedNativePlatforms(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, platform := range []OperatorPlatform{PlatformLinux, PlatformWSL, PlatformWindows, PlatformDarwin} {
		req := operatorPreviewFixture()
		req.Platform = platform
		if _, err := PreviewOperatorProvisioning(req); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("unsupported platform %q: %v", platform, err)
		}
	}
}
