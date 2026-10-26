//go:build !windows

package winprovision

import (
	"context"
	"errors"
	"testing"
)

func TestNativeUnavailableOnUnsupportedOS(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	if _, err := (Native{}).Inspect(context.Background(), resources[0]); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unexpected native inspection: %v", err)
	}
	if _, err := (NativeOperator{}).ElevatedOperator(context.Background()); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unexpected native operator: %v", err)
	}
}
