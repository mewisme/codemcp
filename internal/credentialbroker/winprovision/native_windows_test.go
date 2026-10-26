//go:build windows

package winprovision

import (
	"context"
	"errors"
	"testing"
)

func TestNativeMutationRejectsUntrustedContext(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, r := range resources {
		if !errors.Is((Native{}).Create(context.Background(), r), ErrDenied) && r.Kind == Service {
			t.Fatalf("create allowed without trusted context: %s", r.Name)
		}
		if !errors.Is((Native{}).Repair(context.Background(), r, Observation{}), ErrDenied) && r.Kind == Service {
			t.Fatalf("repair allowed without trusted context: %s", r.Name)
		}
		if !errors.Is((Native{}).Restore(context.Background(), r, Observation{}), ErrDenied) && r.Kind == Service {
			t.Fatalf("restore allowed without trusted context: %s", r.Name)
		}
		if !errors.Is((Native{}).Remove(context.Background(), r), ErrDenied) && r.Kind == Service {
			t.Fatalf("remove allowed without trusted context: %s", r.Name)
		}
	}
}

func TestNativeSignedAdmissionIsDisabledWithoutPinnedKey(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	previous := pinnedApprovalKeyHex
	pinnedApprovalKeyHex = ""
	t.Cleanup(func() { pinnedApprovalKeyHex = previous })
	if err := verifyReceiptSignature(Receipt{}); !errors.Is(err, ErrDenied) {
		t.Fatalf("unsigned receipt accepted: %v", err)
	}
	if _, err := OpenNativeProvenance(); err == nil {
		t.Fatal("installer trusted without installed signed trust root")
	}
}
