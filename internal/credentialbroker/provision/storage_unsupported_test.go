//go:build !linux

package provision

import (
	"errors"
	"testing"
)

func TestStorageRequiresPlatformACLValidation(t *testing.T) {
	if err := ValidateStorage(Config{}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("expected explicit unsupported error, got %v", err)
	}
	key, err := LoadBrokerKey(Config{})
	if !errors.Is(err, ErrUnsupported) || key != ([32]byte{}) {
		t.Fatalf("expected fail-closed zero key, got %v", err)
	}
}
