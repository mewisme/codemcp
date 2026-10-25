//go:build !darwin

package macipc

import (
	"context"
	"errors"
	"testing"
)

func TestNonDarwinFailsClosed(t *testing.T) {
	if !errors.Is(VerifyLaunchdPolicy(context.Background(), Config{}), ErrUnsupported) {
		t.Fatal("launchd exposed on non-Darwin")
	}
	if _, err := Probe(context.Background(), Config{}); !errors.Is(err, ErrUnsupported) {
		t.Fatal("probe exposed on non-Darwin")
	}
	if _, err := ReadInstalledPolicy(); !errors.Is(err, ErrUnsupported) {
		t.Fatal("installed macOS policy exposed on non-Darwin")
	}
	if err := ServeInstalled(context.Background()); !errors.Is(err, ErrUnsupported) {
		t.Fatal("installed root service exposed on non-Darwin")
	}
	if _, err := NewServer(context.Background(), Config{}); !errors.Is(err, ErrUnsupported) {
		t.Fatal("helper exposed on non-Darwin")
	}
	if err := (&Server{}).Serve(context.Background(), nil); !errors.Is(err, ErrUnsupported) {
		t.Fatal("server exposed on non-Darwin")
	}
}
